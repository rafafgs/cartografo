/**
 * Acceptance tests of what a runner declares it serves, and of presence while
 * it holds a lease (t1534, tests 1-8).
 *
 * No test waits out the presence window: `last_seen_at` is backdated in the
 * table, and the clock of a lease write is injected where an old instant is
 * what the case is about.
 *
 * English only.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { grantLease, renewLease } from '../src/repositories/leases.ts';
import { RUNNER_LIVENESS_SECONDS } from '../src/repositories/runners.ts';
import { request, startControlPlane, type TestContext } from './support.ts';

/** What a runner declares it serves. */
interface Serves {
  all: boolean;
  project_ids: number[];
  skipped_project_ids: number[];
}

/** The runner row, as the API answers it. */
interface RunnerRow {
  id: string;
  status: string;
  last_seen_at: string;
  serves: Serves | null;
}

/** Project every lease below is asked under. */
const PROJECT_ID = 1;

const DECLARED: Serves = { all: false, project_ids: [3, 1, 3, 2], skipped_project_ids: [3, 3, 1] };
const STORED: Serves = { all: false, project_ids: [1, 2, 3], skipped_project_ids: [1, 3] };

/** `POST /v1/runners`, asserting nothing about the answer. */
function pair(ctx: TestContext, body: Record<string, unknown>) {
  return request<{ runner: RunnerRow; token: string | null; error?: string; field?: string }>(
    ctx,
    'POST',
    '/v1/runners',
    body,
  );
}

/** The row of one runner in `GET /v1/runners`, or `undefined` when it is not listed. */
async function listed(ctx: TestContext, id: string): Promise<RunnerRow | undefined> {
  const { status, body } = await request<{ runners: RunnerRow[] }>(ctx, 'GET', '/v1/runners');
  assert.equal(status, 200);
  return body.runners.find((runner) => runner.id === id);
}

/** The columns as the table holds them, past whatever the listing filters. */
function stored(ctx: TestContext, id: string): { status: string; last_seen_at: string } {
  return ctx.db.prepare('SELECT status, last_seen_at FROM runner WHERE id = ?').get(id) as {
    status: string;
    last_seen_at: string;
  };
}

/** Backdates a runner past the presence window. */
function goSilent(ctx: TestContext, id: string): string {
  const instant = new Date(Date.now() - (RUNNER_LIVENESS_SECONDS + 60) * 1000).toISOString();
  ctx.db.prepare('UPDATE runner SET last_seen_at = ? WHERE id = ?').run(instant, id);
  return instant;
}

/** The body of a lease request. */
function leaseRequest(runnerId: string, jobId: number) {
  return {
    runner_id: runnerId,
    project_id: PROJECT_ID,
    job_id: jobId,
    runner_cap: 10,
    project_cap: 10,
    ttl_seconds: 3_600,
  };
}

/** Grants a lease over HTTP and answers its id. */
async function lease(ctx: TestContext, runnerId: string, jobId: number): Promise<number> {
  const { status, body } = await request<{ lease: { id: number } }>(
    ctx,
    'POST',
    '/v1/leases',
    leaseRequest(runnerId, jobId),
  );
  assert.equal(status, 201);
  return body.lease.id;
}

test('t1534 AT1 — pairing with serves returns it sorted and de-duplicated, on POST and GET', async (t) => {
  const ctx = await startControlPlane(t);

  const paired = await pair(ctx, { id: 'runner-a', serves: DECLARED });
  assert.equal(paired.status, 201);
  assert.deepEqual(paired.body.runner.serves, STORED);
  assert.deepEqual((await listed(ctx, 'runner-a'))?.serves, STORED);

  // The retirement answer carries it too: it is on every runner row returned.
  const retired = await request<{ runner: RunnerRow }>(ctx, 'POST', '/v1/runners/runner-a/retirements');
  assert.equal(retired.status, 200);
  assert.deepEqual(retired.body.runner.serves, STORED);
});

test('t1534 AT2 — a runner paired with only an id has serves: null on both', async (t) => {
  const ctx = await startControlPlane(t);

  const paired = await pair(ctx, { id: 'runner-a' });
  assert.equal(paired.status, 201);
  assert.equal(paired.body.runner.serves, null);
  const row = await listed(ctx, 'runner-a');
  assert.ok(row !== undefined && 'serves' in row, 'the key is there, and it says null');
  assert.equal(row.serves, null);
});

test('t1534 AT3 — absent or null serves keeps the stored value; another value replaces it', async (t) => {
  const ctx = await startControlPlane(t);
  await pair(ctx, { id: 'runner-a', serves: DECLARED });

  const absent = await pair(ctx, { id: 'runner-a' });
  assert.equal(absent.status, 200);
  assert.deepEqual(absent.body.runner.serves, STORED);

  const nulled = await pair(ctx, { id: 'runner-a', serves: null });
  assert.equal(nulled.status, 200);
  assert.deepEqual(nulled.body.runner.serves, STORED);

  const replacement: Serves = { all: true, project_ids: [7], skipped_project_ids: [] };
  const replaced = await pair(ctx, { id: 'runner-a', serves: replacement });
  assert.deepEqual(replaced.body.runner.serves, replacement);
  assert.deepEqual((await listed(ctx, 'runner-a'))?.serves, replacement);
});

test('t1534 AT4 — an invalid shape is 400 invalid_serves with its field, and writes nothing', async (t) => {
  const ctx = await startControlPlane(t);
  await pair(ctx, { id: 'runner-known', name: 'the known one', serves: DECLARED });
  const before = stored(ctx, 'runner-known');

  const good = { all: false, project_ids: [1], skipped_project_ids: [] };
  const cases: Array<[unknown, string]> = [
    ['all', 'serves'],
    [7, 'serves'],
    [true, 'serves'],
    [[], 'serves'],
    [{}, 'serves.all'],
    [{ ...good, all: 'yes' }, 'serves.all'],
    [{ project_ids: [1], skipped_project_ids: [] }, 'serves.all'],
    [{ all: false, skipped_project_ids: [] }, 'serves.project_ids'],
    [{ ...good, project_ids: 1 }, 'serves.project_ids'],
    [{ ...good, project_ids: [0] }, 'serves.project_ids'],
    [{ ...good, project_ids: [-1] }, 'serves.project_ids'],
    [{ ...good, project_ids: [1.5] }, 'serves.project_ids'],
    [{ ...good, project_ids: ['1'] }, 'serves.project_ids'],
    [{ ...good, project_ids: [null] }, 'serves.project_ids'],
    [{ all: false, project_ids: [1] }, 'serves.skipped_project_ids'],
    [{ ...good, skipped_project_ids: null }, 'serves.skipped_project_ids'],
    [{ ...good, skipped_project_ids: [0] }, 'serves.skipped_project_ids'],
  ];

  for (const [serves, field] of cases) {
    const label = JSON.stringify(serves);

    const fresh = await pair(ctx, { id: 'runner-new', serves });
    assert.equal(fresh.status, 400, label);
    assert.equal(fresh.body.error, 'invalid_serves', label);
    assert.equal(fresh.body.field, field, label);

    const known = await pair(ctx, { id: 'runner-known', name: 'renamed', serves });
    assert.equal(known.status, 400, label);
    assert.equal(known.body.field, field, label);
  }

  const count = (sql: string): number => (ctx.db.prepare(sql).get('runner-new') as { n: number }).n;
  assert.equal(count('SELECT count(*) AS n FROM runner WHERE id = ?'), 0, 'no runner row');
  assert.equal(count('SELECT count(*) AS n FROM credential WHERE runner_id = ?'), 0, 'no credential');

  assert.deepEqual(stored(ctx, 'runner-known'), before, 'the existing row was not touched');
  const row = await listed(ctx, 'runner-known');
  assert.deepEqual(row?.serves, STORED);
  assert.equal((row as unknown as { name: string }).name, 'the known one');
});

test('t1534 AT5 — a heartbeat lists a silent runner again', async (t) => {
  const ctx = await startControlPlane(t);
  await pair(ctx, { id: 'runner-a' });
  const leaseId = await lease(ctx, 'runner-a', 10);

  const silentSince = goSilent(ctx, 'runner-a');
  assert.equal(await listed(ctx, 'runner-a'), undefined, 'silent past the window: not listed');

  const beat = await request(ctx, 'POST', `/v1/leases/${String(leaseId)}/heartbeats`);
  assert.equal(beat.status, 200);

  const row = await listed(ctx, 'runner-a');
  assert.ok(row !== undefined, 'listed again');
  assert.equal(row.status, 'active');
  assert.ok(row.last_seen_at > silentSince, `${row.last_seen_at} is newer than ${silentSince}`);
});

test('t1534 AT6 — a granted lease lists a silent runner again', async (t) => {
  const ctx = await startControlPlane(t);
  await pair(ctx, { id: 'runner-a' });

  goSilent(ctx, 'runner-a');
  assert.equal(await listed(ctx, 'runner-a'), undefined);

  await lease(ctx, 'runner-a', 10);

  assert.equal((await listed(ctx, 'runner-a'))?.status, 'active');
});

test('t1534 AT7 — a heartbeat does not revive a retired runner', async (t) => {
  const ctx = await startControlPlane(t);
  await pair(ctx, { id: 'runner-a' });
  const leaseId = await lease(ctx, 'runner-a', 10);
  await request(ctx, 'POST', '/v1/runners/runner-a/retirements');

  const beat = await request(ctx, 'POST', `/v1/leases/${String(leaseId)}/heartbeats`);
  assert.equal(beat.status, 200);

  assert.equal(stored(ctx, 'runner-a').status, 'retired');
  assert.equal(await listed(ctx, 'runner-a'), undefined);
});

test('t1534 AT8 — a grant or heartbeat from an older clock never moves last_seen_at back', async (t) => {
  const ctx = await startControlPlane(t);
  await pair(ctx, { id: 'runner-a' });
  const before = stored(ctx, 'runner-a').last_seen_at;
  const past = '2026-01-01T00:00:00.000Z';

  const granted = grantLease(ctx.db, leaseRequest('runner-a', 10), { now: () => past });
  assert.ok(granted.lease !== null);
  assert.equal(stored(ctx, 'runner-a').last_seen_at, before, 'grant');

  renewLease(ctx.db, { id: granted.lease.id }, { now: () => past });
  assert.equal(stored(ctx, 'runner-a').last_seen_at, before, 'heartbeat');

  // ...and a newer clock does move it, with the very instant of the lease write.
  const future = '2999-01-01T00:00:00.000Z';
  const renewed = renewLease(ctx.db, { id: granted.lease.id }, { now: () => future });
  assert.equal(stored(ctx, 'runner-a').last_seen_at, renewed.heartbeat_at);
});
