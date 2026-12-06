/**
 * Input-request acceptance tests (t102, AT11–AT14; t106, the block wiring).
 *
 * Human escalation is a first-class entity, not a special case: question and
 * approval are the same animal, and the ORIGIN of the answer is the event type
 * (`input_request.answered` vs `input_request.auto_resolved`), not a column. In the
 * projection the origin becomes a field again — whoever reads state wants to
 * compare.
 *
 * t102 deliberately stopped short of wiring input request to block, and AT11
 * locked that boundary by asserting `bloqueado === false`. t106 is the ticket
 * that closes the cycle, so AT11 switches sides: creating the input request
 * blocks the job IN THE SAME transaction, and answering unblocks it with the
 * actor of whoever answered. Whoever wants to know why the cycle lives here, and
 * not in the runner, reads `docs/spec/human-escalation.md`.
 *
 * t113 adds the precedent base (AT3–AT7): an answered question becomes something
 * one can look up, so whoever answers the next one sees what was decided last
 * time (`notes/2026-08-14-learning.md`). It is a READ surface and only that —
 * the auto-answer policy is a separate ticket, because the safety ladder
 * (principle 5) asks that the precedent exist and accumulate history BEFORE any
 * gate answers on its own.
 *
 * The JSON field names stay in Portuguese: they mirror the untouched migration
 * columns (t127, FR8).
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  T102_ARTIFACTS,
  createJob,
  loadEvents,
  requireArtifacts,
  request,
  startControlPlane,
  type InputRequest,
  type Job,
  type TestContext,
} from './support.ts';

const ARTIFACTS = [
  T102_ARTIFACTS.migration,
  T102_ARTIFACTS.events,
  T102_ARTIFACTS.validation,
  T102_ARTIFACTS.inputRequestRepository,
  T102_ARTIFACTS.jobRepository,
  T102_ARTIFACTS.inputRequestRoutes,
  T102_ARTIFACTS.jobRoutes,
];

/** t113's own artifact; the precedent tests require it by name. */
const SIMILARITY_ARTIFACT = 'src/domain/similarity.ts';

const FULL_BODY = {
  kind: 'question',
  question: 'Renumber the migration to 0003?',
  context: 't101 runs in parallel and owns the same numbering space.',
  options: ['Renumber to 0003', 'Keep 0002'],
  recommendation: 'Keep 0002 and renumber only if it collides at the merge.',
  default_answer: 'Keep 0002',
  auto_approvable: true,
};

/**
 * A precedent, as the API returns it (t113).
 *
 * Hand-written, and not imported from `src/`: this interface IS the contract the
 * test demands, and a contract imported from the implementation demands nothing.
 */
interface Precedent {
  id: number;
  question: string;
  answer: string | null;
  source: string | null;
  answered_by: string | null;
  kind: string;
  created_at: string;
  answered_at: string | null;
  similarity: number;
}

test('AT11 — POST /v1/input-requests creates a pending one AND blocks the owning job (t106)', async (t) => {
  requireArtifacts(...ARTIFACTS);
  const ctx = await startControlPlane(t);
  const { getEventsByEntity } = await loadEvents();

  const job = await createJob(ctx, {
    title: 'one that asks',
    entry_node_id: 'entrada',
    execution_id: 7,
  });

  const response = await request<InputRequest>(ctx, 'POST', '/v1/input-requests', {
    job_id: job.id,
    ...FULL_BODY,
  });

  assert.equal(response.status, 201);
  const inputRequest = response.body;
  assert.ok(Number.isInteger(inputRequest.id) && inputRequest.id >= 1);
  assert.equal(inputRequest.status, 'pending');
  assert.equal(inputRequest.source, null);
  assert.equal(inputRequest.answer, null);
  assert.equal(inputRequest.answered_at, null);
  assert.equal(inputRequest.auto_approvable, true);
  assert.deepEqual(inputRequest.options, FULL_BODY.options);
  assert.equal(inputRequest.execution_id, 7, 'the execution comes from the job that waits');

  // The route's shape does not change: whoever wants the block reads the job.
  // What changes is that it is ALREADY blocked by the time the POST's response
  // arrives — same transaction, not a second step somebody may forget to take.
  const after = await request<Job>(ctx, 'GET', `/v1/jobs/${job.id}`);
  assert.equal(after.status, 200);
  assert.equal(after.body.blocked, true, 'creating the input request stops the job');
  assert.equal(
    after.body.block_reason,
    `awaiting the answer to input request ${inputRequest.id}`,
    'the reason quotes the input request id: whoever reads the job knows what unblocks it',
  );

  const events = getEventsByEntity(ctx.db, 'input_request', inputRequest.id);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'input_request.created');
  assert.deepEqual(events[0].entity, { type: 'input_request', id: inputRequest.id });
  assert.deepEqual(events[0].data, {
    job_id: job.id,
    session_id: null,
    kind: 'question',
    question: FULL_BODY.question,
    context: FULL_BODY.context,
    options: FULL_BODY.options,
    recommendation: FULL_BODY.recommendation,
    default_answer: FULL_BODY.default_answer,
    auto_approvable: true,
    // Which MECHANISM raised it (t371). Absent from the body, so `null` — which
    // is what every ordinary question reads and what every question written
    // before the column reads too. Its own tests are at the end of this file;
    // here it only keeps the payload whole.
    origin: null,
    // Stamped by the server from the job's position, never sent by the caller
    // (t167). Its own test is below; here it only keeps the payload whole.
    node_id: 'entrada',
  });

  // The job's timeline: the creation, and right after it the block. The order is
  // the log's (id), and it is what tells the story — input request first, flag
  // second.
  const jobEvents = getEventsByEntity(ctx.db, 'job', job.id);
  assert.deepEqual(
    jobEvents.map((event) => event.type),
    ['job.created', 'job.blocked'],
  );
  const block = jobEvents[1];
  assert.deepEqual(block.data, {
    reason: `awaiting the answer to input request ${inputRequest.id}`,
    // Every optional field of the type appears normalized (t265): a block that
    // waits on a person has no streak of failed sessions behind it, and `null`
    // is how the log says so.
    consecutive_failures: null,
    // What kind of block it is, and what explains it (t1716).
    code: 'input_request_pending',
    data: {
      node_id: 'entrada',
      input_request_id: inputRequest.id,
      session_id: null,
      kind: 'question',
    },
  });
  assert.equal(
    block.actor.type,
    'system',
    'the wiring raises the flag, not the human nor the agent that asked',
  );
  assert.equal(block.actor.ref, 'escalacao-humana');
});

/* -------------------------------------------------------------------------- */
/* t167 — which node asked                                                     */
/*                                                                            */
/* The per-node escalation policy is graph data, and this column is what lets  */
/* anyone cross a pending question with the node that raised it — the fact a   */
/* future auto-answer gate reads, and the grouping `perguntas_por_no` counts.  */
/* -------------------------------------------------------------------------- */

test('t167 — the created input request is stamped with the node the job is standing on', async (t) => {
  requireArtifacts(...ARTIFACTS);
  const ctx = await startControlPlane(t);
  const { getEventsByEntity } = await loadEvents();

  const job = await createJob(ctx, {
    title: 'one that asks from a specific node',
    entry_node_id: 'redigir',
    execution_id: 167,
  });
  // The CURRENT node, not the entry one: a job moves, and the question belongs
  // to the step that raised it.
  await request(ctx, 'POST', `/v1/jobs/${job.id}/transitions`, { to_node_id: 'revisar' });

  const response = await request<InputRequest>(ctx, 'POST', '/v1/input-requests', {
    job_id: job.id,
    ...FULL_BODY,
    // Sent on purpose, and it has to be ignored: `node_id` comes from the job the
    // server looked up, the same trust boundary `project_id`/`execution_id` have.
    node_id: 'um-no-que-ninguem-visitou',
  });

  assert.equal(response.status, 201);
  assert.equal(response.body.node_id, 'revisar', 'the position of the job is what gets stamped');

  const events = getEventsByEntity(ctx.db, 'input_request', response.body.id);
  assert.equal(events[0].type, 'input_request.created');
  assert.equal(
    events[0].data.node_id,
    'revisar',
    'and the event carries it too, or the log cannot answer "which node asked?"',
  );

  const listed = await request<{ input_requests: InputRequest[] }>(
    ctx,
    'GET',
    `/v1/input-requests?job_id=${job.id}`,
  );
  assert.deepEqual(
    listed.body.input_requests.map((pending) => pending.node_id),
    ['revisar'],
    'the projection returns it like any other column',
  );
});

test('t167 — a job with no current node stamps node_id null, never a guess', async (t) => {
  requireArtifacts(...ARTIFACTS);
  const ctx = await startControlPlane(t);

  const job = await createJob(ctx, {
    title: 'one that asks with no node at all',
    entry_node_id: 'redigir',
    execution_id: 167,
  });

  // `trabalho.current_node_id` is NOT NULL, so "no current node" is the empty string —
  // a state the API cannot produce and the only reason this test writes to the
  // database directly. What is under test is the reading: absent position is
  // recorded as `null`, the same way `sessao.engine_session_ref` treats "not
  // known yet", and never backfilled with the entry node.
  ctx.db.prepare('UPDATE job SET current_node_id = ? WHERE id = ?').run('', job.id);

  const response = await request<InputRequest>(ctx, 'POST', '/v1/input-requests', {
    job_id: job.id,
    ...FULL_BODY,
  });

  assert.equal(response.status, 201);
  assert.equal(response.body.node_id, null);
});

test('t106 — PATCH /answer unblocks the job, with the actor of whoever answered', async (t) => {
  requireArtifacts(...ARTIFACTS);
  const ctx = await startControlPlane(t);
  const { getEventsByEntity } = await loadEvents();

  const job = await createJob(ctx, { title: 'x', entry_node_id: 'entrada' });
  const created = await request<InputRequest>(ctx, 'POST', '/v1/input-requests', {
    job_id: job.id,
    ...FULL_BODY,
  });
  assert.equal(created.status, 201);

  const blocked = await request<Job>(ctx, 'GET', `/v1/jobs/${job.id}`);
  assert.equal(blocked.body.blocked, true);

  const answered = await request<InputRequest>(
    ctx,
    'PATCH',
    `/v1/input-requests/${created.body.id}/answer`,
    { answer: 'Keep 0002', answered_by: 'rafael' },
  );
  assert.equal(answered.status, 200);

  const after = await request<Job>(ctx, 'GET', `/v1/jobs/${job.id}`);
  assert.equal(after.body.blocked, false, 'answering returns the job to the queue');
  assert.equal(after.body.block_reason, null);

  const jobEvents = getEventsByEntity(ctx.db, 'job', job.id);
  assert.deepEqual(
    jobEvents.map((event) => event.type),
    ['job.created', 'job.blocked', 'job.unblocked'],
  );
  const unblock = jobEvents[2];
  // t339 widened `job.unblocked` with an OPTIONAL `reason`, for the human
  // override the screen now offers. This path states none — there is no reason
  // to invent when the answer itself is the fact — so it records the explicit
  // `null` every unstated optional field gets.
  assert.deepEqual(unblock.data, { reason: null }, 'the system states no reason of its own');
  assert.equal(
    unblock.actor.type,
    'user',
    'a person unblocked it, and the unblock carries the SAME actor as the answer',
  );
  assert.equal(unblock.actor.ref, 'rafael');
});

test('t106 — PATCH /auto-resolution unblocks with an actor that is not a user', async (t) => {
  requireArtifacts(...ARTIFACTS);
  const ctx = await startControlPlane(t);
  const { getEventsByEntity } = await loadEvents();

  const job = await createJob(ctx, { title: 'x', entry_node_id: 'entrada' });
  const created = await request<InputRequest>(ctx, 'POST', '/v1/input-requests', {
    job_id: job.id,
    ...FULL_BODY,
  });
  assert.equal(created.status, 201);

  const resolved = await request<InputRequest>(
    ctx,
    'PATCH',
    `/v1/input-requests/${created.body.id}/auto-resolution`,
    { answer: 'Keep 0002', based_on: 'default_answer' },
  );
  assert.equal(resolved.status, 200);

  const after = await request<Job>(ctx, 'GET', `/v1/jobs/${job.id}`);
  assert.equal(after.body.blocked, false, 'the automatic gate unblocks too');
  assert.equal(after.body.block_reason, null);

  const jobEvents = getEventsByEntity(ctx.db, 'job', job.id);
  assert.deepEqual(
    jobEvents.map((event) => event.type),
    ['job.created', 'job.blocked', 'job.unblocked'],
  );
  assert.notEqual(
    jobEvents[2].actor.type,
    'user',
    'the audit ALWAYS distinguishes unblocked-by-a-person from unblocked-by-the-system',
  );
});

test('AT12 — PATCH /v1/input-requests/:id/answer records the human answer', async (t) => {
  requireArtifacts(...ARTIFACTS);
  const ctx = await startControlPlane(t);
  const { getEventsByEntity } = await loadEvents();

  const job = await createJob(ctx, { title: 'x', entry_node_id: 'entrada' });
  const created = await request<InputRequest>(ctx, 'POST', '/v1/input-requests', {
    job_id: job.id,
    ...FULL_BODY,
  });
  assert.equal(created.status, 201);

  const response = await request<InputRequest>(
    ctx,
    'PATCH',
    `/v1/input-requests/${created.body.id}/answer`,
    { answer: 'Keep 0002', answered_by: 'rafael' },
  );

  assert.equal(response.status, 200);
  assert.equal(response.body.status, 'answered');
  assert.equal(response.body.source, 'user');
  assert.equal(response.body.answer, 'Keep 0002');
  assert.equal(response.body.answered_by, 'rafael');
  assert.ok(!Number.isNaN(Date.parse(response.body.answered_at ?? '')));

  const events = getEventsByEntity(ctx.db, 'input_request', created.body.id);
  assert.deepEqual(
    events.map((event) => event.type),
    ['input_request.created', 'input_request.answered'],
  );
  assert.deepEqual(events[1].data, { answer: 'Keep 0002', answered_by: 'rafael' });
  assert.equal(events[1].actor.type, 'user', 'the answer came from a person');
});

test('AT13 — PATCH /v1/input-requests/:id/auto-resolution records the automatic origin', async (t) => {
  requireArtifacts(...ARTIFACTS);
  const ctx = await startControlPlane(t);
  const { getEventsByEntity } = await loadEvents();

  const job = await createJob(ctx, { title: 'x', entry_node_id: 'entrada' });
  const created = await request<InputRequest>(ctx, 'POST', '/v1/input-requests', {
    job_id: job.id,
    ...FULL_BODY,
  });
  assert.equal(created.status, 201);

  const response = await request<InputRequest>(
    ctx,
    'PATCH',
    `/v1/input-requests/${created.body.id}/auto-resolution`,
    { answer: 'Keep 0002', based_on: 'default_answer' },
  );

  assert.equal(response.status, 200);
  assert.equal(response.body.status, 'answered');
  assert.equal(response.body.source, 'auto');
  assert.equal(response.body.answer, 'Keep 0002');

  const events = getEventsByEntity(ctx.db, 'input_request', created.body.id);
  assert.deepEqual(
    events.map((event) => event.type),
    ['input_request.created', 'input_request.auto_resolved'],
  );
  assert.deepEqual(events[1].data, {
      answer: 'Keep 0002',
    based_on: 'default_answer',
  });
  assert.notEqual(
    events[1].actor.type,
    'user',
    'the audit ALWAYS separates approved-by-user from approved-by-system',
  );

  // The enum is checked against a STILL PENDING input request, and not against
  // the one closed above: since t149 an already answered one is refused with a
  // 409 before the body is ever read, which would hide the 400 this asserts.
  const pending = await request<InputRequest>(ctx, 'POST', '/v1/input-requests', {
    job_id: job.id,
    ...FULL_BODY,
  });
  assert.equal(pending.status, 201);

  const invalid = await request(
    ctx,
    'PATCH',
    `/v1/input-requests/${pending.body.id}/auto-resolution`,
    { answer: 'whatever it may be', based_on: 'a hunch' },
  );
  assert.equal(invalid.status, 400, 'based_on is a closed enum');
});

test('AT14 — GET /v1/input-requests?status=pending&execution_id=7 gives enough to answer', async (t) => {
  requireArtifacts(...ARTIFACTS);
  const ctx = await startControlPlane(t);

  const ofSeven = await createJob(ctx, {
    title: 'from seven',
    entry_node_id: 'entrada',
    execution_id: 7,
  });
  const ofEight = await createJob(ctx, {
    title: 'from eight',
    entry_node_id: 'entrada',
    execution_id: 8,
  });

  const create = async (jobId: number): Promise<InputRequest> => {
    const response = await request<InputRequest>(ctx, 'POST', '/v1/input-requests', {
      job_id: jobId,
      ...FULL_BODY,
    });
    assert.equal(response.status, 201);
    return response.body;
  };

  const pending = await create(ofSeven.id);
  const answered = await create(ofSeven.id);
  await create(ofEight.id);

  await request(ctx, 'PATCH', `/v1/input-requests/${answered.id}/answer`, {
    answer: 'ok',
    answered_by: 'rafael',
  });

  const response = await request<{ input_requests: InputRequest[] }>(
    ctx,
    'GET',
    '/v1/input-requests?status=pending&execution_id=7',
  );
  assert.equal(response.status, 200);
  assert.deepEqual(
    response.body.input_requests.map((row) => row.id),
    [pending.id],
  );

  const [queued] = response.body.input_requests;
  assert.equal(queued.question, FULL_BODY.question);
  assert.equal(queued.context, FULL_BODY.context);
  assert.deepEqual(queued.options, FULL_BODY.options);
  assert.equal(queued.recommendation, FULL_BODY.recommendation);
  assert.equal(queued.default_answer, FULL_BODY.default_answer);
  assert.equal(queued.job_id, ofSeven.id);
});

test('t127 — the old Portuguese input-request paths no longer exist', async (t) => {
  requireArtifacts(...ARTIFACTS);
  const ctx = await startControlPlane(t);

  const job = await createJob(ctx, { title: 'x', entry_node_id: 'entrada' });
  const created = await request<InputRequest>(ctx, 'POST', '/v1/input-requests', {
    job_id: job.id,
    ...FULL_BODY,
  });
  assert.equal(created.status, 201);

  for (const [method, routePath] of [
    ['POST', '/v1/perguntas'],
    ['GET', '/v1/perguntas'],
    ['PATCH', `/v1/perguntas/${created.body.id}/resposta`],
    ['PATCH', `/v1/perguntas/${created.body.id}/auto_resolucao`],
  ] as const) {
    const response = await request(
      ctx,
      method,
      routePath,
      method === 'GET' ? undefined : { answer: 'x' },
    );
    assert.equal(response.status, 404, `${method} ${routePath} should be gone (D18)`);
  }
});

test('t107 AT3 — GET /v1/input-requests?job_id= slices by job inside the same execution', async (t) => {
  requireArtifacts(...ARTIFACTS);
  const ctx = await startControlPlane(t);

  // Same execution on both: the slice this test charges for is the JOB one,
  // which is what the screen's timeline needs to find the waits.
  const watched = await createJob(ctx, {
    title: 'the one the screen opens',
    entry_node_id: 'entrada',
    execution_id: 7,
  });
  const neighbour = await createJob(ctx, {
    title: 'the other one of the same round',
    entry_node_id: 'entrada',
    execution_id: 7,
  });

  const ask = async (jobId: number): Promise<InputRequest> => {
    const response = await request<InputRequest>(ctx, 'POST', '/v1/input-requests', {
      job_id: jobId,
      ...FULL_BODY,
    });
    assert.equal(response.status, 201);
    return response.body;
  };

  const pending = await ask(watched.id);
  const answered = await ask(watched.id);
  const neighbours = await ask(neighbour.id);

  await request(ctx, 'PATCH', `/v1/input-requests/${answered.id}/answer`, {
      answer: 'Keep 0002',
    answered_by: 'rafael',
  });

  const ofTheJob = await request<{ input_requests: InputRequest[] }>(
    ctx,
    'GET',
    `/v1/input-requests?job_id=${watched.id}`,
  );
  assert.equal(ofTheJob.status, 200);
  assert.deepEqual(
    ofTheJob.body.input_requests.map((item) => item.id),
    [pending.id, answered.id],
    'with no status filter, both of the job — the answered one included (the timeline needs it)',
  );
  assert.ok(
    !ofTheJob.body.input_requests.some((item) => item.id === neighbours.id),
    "the neighbour's input request shares the execution, but not the job",
  );

  const onlyPending = await request<{ input_requests: InputRequest[] }>(
    ctx,
    'GET',
    `/v1/input-requests?status=pending&job_id=${watched.id}`,
  );
  assert.deepEqual(
    onlyPending.body.input_requests.map((item) => item.id),
    [pending.id],
    'the filters add up as AND',
  );

  const invalid = await request(ctx, 'GET', '/v1/input-requests?job_id=abc');
  assert.equal(invalid.status, 400, 'an invalid filter is 400, never a silently ignored filter');
});

/** Creates an input request with the given text and returns the pending projection. */
async function askQuestion(
  ctx: TestContext,
  jobId: number,
  text: string,
): Promise<InputRequest> {
  const response = await request<InputRequest>(ctx, 'POST', '/v1/input-requests', {
    job_id: jobId,
    ...FULL_BODY,
    question: text,
  });
  assert.equal(response.status, 201);
  return response.body;
}

/** Creates and already answers — the shape of everything that can become a precedent. */
async function askAndAnswer(
  ctx: TestContext,
  jobId: number,
  text: string,
  answer: string,
): Promise<InputRequest> {
  const created = await askQuestion(ctx, jobId, text);
  const closed = await request<InputRequest>(
    ctx,
    'PATCH',
    `/v1/input-requests/${created.id}/answer`,
    { answer: answer, answered_by: 'rafael' },
  );
  assert.equal(closed.status, 200);
  return closed.body;
}

/** Queries the precedent base of one input request. */
async function precedentsOf(
  ctx: TestContext,
  id: number,
  query = '',
): Promise<{ status: number; body: { precedents: Precedent[] } }> {
  return await request<{ precedents: Precedent[] }>(
    ctx,
    'GET',
    `/v1/input-requests/${id}/precedents${query}`,
  );
}

test('AT3 — GET /v1/input-requests/:id/precedents of a nonexistent id is 404', async (t) => {
  requireArtifacts(...ARTIFACTS, SIMILARITY_ARTIFACT);
  const ctx = await startControlPlane(t);

  const response = await precedentsOf(ctx, 99999);
  assert.equal(response.status, 404);
  assert.equal(
    (response.body as unknown as { error: string }).error,
    'not_found',
    "the 404 is the house's (`notFound`), not the router's generic one",
  );
});

test('AT4 — with no answered input request in the project, precedents is an empty list', async (t) => {
  requireArtifacts(...ARTIFACTS, SIMILARITY_ARTIFACT);
  const ctx = await startControlPlane(t);

  const job = await createJob(ctx, { title: 'x', entry_node_id: 'entrada' });
  const pending = await askQuestion(ctx, job.id, 'Renumber the migration to 0004?');

  const response = await precedentsOf(ctx, pending.id);
  assert.equal(response.status, 200, '"found nothing" is 200 with an empty list, never 404 nor 500');
  assert.deepEqual(response.body, { precedents: [] });
});

test('AT5 — the precedent is the similar answered one, and the query never includes itself', async (t) => {
  requireArtifacts(...ARTIFACTS, SIMILARITY_ARTIFACT);
  const ctx = await startControlPlane(t);

  const job = await createJob(ctx, { title: 'x', entry_node_id: 'entrada' });

  const similar = await askAndAnswer(
    ctx,
    job.id,
    'Renumber the migration to 0003?',
    'Keep 0002',
  );
  await askAndAnswer(ctx, job.id, 'Which engine adapter goes in dispatch?', 'Claude Code');

  const queried = await askQuestion(ctx, job.id, 'Renumber the migration to 0004?');

  const response = await precedentsOf(ctx, queried.id);
  assert.equal(response.status, 200);
  assert.deepEqual(
    response.body.precedents.map((row) => row.id),
    [similar.id],
    'an answered one with no token in common is a precedent of nothing',
  );

  const [precedent] = response.body.precedents;
  assert.ok(precedent.similarity > 0, 'the score is what makes the ranking auditable');
  assert.ok(precedent.similarity <= 1);
  assert.equal(precedent.question, 'Renumber the migration to 0003?');
  assert.equal(precedent.answer, 'Keep 0002', 'a precedent is there to show WHAT was decided');
  assert.equal(precedent.source, 'user');
  assert.equal(precedent.answered_by, 'rafael');
  assert.equal(precedent.kind, 'question');
  assert.ok(!Number.isNaN(Date.parse(precedent.created_at)));
  assert.ok(!Number.isNaN(Date.parse(precedent.answered_at ?? '')));

  // Once answered it becomes a candidate precedent for the OTHERS — never for
  // itself, which would always be the top of the ranking with score 1.
  const closed = await request<InputRequest>(
    ctx,
    'PATCH',
    `/v1/input-requests/${queried.id}/answer`,
    { answer: 'Renumber to 0004', answered_by: 'rafael' },
  );
  assert.equal(closed.status, 200);

  const after = await precedentsOf(ctx, queried.id);
  assert.equal(after.status, 200);
  assert.deepEqual(
    after.body.precedents.map((row) => row.id),
    [similar.id],
  );
});

test('AT6 — an answered one from another project is never a precedent, not even with identical text', async (t) => {
  requireArtifacts(...ARTIFACTS, SIMILARITY_ARTIFACT);
  const ctx = await startControlPlane(t);

  const text = 'Renumber the migration to 0003?';

  // A DECLARED project since t411, and the mirror below says which one it is
  // reading from: the route resolves the scope before the repository runs, so
  // an undeclared `project_id` is now a `404 unknown_project` and an unscoped
  // read is the default project's. What this case is about — a precedent never
  // crossing the boundary, in either direction — is untouched.
  const second = await declareSecondProject(ctx);
  const otherJob = await createJob(ctx, {
    title: 'from another project',
    entry_node_id: 'entrada',
    project_id: second,
  });
  const theirs = await askAndAnswer(ctx, otherJob.id, text, 'Keep 0002');

  const mine = await createJob(ctx, { title: 'mine', entry_node_id: 'entrada' });
  const queried = await askQuestion(ctx, mine.id, text);

  const response = await precedentsOf(ctx, queried.id);
  assert.equal(response.status, 200);
  assert.deepEqual(
    response.body.precedents,
    [],
    "a precedent belongs to the asker's project; identical text does not pierce the isolation",
  );

  // And the mirror: whoever asks from the other side sees their own history.
  const fromThere = await askQuestion(ctx, otherJob.id, text);
  const theirPrecedents = await precedentsOf(ctx, fromThere.id, `?project_id=${second}`);
  assert.deepEqual(
    theirPrecedents.body.precedents.map((row) => row.id),
    [theirs.id],
  );
});

test('AT7 — limite cuts from the top of the ranking, and a value above the ceiling is clamped', async (t) => {
  requireArtifacts(...ARTIFACTS, SIMILARITY_ARTIFACT);
  const ctx = await startControlPlane(t);

  const job = await createJob(ctx, { title: 'x', entry_node_id: 'entrada' });

  const closest = await askAndAnswer(
    ctx,
    job.id,
    'Renumber the migration to 0003?',
    'Keep 0002',
  );
  const further = await askAndAnswer(ctx, job.id, 'Renumber everything?', 'Do not renumber');

  const queried = await askQuestion(ctx, job.id, 'Renumber the migration to 0004?');

  const both = await precedentsOf(ctx, queried.id);
  assert.equal(both.status, 200);
  assert.deepEqual(
    both.body.precedents.map((row) => row.id),
    [closest.id, further.id],
    'the order is the score one, descending',
  );
  assert.ok(
    both.body.precedents[0].similarity > both.body.precedents[1].similarity,
    "the ranking is explainable from the response's own body",
  );

  const capped = await precedentsOf(ctx, queried.id, '?limit=1');
  assert.equal(capped.status, 200);
  assert.deepEqual(
    capped.body.precedents.map((row) => row.id),
    [closest.id],
    'cutting by the limit cuts the tail, not the head',
  );

  // The limit is a screen-size knob, not a correctness rule: a value out of
  // range is clamped to the ceiling, and does not become a 400.
  const aboveCeiling = await precedentsOf(ctx, queried.id, '?limit=999');
  assert.equal(aboveCeiling.status, 200);
  assert.deepEqual(
    aboveCeiling.body.precedents.map((row) => row.id),
    [closest.id, further.id],
  );

  const belowFloor = await precedentsOf(ctx, queried.id, '?limit=0');
  assert.equal(belowFloor.status, 200);
  assert.deepEqual(
    belowFloor.body.precedents.map((row) => row.id),
    [closest.id],
    'zero and negative are clamped to the floor of 1, for the same reason',
  );
});

/** Reads one input request back through the listing (there is no GET by id). */
async function readBack(ctx: TestContext, jobId: number, id: number): Promise<InputRequest> {
  const response = await request<{ input_requests: InputRequest[] }>(
    ctx,
    'GET',
    `/v1/input-requests?job_id=${jobId}`,
  );
  assert.equal(response.status, 200);
  const found = response.body.input_requests.find((item) => item.id === id);
  assert.ok(found !== undefined, `input request ${id} disappeared from the listing`);
  return found;
}

test('t149 AT1 — answering the same input request twice is a 409, and the first answer stands', async (t) => {
  requireArtifacts(...ARTIFACTS);
  const ctx = await startControlPlane(t);
  const { getEventsByEntity } = await loadEvents();

  const job = await createJob(ctx, { title: 'x', entry_node_id: 'entrada' });
  const created = await askQuestion(ctx, job.id, 'Renumber the migration to 0003?');

  const first = await request<InputRequest>(
    ctx,
    'PATCH',
    `/v1/input-requests/${created.id}/answer`,
    { answer: 'Keep 0002', answered_by: 'rafael' },
  );
  assert.equal(first.status, 200);

  const retry = await request<{ error: string; details: string[] }>(
    ctx,
    'PATCH',
    `/v1/input-requests/${created.id}/answer`,
    { answer: 'Renumber to 0003', answered_by: 'somebody-else' },
  );
  assert.equal(retry.status, 409, 'the second answer is a conflict, never a silent overwrite');
  assert.equal(retry.body.error, 'conflict');
  assert.ok(
    retry.body.details.some((detail) => detail.includes('answered')),
    `the 409 has to say what state refused it: ${JSON.stringify(retry.body.details)}`,
  );

  // The decision that stands is the FIRST one: an answer already acted upon
  // (the job went back to the queue) cannot be rewritten by whoever retried.
  const stored = await readBack(ctx, job.id, created.id);
  assert.equal(stored.answer, 'Keep 0002');
  assert.equal(stored.answered_by, 'rafael');
  assert.equal(stored.source, 'user');
  assert.equal(stored.answered_at, first.body.answered_at);

  const events = getEventsByEntity(ctx.db, 'input_request', created.id);
  assert.deepEqual(
    events.map((event) => event.type),
    ['input_request.created', 'input_request.answered'],
    'the refused retry writes NOTHING: no second answer event',
  );
});

test('t149 AT2 — /auto-resolution over an already answered input request is a 409 too', async (t) => {
  requireArtifacts(...ARTIFACTS);
  const ctx = await startControlPlane(t);
  const { getEventsByEntity } = await loadEvents();

  const job = await createJob(ctx, { title: 'x', entry_node_id: 'entrada' });
  const created = await askQuestion(ctx, job.id, 'Renumber the migration to 0003?');

  const answered = await request<InputRequest>(
    ctx,
    'PATCH',
    `/v1/input-requests/${created.id}/answer`,
    { answer: 'Keep 0002', answered_by: 'rafael' },
  );
  assert.equal(answered.status, 200);

  // The hole is across the two routes, not inside one of them: both close the
  // same input request through the same helper.
  const auto = await request<{ error: string }>(
    ctx,
    'PATCH',
    `/v1/input-requests/${created.id}/auto-resolution`,
    { answer: 'Keep 0002', based_on: 'default_answer' },
  );
  assert.equal(auto.status, 409);
  assert.equal(auto.body.error, 'conflict');

  const stored = await readBack(ctx, job.id, created.id);
  assert.equal(
    stored.source,
    'user',
    'a decision taken by a person never flips to "auto" afterwards — that is the audit',
  );
  assert.equal(stored.answered_by, 'rafael');

  const events = getEventsByEntity(ctx.db, 'input_request', created.id);
  assert.deepEqual(
    events.map((event) => event.type),
    ['input_request.created', 'input_request.answered'],
    'no input_request.auto_resolved contradicting the input_request.answered before it',
  );
});

test('t149 AT3 — a stale answer never unblocks a job that is waiting on another question', async (t) => {
  requireArtifacts(...ARTIFACTS);
  const ctx = await startControlPlane(t);
  const { getEventsByEntity } = await loadEvents();

  const job = await createJob(ctx, { title: 'x', entry_node_id: 'entrada' });

  const first = await askQuestion(ctx, job.id, 'Renumber the migration to 0003?');
  const answered = await request<InputRequest>(
    ctx,
    'PATCH',
    `/v1/input-requests/${first.id}/answer`,
    { answer: 'Keep 0002', answered_by: 'rafael' },
  );
  assert.equal(answered.status, 200);

  const unblocked = await request<Job>(ctx, 'GET', `/v1/jobs/${job.id}`);
  assert.equal(unblocked.body.blocked, false, 'the legitimate answer returned it to the queue');

  // The job asks something ELSE and stops again. This is the state the retry
  // must not touch.
  const second = await askQuestion(ctx, job.id, 'Which engine adapter goes in dispatch?');
  const blockedAgain = await request<Job>(ctx, 'GET', `/v1/jobs/${job.id}`);
  assert.equal(blockedAgain.body.blocked, true);
  assert.equal(blockedAgain.body.block_reason, `awaiting the answer to input request ${second.id}`);

  const retry = await request<{ error: string }>(
    ctx,
    'PATCH',
    `/v1/input-requests/${first.id}/answer`,
    { answer: 'Keep 0002', answered_by: 'rafael' },
  );
  assert.equal(retry.status, 409);
  assert.equal(retry.body.error, 'conflict');

  const after = await request<Job>(ctx, 'GET', `/v1/jobs/${job.id}`);
  assert.equal(
    after.body.blocked,
    true,
    'answering an OLD question does not lower a flag raised by a new one',
  );
  assert.equal(
    after.body.block_reason,
    `awaiting the answer to input request ${second.id}`,
    'the job is still waiting on the question nobody answered',
  );

  const jobEvents = getEventsByEntity(ctx.db, 'job', job.id);
  assert.deepEqual(
    jobEvents.map((event) => event.type),
    [
      'job.created',
      'job.blocked',
      'job.unblocked',
      'job.blocked',
    ],
    'exactly one unblock, and it is the legitimate one — the retry appends nothing',
  );
});

test('t149 AT4 — answering an input request that does not exist is still a 404', async (t) => {
  requireArtifacts(...ARTIFACTS);
  const ctx = await startControlPlane(t);

  const answer = await request<{ error: string }>(
    ctx,
    'PATCH',
    '/v1/input-requests/98765/answer',
    { answer: 'x', answered_by: 'rafael' },
  );
  assert.equal(answer.status, 404, 'reading before writing did not turn a 404 into a 409');
  assert.equal(answer.body.error, 'not_found');

  const auto = await request<{ error: string }>(
    ctx,
    'PATCH',
    '/v1/input-requests/98765/auto-resolution',
    { answer: 'x', based_on: 'default_answer' },
  );
  assert.equal(auto.status, 404);
  assert.equal(auto.body.error, 'not_found');
});

/* -------------------------------------------------------------------------- */
/* Reads that resolve the project through the owning job (t411)                */
/* -------------------------------------------------------------------------- */

/**
 * The second project every t411 case reads from.
 *
 * Declared through `POST /v1/projects`, because the routes under test refuse a
 * scope no project answers to — the same `404 unknown_project`
 * `GET /v1/classes?project_id=99` already gives.
 */
async function declareSecondProject(ctx: TestContext): Promise<number> {
  const created = await request<{ id: number }>(ctx, 'POST', '/v1/projects', { name: 'second' });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return created.body.id;
}

test('t411 — GET /v1/input-requests?project_id= lists only that project\'s queue', async (t) => {
  requireArtifacts(...ARTIFACTS);
  const ctx = await startControlPlane(t);
  const second = await declareSecondProject(ctx);

  const theirJob = await createJob(ctx, {
    title: 'of the second project',
    entry_node_id: 'entrada',
    project_id: second,
    execution_id: 7,
  });
  const myJob = await createJob(ctx, {
    title: 'of the default project',
    entry_node_id: 'entrada',
    execution_id: 7,
  });

  const theirs = await askQuestion(ctx, theirJob.id, 'Which engine adapter goes in dispatch?');
  const mine = await askQuestion(ctx, myJob.id, 'Renumber the migration to 0003?');

  const listed = await request<{ input_requests: InputRequest[] }>(
    ctx,
    'GET',
    `/v1/input-requests?project_id=${second}`,
  );
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.deepEqual(
    listed.body.input_requests.map((item) => item.id),
    [theirs.id],
    "the queue is the owning job's project, and nothing else",
  );

  const undeclared = await request<{ input_requests: InputRequest[] }>(
    ctx,
    'GET',
    '/v1/input-requests',
  );
  assert.equal(undeclared.status, 200);
  assert.deepEqual(
    undeclared.body.input_requests.map((item) => item.id),
    [mine.id],
    'an absent scope is the default project, exactly as every other route reads it',
  );

  // The status slice still adds up as AND on top of the scope.
  const pending = await request<{ input_requests: InputRequest[] }>(
    ctx,
    'GET',
    `/v1/input-requests?project_id=${second}&status=answered`,
  );
  assert.deepEqual(pending.body.input_requests, [], 'AND, not OR');
});

test('t411 — GET /v1/input-requests?project_id=<unknown> is a 404 unknown_project', async (t) => {
  requireArtifacts(...ARTIFACTS);
  const ctx = await startControlPlane(t);

  const job = await createJob(ctx, { title: 'mine', entry_node_id: 'entrada' });
  await askQuestion(ctx, job.id, 'Renumber the migration to 0003?');

  const refused = await request<{ error: string; project_id: number }>(
    ctx,
    'GET',
    '/v1/input-requests?project_id=99',
  );
  assert.equal(refused.status, 404, JSON.stringify(refused.body));
  assert.equal(refused.body.error, 'unknown_project');
  assert.equal(refused.body.project_id, 99, 'the refusal names the scope nobody answers to');
});

test('t411 — precedents refuse an input request of another project, and answer their own', async (t) => {
  requireArtifacts(...ARTIFACTS, SIMILARITY_ARTIFACT);
  const ctx = await startControlPlane(t);
  const second = await declareSecondProject(ctx);

  const text = 'Renumber the migration to 0003?';

  const theirJob = await createJob(ctx, {
    title: 'of the second project',
    entry_node_id: 'entrada',
    project_id: second,
  });
  const theirs = await askAndAnswer(ctx, theirJob.id, text, 'Keep 0002');
  const theirQuestion = await askQuestion(ctx, theirJob.id, text);

  // The SAME refusal an unknown id gets: from the default project that input
  // request does not exist, and a second code here would leak that it does
  // somewhere else.
  const fromDefault = await request<{ error: string }>(
    ctx,
    'GET',
    `/v1/input-requests/${theirQuestion.id}/precedents?project_id=1`,
  );
  assert.equal(fromDefault.status, 404, JSON.stringify(fromDefault.body));
  assert.equal(fromDefault.body.error, 'not_found');

  const undeclared = await precedentsOf(ctx, theirQuestion.id);
  assert.equal(undeclared.status, 404, 'an absent scope is the default project, not "any"');

  const fromTheirs = await precedentsOf(ctx, theirQuestion.id, `?project_id=${second}`);
  assert.equal(fromTheirs.status, 200, JSON.stringify(fromTheirs.body));
  assert.deepEqual(
    fromTheirs.body.precedents.map((row) => row.id),
    [theirs.id],
    'whoever asks from inside the project still sees its own history',
  );

  // ...and the default project's own precedent base is untouched.
  const myJob = await createJob(ctx, { title: 'mine', entry_node_id: 'entrada' });
  const myPrecedent = await askAndAnswer(ctx, myJob.id, text, 'Renumber to 0003');
  const myQuestion = await askQuestion(ctx, myJob.id, text);
  const mine = await precedentsOf(ctx, myQuestion.id);
  assert.equal(mine.status, 200);
  assert.deepEqual(
    mine.body.precedents.map((row) => row.id),
    [myPrecedent.id],
  );
});

/* -------------------------------------------------------------------------- */
/* t371 — `origin`: which mechanism raised this question                       */
/*                                                                            */
/* A nullable, unconstrained column, and the whole reason it exists is that    */
/* the runner has to recognise ITS OWN write-failure question before it opens  */
/* a worktree. Every question that exists today, and every ordinary one this   */
/* ticket does not touch, reads `null` — which is exactly what it is.          */
/*                                                                            */
/* Not a fourth `kind`: that column carries a closed `CHECK` (`0003`, and its  */
/* mirror in `event-validation.ts`), and widening it means a table rebuild for */
/* a fact that is not the KIND of escalation at all. One `ADD COLUMN`, no      */
/* backfill, no constraint — `setting.key`'s own posture.                      */
/* -------------------------------------------------------------------------- */

/** t371's own artifacts, required by name the way every suite here does it. */
const T371_ORIGIN_ARTIFACTS = ['migrations/0035_input_request_origin.sql'];

/** The tag the runner writes when a declared output could not be delivered. */
const EXTERNAL_OUTPUT_WRITE = 'external_output_write';

test('t371 AT-C5 — an ordinary question has no origin, and says so with null', async (t) => {
  requireArtifacts(...ARTIFACTS, ...T371_ORIGIN_ARTIFACTS);
  const ctx = await startControlPlane(t);
  const job = await createJob(ctx, { title: 'an ordinary doubt', entry_node_id: 'entrada' });

  const asked = await askQuestion(ctx, job.id, 'Renumber the migration to 0003?');
  assert.equal(
    (asked as InputRequest & { origin?: unknown }).origin,
    null,
    'the projection carries the field, and its value is the absence itself',
  );

  const listed = await request<{ input_requests: (InputRequest & { origin?: unknown })[] }>(
    ctx,
    'GET',
    `/v1/input-requests?job_id=${job.id}`,
  );
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.equal(listed.body.input_requests[0].origin, null, 'and so does the listing');
});

test('t371 AT-C6 — POST /v1/input-requests stores an origin, and the event carries it', async (t) => {
  requireArtifacts(...ARTIFACTS, ...T371_ORIGIN_ARTIFACTS);
  const ctx = await startControlPlane(t);
  const job = await createJob(ctx, { title: 'a delivery that did not land', entry_node_id: 'deliver' });

  const created = await request<InputRequest & { origin?: unknown }>(
    ctx,
    'POST',
    '/v1/input-requests',
    {
      job_id: job.id,
      ...FULL_BODY,
      question: 'Step `deliver` writes outside the system and did not finish cleanly',
      options: ['retry', 'skip this output', 'mark as done'],
      auto_approvable: false,
      origin: EXTERNAL_OUTPUT_WRITE,
    },
  );
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.origin, EXTERNAL_OUTPUT_WRITE);
  assert.equal(created.body.auto_approvable, false, 'a side-effect fault is never auto-answered');

  const row = ctx.db
    .prepare('SELECT origin FROM input_request WHERE id = ?')
    .get(created.body.id) as { origin: string | null };
  assert.equal(row.origin, EXTERNAL_OUTPUT_WRITE, 'the column and the projection agree');

  const events = ctx.db
    .prepare("SELECT data FROM event WHERE type = 'input_request.created' ORDER BY id DESC LIMIT 1")
    .get() as { data: string };
  assert.equal(
    (JSON.parse(events.data) as { origin?: unknown }).origin,
    EXTERNAL_OUTPUT_WRITE,
    'the payload is where the fact is audited, exactly as node_id already is',
  );
});

test('t371 AT-C7 — GET /v1/input-requests?origin= filters, and adds up with the others', async (t) => {
  requireArtifacts(...ARTIFACTS, ...T371_ORIGIN_ARTIFACTS);
  const ctx = await startControlPlane(t);
  const job = await createJob(ctx, { title: 'a job with both kinds of doubt', entry_node_id: 'deliver' });

  const ordinary = await askQuestion(ctx, job.id, 'Which name does the file take?');
  const raised = await request<InputRequest>(ctx, 'POST', '/v1/input-requests', {
    job_id: job.id,
    ...FULL_BODY,
    question: 'Step `deliver` writes outside the system and did not finish cleanly',
    auto_approvable: false,
    origin: EXTERNAL_OUTPUT_WRITE,
  });
  assert.equal(raised.status, 201, JSON.stringify(raised.body));

  const tagged = await request<{ input_requests: InputRequest[] }>(
    ctx,
    'GET',
    `/v1/input-requests?origin=${EXTERNAL_OUTPUT_WRITE}`,
  );
  assert.equal(tagged.status, 200, JSON.stringify(tagged.body));
  assert.deepEqual(
    tagged.body.input_requests.map((row) => row.id),
    [raised.body.id],
    'the ordinary question is not one of these, and neither is any question written before the column',
  );

  const unknownOrigin = await request<{ input_requests: InputRequest[] }>(
    ctx,
    'GET',
    '/v1/input-requests?origin=nobody_writes_this',
  );
  assert.equal(unknownOrigin.status, 200);
  assert.deepEqual(unknownOrigin.body.input_requests, [], 'an unknown tag is an empty result');

  // Answering it makes it the row the runner's own pre-worktree read looks for:
  // job, status and origin, three filters that have to be an AND.
  const answered = await request<InputRequest>(
    ctx,
    'PATCH',
    `/v1/input-requests/${raised.body.id}/answer`,
    { answer: 'skip this output', answered_by: 'rafael' },
  );
  assert.equal(answered.status, 200, JSON.stringify(answered.body));

  const found = await request<{ input_requests: InputRequest[] }>(
    ctx,
    'GET',
    `/v1/input-requests?job_id=${job.id}&status=answered&origin=${EXTERNAL_OUTPUT_WRITE}`,
  );
  assert.equal(found.status, 200, JSON.stringify(found.body));
  assert.deepEqual(
    found.body.input_requests.map((row) => row.id),
    [raised.body.id],
  );

  // ...and the ordinary question, answered too, still does not come back.
  const closedOrdinary = await request<InputRequest>(
    ctx,
    'PATCH',
    `/v1/input-requests/${ordinary.id}/answer`,
    { answer: 'the one it already has', answered_by: 'rafael' },
  );
  assert.equal(closedOrdinary.status, 200);

  const stillOne = await request<{ input_requests: InputRequest[] }>(
    ctx,
    'GET',
    `/v1/input-requests?job_id=${job.id}&status=answered&origin=${EXTERNAL_OUTPUT_WRITE}`,
  );
  assert.deepEqual(
    stillOne.body.input_requests.map((row) => row.id),
    [raised.body.id],
    'an answered question with no origin is not an answered question with this one',
  );
});

test('t371 AT-C8 — the column is added, not rebuilt, and nothing is backfilled', async () => {
  requireArtifacts(...ARTIFACTS, ...T371_ORIGIN_ARTIFACTS);

  // The prose is stripped first: the migration's header explains why there is no
  // CHECK and no rebuild, and a scan that read the comment would conclude the
  // opposite of what the file does.
  const sql = readFileSync(
    path.join(path.resolve(import.meta.dirname, '..'), 'migrations/0035_input_request_origin.sql'),
    'utf8',
  )
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('--'))
    .join('\n');

  assert.ok(
    /ALTER TABLE input_request\s+ADD COLUMN origin TEXT/i.test(sql),
    'one ADD COLUMN and nothing else is what makes every existing row read null',
  );
  assert.ok(!/NOT NULL/i.test(sql), 'a NOT NULL here would need a value for rows that have none');
  assert.ok(!/CHECK/i.test(sql), 'no CHECK: a closed enum is what this column exists to avoid');
  assert.ok(!/UPDATE input_request/i.test(sql), 'and no backfill: null is the honest value');
  assert.ok(!/DROP TABLE/i.test(sql), 'and no table rebuild, which is the whole point of `origin`');
});
