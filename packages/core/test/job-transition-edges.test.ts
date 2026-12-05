/**
 * Acceptance tests of the edge rule of a transition (t1715).
 *
 * A job moves only along an edge its graph version declares, and a cancelled job
 * does not move. A refused transition answers a coded `409` and writes nothing.
 *
 * Everything goes through the HTTP API, over the minimal example graph (one
 * edge, `redigir` → `revisar`) or a variant of it.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  PACKAGE_ROOT,
  countEvents,
  createJob,
  request,
  resolvePins,
  startControlPlane,
  type Event,
  type Job,
  type TestContext,
} from './support.ts';

const MINIMAL_GRAPH = path.resolve(
  PACKAGE_ROOT,
  '..',
  '..',
  'schema',
  'examples',
  'graph-valid-minimal.json',
);

/** A hash no project has ever registered. */
const UNREGISTERED_VERSION = `sha256:${'0'.repeat(64)}`;

/** The job projection, with the derived terminal flag. */
type JobProjection = Job & { completed: boolean };

/** The body of a refused transition. */
interface Refusal {
  error: string;
  message: string;
  job_id: number;
  current_node_id: string;
  to_node_id: string;
  graph_version_id: string;
  allowed_to_node_ids: string[];
}

/** The slice of the graph document the variants below touch. */
interface GraphFixture {
  nodes: Array<Record<string, unknown>>;
  edges: Array<Record<string, unknown>>;
  final_nodes: string[];
  custom_fields: unknown[];
}

/** Registers the minimal graph, after `change` has had its way with it. */
async function registerGraph(
  ctx: TestContext,
  change: (document: GraphFixture) => void = () => {},
): Promise<string> {
  const document = JSON.parse(readFileSync(MINIMAL_GRAPH, 'utf8')) as GraphFixture;
  change(document);
  await resolvePins(ctx, document as unknown as Record<string, unknown>);

  const response = await request<{ graph_version: { id: string } }>(
    ctx,
    'POST',
    '/v1/graphs',
    document,
  );
  assert.equal(response.status, 201, `POST /v1/graphs returned ${response.status}`);
  return response.body.graph_version.id;
}

/** Declares the return edge `revisar` → `redigir`. */
function withReturnEdge(document: GraphFixture): void {
  document.edges.push({ from: 'revisar', to: 'redigir', condition: 'rework' });
}

/** A job born on `redigir`; with no version, nothing gates its moves. */
async function jobOn(ctx: TestContext, version?: string): Promise<Job> {
  return await createJob(ctx, {
    title: 'a short note',
    entry_node_id: 'redigir',
    ...(version === undefined ? {} : { graph_version_id: version }),
  });
}

/** Asks the route for a transition. */
async function move(
  ctx: TestContext,
  jobId: number,
  body: Record<string, unknown>,
): Promise<{ status: number; body: Refusal & JobProjection }> {
  return await request<Refusal & JobProjection>(
    ctx,
    'POST',
    `/v1/jobs/${jobId}/transitions`,
    body,
  );
}

/** Takes a transition that has to be accepted. */
async function moveTo(ctx: TestContext, jobId: number, node: string): Promise<JobProjection> {
  const response = await move(ctx, jobId, { to_node_id: node });
  assert.equal(response.status, 200, `transition to ${node} returned ${response.status}`);
  assert.equal(response.body.current_node_id, node);
  return response.body;
}

async function read(ctx: TestContext, jobId: number): Promise<JobProjection> {
  const response = await request<JobProjection>(ctx, 'GET', `/v1/jobs/${jobId}`);
  assert.equal(response.status, 200);
  return response.body;
}

/** The `job.transitioned` events of one job. */
async function transitionsOf(ctx: TestContext, jobId: number): Promise<Event[]> {
  const response = await request<{ events: Event[] }>(ctx, 'GET', `/v1/jobs/${jobId}/events`);
  assert.equal(response.status, 200);
  return response.body.events.filter((event) => event.type === 'job.transitioned');
}

async function cancel(ctx: TestContext, jobId: number): Promise<void> {
  const response = await request(ctx, 'POST', `/v1/jobs/${jobId}/cancellations`, {});
  assert.equal(response.status, 200, `the cancellation returned ${response.status}`);
}

/** Runs the pinned step of the final node, which is what completes the job. */
async function runFinalNode(ctx: TestContext, jobId: number): Promise<void> {
  const opened = await request<{ id: number }>(ctx, 'POST', '/v1/sessions', {
    job_id: jobId,
    node_id: 'revisar',
    engine: 'claude-code',
    working_dir: '/tmp/cartografo',
    prompt: 'review and close',
  });
  assert.equal(opened.status, 201, `POST /v1/sessions returned ${opened.status}`);
  const finished = await request(ctx, 'PATCH', `/v1/sessions/${opened.body.id}/finish`, {
    status: 'completed',
    exit_code: 0,
    output: { outcome: 'pass', evidence: 'the note answers the stated theme' },
  });
  assert.equal(finished.status, 200, `PATCH /finish returned ${finished.status}`);
  assert.equal((await read(ctx, jobId)).completed, true, 'the fixture job has to arrive');
}

/** Asserts that a transition is refused with `code` and writes nothing at all. */
async function assertRefused(
  ctx: TestContext,
  jobId: number,
  to: string,
  code: 'transition_not_an_edge' | 'job_cancelled',
): Promise<Refusal> {
  const before = await read(ctx, jobId);
  const events = countEvents(ctx);

  const response = await move(ctx, jobId, { to_node_id: to });
  assert.equal(response.status, 409, `transition to ${to} returned ${response.status}`);
  assert.equal(response.body.error, code);

  const after = await read(ctx, jobId);
  assert.equal(after.current_node_id, before.current_node_id);
  assert.equal(after.updated_at, before.updated_at);
  assert.equal(countEvents(ctx), events, 'a refusal records no event');
  return response.body;
}

test('t1715 AT1 — a target that is not a node is refused with the whole refusal body', async (t) => {
  const ctx = await startControlPlane(t);
  const version = await registerGraph(ctx);
  const job = await jobOn(ctx, version);

  const body = await assertRefused(ctx, job.id, 'nowhere', 'transition_not_an_edge');

  const { message, ...fields } = body;
  assert.deepEqual(fields, {
    error: 'transition_not_an_edge',
    job_id: job.id,
    current_node_id: 'redigir',
    to_node_id: 'nowhere',
    graph_version_id: version,
    allowed_to_node_ids: ['revisar'],
  });
  for (const named of ['redigir', 'nowhere', 'revisar']) {
    assert.ok(message.includes(named), `the message has to name ${named}: ${message}`);
  }
});

test('t1715 AT2 — the reverse of an edge and an undeclared self-edge are refused', async (t) => {
  const ctx = await startControlPlane(t);
  const version = await registerGraph(ctx);

  const onFinal = await jobOn(ctx, version);
  await moveTo(ctx, onFinal.id, 'revisar');
  const reverse = await assertRefused(ctx, onFinal.id, 'redigir', 'transition_not_an_edge');
  assert.deepEqual(reverse.allowed_to_node_ids, []);
  assert.match(reverse.message, /no outgoing edge/);

  const onEntry = await jobOn(ctx, version);
  await assertRefused(ctx, onEntry.id, 'redigir', 'transition_not_an_edge');
});

test('t1715 AT3 — after a refused first transition the next one is still the first', async (t) => {
  const ctx = await startControlPlane(t);
  const version = await registerGraph(ctx);
  const job = await jobOn(ctx, version);

  await assertRefused(ctx, job.id, 'nowhere', 'transition_not_an_edge');
  await moveTo(ctx, job.id, 'revisar');

  const [event] = await transitionsOf(ctx, job.id);
  assert.equal(event.data.from_node_id, null);
});

test('t1715 AT4 — the same transition sent twice moves the job once', async (t) => {
  const ctx = await startControlPlane(t);
  const version = await registerGraph(ctx);
  const job = await jobOn(ctx, version);

  await moveTo(ctx, job.id, 'revisar');
  const again = await assertRefused(ctx, job.id, 'revisar', 'transition_not_an_edge');

  assert.equal(again.current_node_id, 'revisar');
  assert.equal((await transitionsOf(ctx, job.id)).length, 1);
});

test('t1715 AT5 — a node with two exits accepts each and lists both on a refusal', async (t) => {
  const ctx = await startControlPlane(t);
  const version = await registerGraph(ctx, (document) => {
    document.nodes.push({ ...structuredClone(document.nodes[1]), id: 'arquivar' });
    document.edges.push({ from: 'redigir', to: 'arquivar', condition: 'discard' });
    document.final_nodes.push('arquivar');
  });

  const reviewed = await jobOn(ctx, version);
  await moveTo(ctx, reviewed.id, 'revisar');
  const archived = await jobOn(ctx, version);
  await moveTo(ctx, archived.id, 'arquivar');

  const third = await jobOn(ctx, version);
  const refused = await assertRefused(ctx, third.id, 'nowhere', 'transition_not_an_edge');
  assert.deepEqual(refused.allowed_to_node_ids, ['revisar', 'arquivar']);
  assert.ok(refused.message.includes('revisar') && refused.message.includes('arquivar'));
});

test('t1715 AT6 — a cancelled job does not move, along an edge or otherwise', async (t) => {
  const ctx = await startControlPlane(t);
  const version = await registerGraph(ctx);
  const job = await jobOn(ctx, version);
  await cancel(ctx, job.id);

  const declared = await assertRefused(ctx, job.id, 'revisar', 'job_cancelled');
  const { message, ...fields } = declared;
  assert.deepEqual(fields, { error: 'job_cancelled', job_id: job.id });
  assert.match(message, /was cancelled/);
  assert.match(message, /does not move/);

  await assertRefused(ctx, job.id, 'nowhere', 'job_cancelled');
});

test('t1715 AT7 — a cancelled job with no graph version does not move either', async (t) => {
  const ctx = await startControlPlane(t);
  const job = await jobOn(ctx);
  await cancel(ctx, job.id);

  await assertRefused(ctx, job.id, 'revisar', 'job_cancelled');
});

test('t1715 AT8 — a completed job on a leaf final node stays there, completed', async (t) => {
  const ctx = await startControlPlane(t);
  const version = await registerGraph(ctx);
  const job = await jobOn(ctx, version);
  await moveTo(ctx, job.id, 'revisar');
  await runFinalNode(ctx, job.id);

  await assertRefused(ctx, job.id, 'redigir', 'transition_not_an_edge');
  assert.equal((await read(ctx, job.id)).completed, true);
});

test('t1715 AT9 — a non-edge is refused before the required-fields gate', async (t) => {
  const ctx = await startControlPlane(t);
  const version = await registerGraph(ctx, (document) => {
    document.custom_fields = [{ name: 'premise_source', type: 'string', required_at: 'redigir' }];
  });
  const job = await jobOn(ctx, version);

  await assertRefused(ctx, job.id, 'nowhere', 'transition_not_an_edge');
});

test('t1715 AT10 — a completed job takes the exit its final node declares', async (t) => {
  const ctx = await startControlPlane(t);
  const version = await registerGraph(ctx, withReturnEdge);
  const job = await jobOn(ctx, version);
  await moveTo(ctx, job.id, 'revisar');
  await runFinalNode(ctx, job.id);

  await moveTo(ctx, job.id, 'redigir');
});

test('t1715 AT11 — without a resolvable graph version any move is accepted', async (t) => {
  const ctx = await startControlPlane(t);

  const unversioned = await jobOn(ctx);
  await moveTo(ctx, unversioned.id, 'anywhere');

  const unresolved = await jobOn(ctx, UNREGISTERED_VERSION);
  await moveTo(ctx, unresolved.id, 'anywhere');
});

test('t1715 AT12 — a body with no to_node_id is a 400, never one of the new codes', async (t) => {
  const ctx = await startControlPlane(t);
  const version = await registerGraph(ctx);
  const versioned = await jobOn(ctx, version);
  const cancelled = await jobOn(ctx, version);
  await cancel(ctx, cancelled.id);

  for (const job of [versioned, cancelled]) {
    const response = await move(ctx, job.id, {});
    assert.equal(response.status, 400);
    assert.equal(response.body.error, 'validation_failed');
  }
});
