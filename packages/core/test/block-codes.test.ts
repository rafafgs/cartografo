/**
 * Acceptance tests of the block code (t1716, AT1–AT12, control-plane half).
 *
 * Every block says what kind it is with a code from a closed list, and carries
 * the data that explains it, so that a consumer never reads a sentence or makes
 * extra reads to act on a block. The list, the route, the event, the projection
 * and the two blocks the control plane raises on its own account are pinned
 * here; the runner's producers are `packages/runner/test/dispatch/block-codes.test.ts`.
 */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type * as ConnectionModule from '../src/db/connection.ts';
import type * as MigrateModule from '../src/db/migrate.ts';
import type * as BlockCodeModule from '../src/domain/block-code.ts';
import type * as StreakModule from '../src/domain/failure-streak.ts';
import { runCli, startControlPlane as startCliPlane, temporaryArea } from './cli-support.ts';
import {
  MIGRATIONS_DIR,
  PACKAGE_ROOT,
  createJob,
  request,
  requireArtifacts,
  resolvePins,
  startControlPlane,
  type Event,
  type TestContext,
} from './support.ts';

const REPO_ROOT = path.resolve(PACKAGE_ROOT, '..', '..');
const MINIMAL_GRAPH = path.join(REPO_ROOT, 'schema/examples/graph-valid-minimal.json');
const SCHEMA_FILE = path.join(REPO_ROOT, 'specs/events/schemas/job.blocked.schema.json');
const MODULE_PATH = 'src/domain/block-code.ts';
const MIGRATION = '0041_job_block_code.sql';
const NODE = 'redigir';

/** The four codes the control plane raises; every other one is the runner's. */
const CORE_ONLY = ['unclassified', 'input_request_pending', 'failure_streak', 'abandoned_attempts'];

const ALL_CODES = [
  ...CORE_ONLY,
  'question_at_never_node',
  'routing_at_never_node',
  'uncommitted_work',
  'engine_refusal',
  'output_schema_refused',
  'main_line_advance_failed',
  'artifact_refused',
  'external_output_failed',
  'artifact_upload_exhausted',
  'skill_input_unresolved',
  'skill_not_registered',
  'skill_pin_mismatch',
  'engine_unknown',
  'permission_policy_refused',
  'capability_unmapped',
  'command_line_too_long',
  'input_values_too_large',
  'graph_version_missing',
  'executor_environment_failed',
  'external_input_failed',
  'pre_session_retries_exhausted',
  'subgraph_refused',
  'child_stuck',
];

interface JobRead {
  id: number;
  blocked: boolean;
  block_reason: string | null;
  block_code: string | null;
  block_data: Record<string, unknown> | null;
}

async function blockCodes(): Promise<typeof BlockCodeModule> {
  requireArtifacts(MODULE_PATH);
  return (await import(new URL(`../${MODULE_PATH}`, import.meta.url).href)) as typeof BlockCodeModule;
}

async function readJob(ctx: TestContext, id: number): Promise<JobRead> {
  const response = await request<JobRead>(ctx, 'GET', `/v1/jobs/${id}`);
  assert.equal(response.status, 200);
  return response.body;
}

async function blocksOf(ctx: TestContext, jobId: number): Promise<Event[]> {
  const response = await request<{ events: Event[] }>(ctx, 'GET', `/v1/jobs/${jobId}/events`);
  assert.equal(response.status, 200);
  return response.body.events.filter((event) => event.type === 'job.blocked');
}

async function block(ctx: TestContext, jobId: number, body: Record<string, unknown>): Promise<JobRead> {
  const response = await request<JobRead>(ctx, 'POST', `/v1/jobs/${jobId}/blocks`, body);
  assert.equal(response.status, 200, `POST /blocks answered ${response.status}: ${JSON.stringify(response.body)}`);
  return response.body;
}

async function newJob(ctx: TestContext, title: string, extra: Record<string, unknown> = {}): Promise<number> {
  return (await createJob(ctx, { title, entry_node_id: NODE, ...extra })).id;
}

function cleared(job: JobRead): void {
  assert.equal(job.blocked, false);
  assert.equal(job.block_reason, null);
  assert.equal(job.block_code, null);
  assert.equal(job.block_data, null);
}

async function registerGraph(ctx: TestContext, cap?: number): Promise<string> {
  const document = JSON.parse(readFileSync(MINIMAL_GRAPH, 'utf8')) as Record<string, unknown>;
  if (cap !== undefined) {
    document.problem_class = `nota-curta-block-code-${String(cap)}`;
    document.max_consecutive_failures = cap;
  }
  await resolvePins(ctx, document);
  const response = await request<{ graph_version: { id: string } }>(ctx, 'POST', '/v1/graphs', document);
  assert.equal(response.status, 201, `POST /v1/graphs returned ${response.status}`);
  return response.body.graph_version.id;
}

async function openSession(ctx: TestContext, jobId: number): Promise<number> {
  const opened = await request<{ id: number }>(ctx, 'POST', '/v1/sessions', {
    job_id: jobId,
    node_id: NODE,
    engine: 'claude-code',
    working_dir: '/tmp/cartografo',
    prompt: 'Draft the note.',
  });
  assert.equal(opened.status, 201, `POST /v1/sessions returned ${opened.status}`);
  return opened.body.id;
}

async function endSession(ctx: TestContext, jobId: number, ending: Record<string, unknown>): Promise<number> {
  const id = await openSession(ctx, jobId);
  const finished = await request(ctx, 'PATCH', `/v1/sessions/${id}/finish`, { exit_code: 1, ...ending });
  assert.equal(finished.status, 200, `PATCH /finish returned ${finished.status}`);
  return id;
}

/* -------------------------------------------------------------------------- */

test('AT1 — the closed list: 27 codes, the runner’s 23 plus four, the schema’s enum', async () => {
  const { BLOCK_CODES } = await blockCodes();
  const runnerPath = path.join(REPO_ROOT, 'packages/runner/src/dispatch/block-codes.ts');
  assert.ok(existsSync(runnerPath), 'artifact does not exist yet: packages/runner/src/dispatch/block-codes.ts');
  const { RUNNER_BLOCK_CODES } = (await import(
    new URL('../../runner/src/dispatch/block-codes.ts', import.meta.url).href
  )) as { RUNNER_BLOCK_CODES: readonly string[] };

  assert.equal(ALL_CODES.length, 27);
  assert.deepEqual([...BLOCK_CODES].sort(), [...ALL_CODES].sort());
  assert.deepEqual([...BLOCK_CODES].sort(), [...RUNNER_BLOCK_CODES, ...CORE_ONLY].sort());

  const schema = JSON.parse(readFileSync(SCHEMA_FILE, 'utf8')) as {
    properties: { data: { properties: { code?: { enum: Array<string | null> } } } };
  };
  const declared = schema.properties.data.properties.code?.enum ?? [];
  assert.deepEqual(declared.filter((value) => value !== null).sort(), [...BLOCK_CODES].sort());
});

test('AT2 — the route accepts every code with its data, and every read carries it', async (t) => {
  const ctx = await startControlPlane(t);

  for (const code of ALL_CODES) {
    const id = await newJob(ctx, `blocked as ${code}`);
    const data = { node_id: NODE, marker: code, nested: { list: [1, null] } };

    const answered = await block(ctx, id, { reason: `stopped as ${code}`, code, data });
    assert.equal(answered.block_code, code);
    assert.deepEqual(answered.block_data, data);

    const read = await readJob(ctx, id);
    assert.equal(read.block_code, code);
    assert.deepEqual(read.block_data, data);

    const listed = await request<{ jobs: JobRead[] }>(ctx, 'GET', '/v1/jobs');
    const row = listed.body.jobs.find((job) => job.id === id);
    assert.equal(row?.block_code, code);
    assert.deepEqual(row?.block_data, data);

    const [event] = await blocksOf(ctx, id);
    assert.equal(event.data.code, code);
    assert.deepEqual(event.data.data, data);
  }
});

test('AT3 — no code reads unclassified; no data reads null; data without a code is kept', async (t) => {
  const ctx = await startControlPlane(t);

  for (const [body, expected] of [
    [{ reason: 'nothing said' }, null],
    [{ reason: 'a null code', code: null, data: null }, null],
    [{ reason: 'data and no code', data: { ticket: 12 } }, { ticket: 12 }],
  ] as Array<[Record<string, unknown>, Record<string, unknown> | null]>) {
    const id = await newJob(ctx, String(body.reason));
    const job = await block(ctx, id, body);
    assert.equal(job.block_code, 'unclassified');
    assert.deepEqual(job.block_data, expected);

    const [event] = await blocksOf(ctx, id);
    assert.equal(event.data.code, 'unclassified');
    assert.deepEqual(event.data.data, expected);
  }
});

test('AT4 — an unknown code or a non-object data is a 400 that writes nothing', async (t) => {
  const ctx = await startControlPlane(t);
  const id = await newJob(ctx, 'a job nobody manages to block');

  for (const extra of [
    { code: 'made_up' },
    { code: '' },
    { code: 'engine_refusal', data: 'a string' },
    { code: 'engine_refusal', data: ['an', 'array'] },
  ]) {
    const response = await request<{ error: string }>(ctx, 'POST', `/v1/jobs/${id}/blocks`, {
      reason: 'stopped',
      ...extra,
    });
    assert.equal(response.status, 400, `${JSON.stringify(extra)} answered ${response.status}`);
    assert.equal(response.body.error, 'validation_failed');
  }

  cleared(await readJob(ctx, id));
  assert.deepEqual(await blocksOf(ctx, id), []);
});

test('AT5 — a second block replaces all three, and unblocking twice leaves all null', async (t) => {
  const ctx = await startControlPlane(t);
  const id = await newJob(ctx, 'blocked twice, released twice');

  await block(ctx, id, { reason: 'first', code: 'engine_refusal', data: { session_id: 4 } });
  const second = await block(ctx, id, { reason: 'second' });
  assert.equal(second.block_reason, 'second');
  assert.equal(second.block_code, 'unclassified');
  assert.equal(second.block_data, null);
  assert.equal((await blocksOf(ctx, id)).length, 2);

  for (let round = 0; round < 2; round += 1) {
    const response = await request(ctx, 'POST', `/v1/jobs/${id}/unblocks`, {});
    assert.equal(response.status, 200);
    cleared(await readJob(ctx, id));
  }
});

test('AT6 — three blocked jobs on one board each read their own', async (t) => {
  const ctx = await startControlPlane(t);
  const cases = ['engine_refusal', 'child_stuck', 'subgraph_refused'];
  const ids: number[] = [];
  for (const code of cases) {
    const id = await newJob(ctx, code);
    await block(ctx, id, { reason: code, code, data: { of: code } });
    ids.push(id);
  }

  const listed = await request<{ jobs: JobRead[] }>(ctx, 'GET', '/v1/jobs');
  for (const [index, id] of ids.entries()) {
    const row = listed.body.jobs.find((job) => job.id === id);
    assert.equal(row?.block_code, cases[index]);
    assert.deepEqual(row?.block_data, { of: cases[index] });
  }
});

test('AT7 — cancelling a blocked job keeps its code and data', async (t) => {
  const ctx = await startControlPlane(t);
  const id = await newJob(ctx, 'blocked, then cancelled');
  await block(ctx, id, { reason: 'stopped', code: 'uncommitted_work', data: { session_id: 9 } });

  const cancelled = await request(ctx, 'POST', `/v1/jobs/${id}/cancellations`, {});
  assert.equal(cancelled.status, 200);

  const job = await readJob(ctx, id);
  assert.equal(job.block_code, 'uncommitted_work');
  assert.deepEqual(job.block_data, { session_id: 9 });
});

test('AT7 — a job blocked before 0041 reads blocked, with a null code and data', async (t) => {
  const { openDatabase, applyPragmas } = (await import(
    new URL('../src/db/connection.ts', import.meta.url).href
  )) as typeof ConnectionModule;
  const { listMigrations, migrate } = (await import(
    new URL('../src/db/migrate.ts', import.meta.url).href
  )) as typeof MigrateModule;

  const base = mkdtempSync(path.join(tmpdir(), 'cartografo-t1716-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const upTo0040 = path.join(base, 'up-to-0040');
  mkdirSync(upTo0040);
  const all = listMigrations(MIGRATIONS_DIR);
  assert.ok(all.some((one) => one.file === MIGRATION), `artifact does not exist yet: packages/core/migrations/${MIGRATION}`);
  for (const migration of all.filter((one) => one.number <= 40)) {
    writeFileSync(path.join(upTo0040, migration.file), readFileSync(migration.path, 'utf8'), 'utf8');
  }

  const db = openDatabase(path.join(base, 'cartografo.db'));
  t.after(() => db.close());
  applyPragmas(db);
  migrate(db, upTo0040);

  const moment = '2026-12-01T10:00:00.000Z';
  const inserted = db
    .prepare(
      `INSERT INTO job (project_id, title, entry_node_id, current_node_id, blocked, block_reason,
                        created_at, updated_at)
       VALUES (1, 'blocked before the upgrade', 'redigir', 'redigir', 1, 'the old sentence', ?, ?)`,
    )
    .run(moment, moment);

  migrate(db, MIGRATIONS_DIR);

  assert.deepEqual(
    db
      .prepare('SELECT blocked, block_reason, block_code, block_data FROM job WHERE id = ?')
      .get(inserted.lastInsertRowid),
    { blocked: 1, block_reason: 'the old sentence', block_code: null, block_data: null },
  );

  const { getJob } = (await import(new URL('../src/repositories/job.ts', import.meta.url).href)) as {
    getJob: (handle: unknown, id: number) => JobRead | null;
  };
  const job = getJob(db, Number(inserted.lastInsertRowid));
  assert.equal(job?.blocked, true);
  assert.equal(job?.block_reason, 'the old sentence');
  assert.equal(job?.block_code, null);
  assert.equal(job?.block_data, null);
});

test('AT8 — a pending question blocks with its code, four keys and the English sentence', async (t) => {
  const ctx = await startControlPlane(t);
  const jobId = await newJob(ctx, 'a job that asks');
  const sessionId = await openSession(ctx, jobId);

  const asked = await request<{ id: number }>(ctx, 'POST', '/v1/input-requests', {
    job_id: jobId,
    session_id: sessionId,
    kind: 'question',
    question: 'which way?',
    auto_approvable: false,
  });
  assert.equal(asked.status, 201);

  const expected = {
    node_id: NODE,
    input_request_id: asked.body.id,
    session_id: sessionId,
    kind: 'question',
  };
  const stopped = await readJob(ctx, jobId);
  assert.equal(stopped.block_reason, `awaiting the answer to input request ${asked.body.id}`);
  assert.equal(stopped.block_code, 'input_request_pending');
  assert.deepEqual(stopped.block_data, expected);
  const [event] = await blocksOf(ctx, jobId);
  assert.equal(event.data.code, 'input_request_pending');
  assert.deepEqual(event.data.data, expected);

  const answered = await request(ctx, 'PATCH', `/v1/input-requests/${asked.body.id}/answer`, {
    answer: 'left',
    answered_by: 'rafael',
  });
  assert.equal(answered.status, 200, JSON.stringify(answered.body));
  cleared(await readJob(ctx, jobId));
});

for (const [name, endings, failureKind] of [
  ['failed sessions', [{ status: 'failed' }, { status: 'failed' }, { status: 'failed' }], null],
  [
    'timed-out sessions',
    [{ status: 'timed_out' }, { status: 'timed_out' }, { status: 'timed_out' }],
    null,
  ],
  [
    'a run closed by an invalid report',
    [
      { status: 'failed' },
      { status: 'failed' },
      { status: 'failed', failure_kind: 'invalid_report', error: 'unexpected token' },
    ],
    'invalid_report',
  ],
] as Array<[string, Array<Record<string, unknown>>, string | null]>) {
  test(`AT9 — the failure streak blocks with its code and five keys: ${name}`, async (t) => {
    const ctx = await startControlPlane(t);
    const versionId = await registerGraph(ctx);
    const jobId = await newJob(ctx, name, { graph_version_id: versionId });

    const sessions: number[] = [];
    for (const ending of endings) sessions.push(await endSession(ctx, jobId, ending));

    const last = endings[endings.length - 1];
    const expected = {
      node_id: NODE,
      session_id: sessions[sessions.length - 1],
      session_status: last.status,
      failure_kind: failureKind,
      consecutive_failures: 3,
    };
    const stopped = await readJob(ctx, jobId);
    assert.equal(stopped.block_code, 'failure_streak');
    assert.deepEqual(stopped.block_data, expected);

    const { failureStreakReason } = (await import(
      new URL('../src/domain/failure-streak.ts', import.meta.url).href
    )) as typeof StreakModule;
    const run = ctx.db
      .prepare(
        'SELECT id, status, timeout_reason, opened_at, finished_at FROM session WHERE job_id = ? ORDER BY id',
      )
      .all(jobId) as Parameters<typeof StreakModule.failureStreakReason>[1];
    assert.equal(
      stopped.block_reason,
      failureStreakReason(
        NODE,
        run,
        failureKind === null
          ? undefined
          : { sessionId: sessions[sessions.length - 1], error: 'unexpected token' },
      ),
    );

    const [event] = await blocksOf(ctx, jobId);
    assert.equal(event.data.code, 'failure_streak');
    assert.deepEqual(event.data.data, expected);
    assert.equal(event.data.consecutive_failures, 3);
  });
}

test('AT10 — the abandoned-attempt cap blocks with its code and three keys', async (t) => {
  const ctx = await startControlPlane(t);
  const versionId = await registerGraph(ctx, 1);
  const jobId = await newJob(ctx, 'an attempt nobody closes', { graph_version_id: versionId });
  assert.equal((await request(ctx, 'POST', '/v1/runners', { id: 'runner-a' })).status, 201);
  const sessionId = await openSession(ctx, jobId);

  await request(ctx, 'POST', '/v1/leases', {
    runner_id: 'runner-a',
    job_id: jobId,
    project_id: 1,
    runner_cap: 5,
    project_cap: 5,
    ttl_seconds: 60,
  });

  const expected = { node_id: NODE, session_id: sessionId, consecutive_failures: 1 };
  const stopped = await readJob(ctx, jobId);
  assert.equal(stopped.block_code, 'abandoned_attempts');
  assert.deepEqual(stopped.block_data, expected);
  const [event] = await blocksOf(ctx, jobId);
  assert.equal(event.data.code, 'abandoned_attempts');
  assert.deepEqual(event.data.data, expected);
});

test('AT11 — `cartografo block` leaves the job unclassified, with no data', { timeout: 180_000 }, async (t) => {
  const area = temporaryArea(t, 'cartografo-t1716-cli-');
  const plane = await startCliPlane(t, { databasePath: path.join(area, 'cartografo.db') });

  // `cli-support` authorizes the global fetch for the plane it started.
  const created = await fetch(`${plane.url}/v1/jobs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'held by hand', entry_node_id: NODE }),
  });
  const { id } = (await created.json()) as { id: number };

  const blocked = await runCli(['block', String(id), '--reason', 'waiting on legal', '--url', plane.url], {
    token: plane.token,
  });
  assert.equal(blocked.code, 0, `stderr:\n${blocked.stderr}`);

  const job = (await (await fetch(`${plane.url}/v1/jobs/${id}?project_id=1`)).json()) as JobRead;
  assert.equal(job.block_code, 'unclassified');
  assert.equal(job.block_data, null);
});

/** Every `.ts` file of `src/`, with its comment lines blanked. */
function sources(): Array<{ file: string; code: string }> {
  const root = path.join(PACKAGE_ROOT, 'src');
  return (readdirSync(root, { recursive: true }) as string[])
    .filter((file) => file.endsWith('.ts'))
    .map((file) => ({
      file: file.split(path.sep).join('/'),
      code: readFileSync(path.join(root, file), 'utf8')
        .split('\n')
        .map((line) => (/^\s*(\*|\/\*|\/\/)/.test(line) ? '' : line))
        .join('\n'),
    }));
}

test('AT12 — blockJob has two callers, and job.blocked has one writer', () => {
  const callers = sources()
    .filter(({ code }) => /(?<!function )\bblockJob\(/.test(code))
    .map(({ file }) => file)
    .sort();
  assert.deepEqual(callers, ['repositories/input-request.ts', 'routes/jobs.ts']);

  // The files that name the event at all: its validation rule, its one writer
  // and the CLI's reader. A new writer anywhere else shows up here.
  const naming = sources()
    .filter(({ code }) => code.includes("'job.blocked'") || code.includes('"job.blocked"'))
    .map(({ file }) => file)
    .sort();
  assert.deepEqual(naming, ['cli/reads.ts', 'db/event-validation.ts', 'repositories/job.ts']);
  const reader = sources().find(({ file }) => file === 'cli/reads.ts')?.code ?? '';
  assert.ok(!/recordEvent\(/.test(reader), 'cli/reads.ts only reads');
});
