/**
 * Acceptance tests of the cap over sessions that end `timed_out` (t1541, AT5–AT9).
 *
 * The incident: a factory verify node ended `timed_out` four times in 25 minutes
 * and was dispatched again every time, because the control plane's streak guard
 * counted only `failed` closes — and a timed-out one even reset a run of
 * failures.
 *
 * Every state is built through the real API against a registered graph. Where an
 * exact duration is asserted, the session's two stamps are pinned through the
 * test's own database handle, by a trigger that fires on the closing write, so
 * that the stamps the reason is built from are never the wall clock's.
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
const OPENED = '2026-11-29T10:00:00.000Z';

interface JobRead {
  blocked: boolean;
  block_reason: string | null;
}

/** How a session ends, and how long the test says it ran. */
interface Ending {
  status: string;
  timeout_reason?: string;
  failure_kind?: string;
  seconds?: number;
}

/** Registers the minimal graph, optionally declaring a cap of its own. */
async function registerGraph(ctx: TestContext, cap?: number): Promise<string> {
  const document = JSON.parse(readFileSync(MINIMAL_GRAPH, 'utf8')) as Record<string, unknown>;
  if (cap !== undefined) {
    document.problem_class = `nota-curta-timed-out-cap-${String(cap)}`;
    document.max_consecutive_failures = cap;
  }
  await resolvePins(ctx, document);
  const response = await request<{ graph_version: { id: string } }>(
    ctx,
    'POST',
    '/v1/graphs',
    document,
  );
  assert.equal(response.status, 201, `POST /v1/graphs returned ${response.status}`);
  return response.body.graph_version.id;
}

async function newJob(ctx: TestContext, versionId: string): Promise<number> {
  const job = await createJob(ctx, {
    title: 'the note whose sessions run out of time',
    entry_node_id: NODE,
    graph_version_id: versionId,
  });
  return job.id;
}

/**
 * Opens a session and closes it as the runner does.
 *
 * @returns The session's id.
 */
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

  if (ending.seconds !== undefined) {
    const finishedAt = new Date(Date.parse(OPENED) + ending.seconds * 1000).toISOString();
    // `exec` takes no parameters; every value here is the test's own.
    ctx.db.exec(
      `CREATE TRIGGER pin_stamps_${String(id)} AFTER UPDATE OF status ON session
         WHEN NEW.id = ${String(id)}
       BEGIN
         UPDATE session SET opened_at = '${OPENED}', finished_at = '${finishedAt}'
          WHERE id = NEW.id;
       END`,
    );
  }

  const finished = await request(ctx, 'PATCH', `/v1/sessions/${id}/finish`, {
    status: ending.status,
    exit_code: ending.status === 'completed' ? 0 : 1,
    ...(ending.timeout_reason === undefined ? {} : { timeout_reason: ending.timeout_reason }),
    ...(ending.failure_kind === undefined ? {} : { failure_kind: ending.failure_kind }),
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

/** Asserts the job is blocked once, with that count, and returns the reason. */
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

const TIMED_OUT: Ending = { status: 'timed_out', timeout_reason: 'wall_clock' };
const FAILED: Ending = { status: 'failed' };

test('t1541 AT5 — three timed-out sessions on a node block the job, with the reason', async (t) => {
  const ctx = await startControlPlane(t);
  const job = await newJob(ctx, await registerGraph(ctx));

  const first = await endSession(ctx, job, { ...TIMED_OUT, seconds: 372 });
  await assertNotBlocked(ctx, job, 'one timeout is not a pattern');
  const second = await endSession(ctx, job, {
    status: 'timed_out',
    timeout_reason: 'silence',
    seconds: 4,
  });
  await assertNotBlocked(ctx, job, 'and neither is two');
  const third = await endSession(ctx, job, { ...TIMED_OUT, seconds: 3600 });

  const reason = await assertBlocked(ctx, job, 3);
  assert.ok(reason.includes(`\`${NODE}\``), reason);
  assert.ok(reason.includes('timed out 3 sessions in a row'), reason);
  assert.ok(
    reason.includes(
      `Timed out: session ${String(first)} ran 6m 12s (wall_clock); ` +
        `session ${String(second)} ran 4s (silence); ` +
        `session ${String(third)} ran 1h 0m 0s (wall_clock).`,
    ),
    reason,
  );
});

test('t1541 AT6 — timed-out and failed sessions make one run', async (t) => {
  const ctx = await startControlPlane(t);
  const versionId = await registerGraph(ctx);

  const mostlyFailed = await newJob(ctx, versionId);
  await endSession(ctx, mostlyFailed, FAILED);
  await endSession(ctx, mostlyFailed, TIMED_OUT);
  await assertNotBlocked(ctx, mostlyFailed, 'two is below the cap');
  await endSession(ctx, mostlyFailed, FAILED);
  const first = await assertBlocked(ctx, mostlyFailed, 3);
  assert.ok(first.includes('1 timed out, 2 failed'), first);

  const mostlyTimedOut = await newJob(ctx, versionId);
  await endSession(ctx, mostlyTimedOut, TIMED_OUT);
  await endSession(ctx, mostlyTimedOut, FAILED);
  await endSession(ctx, mostlyTimedOut, TIMED_OUT);
  const second = await assertBlocked(ctx, mostlyTimedOut, 3);
  assert.ok(second.includes('2 timed out, 1 failed'), second);
});

test('t1541 AT7 — a session that worked resets a run of timeouts', async (t) => {
  const ctx = await startControlPlane(t);
  const job = await newJob(ctx, await registerGraph(ctx));

  const before = [
    await endSession(ctx, job, TIMED_OUT),
    await endSession(ctx, job, TIMED_OUT),
  ];
  before.push(await endSession(ctx, job, { status: 'completed' }));
  await endSession(ctx, job, TIMED_OUT);
  await assertNotBlocked(ctx, job, 'the count is trailing');

  await endSession(ctx, job, TIMED_OUT);
  await assertNotBlocked(ctx, job, 'two since the success');
  await endSession(ctx, job, TIMED_OUT);

  const reason = await assertBlocked(ctx, job, 3);
  for (const id of before) {
    assert.doesNotMatch(reason, new RegExp(`session ${String(id)}\\b`), reason);
  }
});

test('t1541 AT8 — a cap of 1 blocks on the first timeout', async (t) => {
  const ctx = await startControlPlane(t);
  const job = await newJob(ctx, await registerGraph(ctx, 1));

  await endSession(ctx, job, TIMED_OUT);

  await assertBlocked(ctx, job, 1);
});

test('t1541 AT9 — a refused timeout stays with the runner; a quota one is counted', async (t) => {
  const ctx = await startControlPlane(t);
  const versionId = await registerGraph(ctx, 1);

  const refused = await newJob(ctx, versionId);
  await endSession(ctx, refused, { ...TIMED_OUT, failure_kind: 'engine_refusal' });
  await assertNotBlocked(ctx, refused, 'the runner blocks a refusal itself');

  const throttled = await newJob(ctx, versionId);
  await endSession(ctx, throttled, { ...TIMED_OUT, failure_kind: 'quota' });
  await assertBlocked(ctx, throttled, 1);
});
