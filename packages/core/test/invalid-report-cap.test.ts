/**
 * Acceptance tests of the cap over sessions whose report was not valid JSON
 * (t1580, AT12–AT15).
 *
 * The runner closes such a session `failed` with `failure_kind:
 * "invalid_report"` and the parse failure in `error`, and the node runs again.
 * What stops the retries is the control plane's existing streak guard, which
 * counts these closures exactly as it counts a kind-less `failed` one — and, when
 * the closure that reaches the cap is one of them, says that the report did not
 * parse and that running the node again is the remedy.
 *
 * Every state is built through the real API against a registered graph.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  PACKAGE_ROOT,
  createJob,
  request,
  resolvePins,
  startControlPlane,
  type Event,
  type TestContext,
} from './support.ts';

const MINIMAL_GRAPH = path.resolve(PACKAGE_ROOT, '../../schema/examples/graph-valid-minimal.json');
const NODE = 'redigir';
const PARSE_ERROR =
  "Expected ',' or '}' after property value in JSON at position 31 (line 2 column 2)";

interface JobRead {
  blocked: boolean;
  block_reason: string | null;
}

/** How a session ends. */
interface Ending {
  status: string;
  failure_kind?: string;
  error?: string;
}

const INVALID: Ending = { status: 'failed', failure_kind: 'invalid_report', error: PARSE_ERROR };
const FAILED: Ending = { status: 'failed' };

/** Registers the minimal graph, optionally declaring a cap of its own. */
async function registerGraph(ctx: TestContext, cap?: number): Promise<string> {
  const document = JSON.parse(readFileSync(MINIMAL_GRAPH, 'utf8')) as Record<string, unknown>;
  if (cap !== undefined) {
    document.problem_class = `nota-curta-invalid-report-cap-${String(cap)}`;
    document.max_consecutive_failures = cap;
  }
  await resolvePins(ctx, document);
  const response = await request<{ graph_version: { id: string } }>(ctx, 'POST', '/v1/graphs', document);
  assert.equal(response.status, 201, `POST /v1/graphs returned ${response.status}`);
  return response.body.graph_version.id;
}

async function newJob(ctx: TestContext, versionId: string): Promise<number> {
  const job = await createJob(ctx, {
    title: 'the note whose reports do not parse',
    entry_node_id: NODE,
    graph_version_id: versionId,
  });
  return job.id;
}

/** Opens a session and closes it as the runner does. */
async function endSession(ctx: TestContext, jobId: number, ending: Ending): Promise<number> {
  const opened = await request<{ id: number }>(ctx, 'POST', '/v1/sessions', {
    job_id: jobId,
    node_id: NODE,
    engine: 'claude-code',
    working_dir: '/tmp/cartografo',
    prompt: 'Draft the note.',
  });
  assert.equal(opened.status, 201, `POST /v1/sessions returned ${opened.status}`);
  const id = opened.body.id;

  const finished = await request(ctx, 'PATCH', `/v1/sessions/${id}/finish`, {
    status: ending.status,
    exit_code: ending.status === 'completed' ? 0 : ending.failure_kind === 'invalid_report' ? 0 : 1,
    ...(ending.failure_kind === undefined ? {} : { failure_kind: ending.failure_kind }),
    ...(ending.error === undefined ? {} : { error: ending.error }),
  });
  assert.equal(finished.status, 200, `PATCH /finish returned ${finished.status}`);
  return id;
}

async function readJob(ctx: TestContext, jobId: number): Promise<JobRead> {
  const response = await request<JobRead>(ctx, 'GET', `/v1/jobs/${jobId}`);
  assert.equal(response.status, 200);
  return response.body;
}

async function blockEvents(ctx: TestContext, jobId: number): Promise<Event[]> {
  const response = await request<{ events: Event[] }>(ctx, 'GET', `/v1/jobs/${jobId}/events`);
  assert.equal(response.status, 200);
  return response.body.events.filter((event) => event.type === 'job.blocked');
}

async function assertBlocked(ctx: TestContext, jobId: number, count: number): Promise<string> {
  const job = await readJob(ctx, jobId);
  assert.equal(job.blocked, true, 'the run reached the cap');
  const events = await blockEvents(ctx, jobId);
  assert.equal(events.length, 1, 'one block, one event');
  assert.equal(events[0].data.consecutive_failures, count);
  assert.equal(events[0].data.reason, job.block_reason);
  return job.block_reason ?? '';
}

async function assertNotBlocked(ctx: TestContext, jobId: number, why: string): Promise<void> {
  assert.equal((await readJob(ctx, jobId)).blocked, false, why);
  assert.deepEqual(await blockEvents(ctx, jobId), [], why);
}

test('t1580 AT12 — three invalid-report closures block the job, with the reason', async (t) => {
  const ctx = await startControlPlane(t);
  const job = await newJob(ctx, await registerGraph(ctx));

  await endSession(ctx, job, INVALID);
  await assertNotBlocked(ctx, job, 'one is not the cap');
  await endSession(ctx, job, INVALID);
  await assertNotBlocked(ctx, job, 'neither is two');
  const third = await endSession(ctx, job, INVALID);

  const reason = await assertBlocked(ctx, job, 3);
  assert.equal(
    reason,
    `Node \`${NODE}\` failed 3 sessions in a row, which is the cap for this problem class. ` +
      'The job stopped here instead of going on being leased: every attempt costs a whole ' +
      `session. The report of the last one, session ${String(third)}, was not valid JSON, so ` +
      `nothing was recorded. Parse error: ${PARSE_ERROR}. Running the node again is the ` +
      'remedy: unblock the job.',
  );
});

test('t1580 AT13 — a cap of 1 blocks on the first invalid report', async (t) => {
  const ctx = await startControlPlane(t);
  const job = await newJob(ctx, await registerGraph(ctx, 1));

  await endSession(ctx, job, INVALID);

  const reason = await assertBlocked(ctx, job, 1);
  assert.ok(reason.includes('was not valid JSON'), reason);
});

test('t1580 AT14 — a completed session between invalid reports resets the run', async (t) => {
  const ctx = await startControlPlane(t);
  const job = await newJob(ctx, await registerGraph(ctx));

  await endSession(ctx, job, INVALID);
  await endSession(ctx, job, INVALID);
  await endSession(ctx, job, { status: 'completed' });
  await endSession(ctx, job, INVALID);
  await endSession(ctx, job, INVALID);
  await assertNotBlocked(ctx, job, 'two since the success');

  await endSession(ctx, job, INVALID);
  await assertBlocked(ctx, job, 3);
});

test('t1580 AT15 — plain failures and invalid reports make one run; the closing one picks the words', async (t) => {
  const ctx = await startControlPlane(t);
  const versionId = await registerGraph(ctx);

  const closedByInvalid = await newJob(ctx, versionId);
  await endSession(ctx, closedByInvalid, FAILED);
  await endSession(ctx, closedByInvalid, INVALID);
  await assertNotBlocked(ctx, closedByInvalid, 'two is below the cap');
  const last = await endSession(ctx, closedByInvalid, INVALID);
  const first = await assertBlocked(ctx, closedByInvalid, 3);
  assert.ok(first.includes(`session ${String(last)}, was not valid JSON`), first);

  const closedByFailed = await newJob(ctx, versionId);
  await endSession(ctx, closedByFailed, INVALID);
  await endSession(ctx, closedByFailed, INVALID);
  await endSession(ctx, closedByFailed, FAILED);
  const second = await assertBlocked(ctx, closedByFailed, 3);
  assert.equal(
    second,
    `Node \`${NODE}\` failed 3 sessions in a row, which is the cap for this problem class. ` +
      'The job stopped here instead of going on being leased: every attempt costs a whole ' +
      'session and the last ones all ended the same way. Read the transcripts of those ' +
      'sessions, fix what they point at, and unblock.',
  );
});
