/**
 * The runner-probe and re-check routes (t401, AT1–AT14).
 *
 * `GET /v1/runners` has always answered pairing and lease health, and nothing
 * about whether the paired machine can actually run a session. What these three
 * routes add is the missing half: a runner reports its own `CliProbe`, what its
 * MCP discovery found (or the honest "this engine does not implement it") and a
 * handful of workspace facts, the control plane keeps the LATEST one, and an
 * operator can ask a specific machine to refresh that report without restarting
 * its process.
 *
 * Three claims carry the ticket, and each has a plausible opposite:
 *
 * - **`mcp: {supported: false}` is a fact, not an empty list.** `t400` made
 *   `discoverMcpServers?()` optional on the MEMBER and wrote down why: an
 *   adapter that does not implement discovery is NOT an engine with zero MCP
 *   servers. A wire shape that collapsed the two would erase that discipline one
 *   layer up, so it is pinned here (AT2).
 * - **A report REPLACES the one before it.** One row per runner, latest wins —
 *   the same posture `engine_model` already has, and for the same reason: a
 *   probe merged with an older probe is a machine nobody can describe.
 * - **The three routes sit on two sides of the credential gate.** The two the
 *   runner needs — reporting a probe, asking whether a re-check is pending — are
 *   two explicit lines in `auth.ts`. `POST /v1/runners/:id/rechecks` is the
 *   operator's by OMISSION, the reasoning `GET /v1/engines` already wrote down:
 *   a runner that could order another machine to re-probe would be doing the
 *   operator's job with a machine credential.
 *
 * Inside the runner routes the credential also holds for ONE identity, exactly
 * as it does on `POST /v1/leases`: another runner's `:id` is a `403`, never a
 * silent write into somebody else's row.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { request, requireArtifacts, startControlPlane, type TestContext } from './support.ts';

/** The artifacts this suite exercises; the initial red names the missing one. */
const T401_ARTIFACTS = Object.freeze({
  migration: 'migrations/0028_runner_probe.sql',
  repository: 'src/repositories/runner-probes.ts',
  routes: 'src/routes/runners.ts',
  auth: 'src/auth.ts',
});

/** The `cli` half of a report, as the wire carries it. */
interface ProbeCli {
  available: boolean;
  version: string | null;
  authenticated: boolean;
}

/** The `mcp` half: an engine that cannot answer, or one that did. */
type ProbeMcp =
  | { supported: false }
  | {
      supported: true;
      servers: Array<{ name: string }>;
      origin: 'cli' | 'file';
      resolved_at: string;
    };

/** What the machine's own directories look like from inside the runner. */
interface ProbeWorkspace {
  working_dir: string;
  working_dir_resolved: string;
  is_git_repo: boolean;
  worktrees_root: string;
  worktrees_root_resolved: string;
  worktrees_root_exists: boolean;
  worktrees_root_writable: boolean;
}

/** The tool-surface half (t1974): an unknown, or the adapter's static claim. */
type ProbeToolSurface =
  | { supported: false }
  | {
      supported: true;
      closed: boolean;
      mechanism: string;
      closed_by: string[];
      outside: Array<{ name: string }>;
      not_closed: string[];
      reason: string | null;
    };

interface StoredProbe {
  runner_id: string;
  cli: ProbeCli;
  mcp: ProbeMcp;
  tool_surface: ProbeToolSurface;
  workspace: ProbeWorkspace;
  reported_at: string;
}

interface StoredRecheck {
  id: number;
  runner_id: string;
  requested_at: string;
  served_at: string | null;
}

interface RunnerRow {
  id: string;
  probe: StoredProbe | null;
}

interface ErrorBody {
  error?: string;
  message?: string;
}

/** A request built header by header — this suite needs credentials of its own. */
async function call<T>(
  ctx: TestContext,
  method: string,
  routePath: string,
  token: string,
  body?: unknown,
): Promise<{ status: number; body: T }> {
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  if (body !== undefined) headers['content-type'] = 'application/json';

  const response = await fetch(`${ctx.url}${routePath}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: (text === '' ? {} : JSON.parse(text)) as T };
}

/** Pairs a runner with the operator credential and returns its own token. */
async function pairedRunnerToken(ctx: TestContext, id: string): Promise<string> {
  const paired = await request<{ token: string | null }>(ctx, 'POST', '/v1/runners', { id });
  assert.equal(paired.status, 201);
  assert.equal(typeof paired.body.token, 'string', 'pairing is where a runner credential comes from');
  return paired.body.token ?? '';
}

/** A well-formed report, with whatever this case wants to vary. */
function report(overrides: {
  cli?: Partial<ProbeCli>;
  mcp?: ProbeMcp;
  workspace?: Partial<ProbeWorkspace>;
  /** `undefined` leaves the key out, as an older runner does; see `t1974`. */
  tool_surface?: unknown;
  omitToolSurface?: boolean;
} = {}): Record<string, unknown> {
  const body: Record<string, unknown> = {
    cli: { available: true, version: '2.1.263', authenticated: true, ...overrides.cli },
    mcp: overrides.mcp ?? {
      supported: true,
      servers: [{ name: 'cartografo' }, { name: 'flowpilot' }],
      origin: 'cli',
      resolved_at: '2026-09-06T12:00:00.000Z',
    },
    workspace: {
      working_dir: '/home/op/cartografo',
      working_dir_resolved: '/home/op/cartografo',
      is_git_repo: true,
      worktrees_root: '/home/op/worktrees',
      worktrees_root_resolved: '/home/op/worktrees',
      worktrees_root_exists: false,
      worktrees_root_writable: true,
      ...overrides.workspace,
    },
  };
  if (overrides.omitToolSurface !== true) {
    body.tool_surface = 'tool_surface' in overrides ? overrides.tool_surface : { supported: false };
  }
  return body;
}

/** Every runner the operator can see, with whatever probe it reported. */
async function fleet(ctx: TestContext): Promise<RunnerRow[]> {
  const response = await request<{ runners: RunnerRow[] }>(ctx, 'GET', '/v1/runners');
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body.runners;
}

test('t401 AT1 — a runner reports its own probe and gets the stored shape back', async (t) => {
  requireArtifacts(...Object.values(T401_ARTIFACTS));
  const ctx = await startControlPlane(t);
  const token = await pairedRunnerToken(ctx, 'runner-at1');

  const stored = await call<{ probe: StoredProbe }>(
    ctx,
    'POST',
    '/v1/runners/runner-at1/probes',
    token,
    report(),
  );

  assert.equal(stored.status, 200, JSON.stringify(stored.body));
  assert.deepEqual(stored.body.probe.cli, {
    available: true,
    version: '2.1.263',
    authenticated: true,
  });
  assert.deepEqual(stored.body.probe.mcp, {
    supported: true,
    servers: [{ name: 'cartografo' }, { name: 'flowpilot' }],
    origin: 'cli',
    resolved_at: '2026-09-06T12:00:00.000Z',
  });
  assert.equal(stored.body.probe.workspace.working_dir, '/home/op/cartografo');
  assert.equal(stored.body.probe.workspace.is_git_repo, true);
  assert.equal(stored.body.probe.workspace.worktrees_root_exists, false);
  assert.equal(stored.body.probe.workspace.worktrees_root_writable, true);
  assert.equal(
    typeof stored.body.probe.reported_at,
    'string',
    'a probe with no date cannot be judged stale — the same reason `ModelCatalog.resolvedAt` exists',
  );
});

test('t401 AT2 — `mcp: {supported: false}` survives the round trip as itself', async (t) => {
  requireArtifacts(...Object.values(T401_ARTIFACTS));
  const ctx = await startControlPlane(t);
  const token = await pairedRunnerToken(ctx, 'runner-at2');

  const stored = await call<{ probe: StoredProbe }>(
    ctx,
    'POST',
    '/v1/runners/runner-at2/probes',
    token,
    report({ mcp: { supported: false } }),
  );
  assert.equal(stored.status, 200, JSON.stringify(stored.body));

  // Exactly this object, and no `servers` key beside it: an adapter that does
  // not implement discovery is NOT an engine with zero MCP servers, and an
  // empty list in this slot would tell an operator a lie about their machine
  // (`engine/types.ts`, `discoverMcpServers?()`).
  assert.deepEqual(stored.body.probe.mcp, { supported: false });

  const [runner] = await fleet(ctx);
  assert.deepEqual(runner?.probe?.mcp, { supported: false }, 'and the read side agrees with the write');
});

test('t401 AT3 — a second report replaces the first; the fleet never shows both', async (t) => {
  requireArtifacts(...Object.values(T401_ARTIFACTS));
  const ctx = await startControlPlane(t);
  const token = await pairedRunnerToken(ctx, 'runner-at3');

  await call(ctx, 'POST', '/v1/runners/runner-at3/probes', token, report({ cli: { version: '2.1.263' } }));
  await call(ctx, 'POST', '/v1/runners/runner-at3/probes', token, report({ cli: { version: '2.2.0' } }));

  const runners = await fleet(ctx);
  assert.equal(runners.length, 1, 'a second report is not a second runner');
  assert.equal(
    runners[0]?.probe?.cli.version,
    '2.2.0',
    'latest wins: one row per runner, replaced whole, exactly as `engine_model` already is',
  );
});

test('t401 AT4 — a runner credential cannot report for another runner', async (t) => {
  requireArtifacts(...Object.values(T401_ARTIFACTS));
  const ctx = await startControlPlane(t);
  const mine = await pairedRunnerToken(ctx, 'runner-at4-mine');
  await pairedRunnerToken(ctx, 'runner-at4-other');

  const refused = await call<ErrorBody>(
    ctx,
    'POST',
    '/v1/runners/runner-at4-other/probes',
    mine,
    report(),
  );
  assert.equal(refused.status, 403, JSON.stringify(refused.body));
  assert.equal(refused.body.error, 'out_of_scope_credential');

  const other = (await fleet(ctx)).find((runner) => runner.id === 'runner-at4-other');
  assert.equal(other?.probe, null, 'a refused report writes nothing into the runner it named');
});

test('t401 AT5 — a probe for a runner that never paired is a 404', async (t) => {
  requireArtifacts(...Object.values(T401_ARTIFACTS));
  const ctx = await startControlPlane(t);

  // The operator credential, so the refusal can only be about the id: a runner
  // credential would be out of scope for a name that is not its own first.
  const missing = await request<ErrorBody>(
    ctx,
    'POST',
    '/v1/runners/runner-that-never-was/probes',
    report(),
  );
  assert.equal(missing.status, 404, JSON.stringify(missing.body));
  assert.equal(missing.body.error, 'unknown_runner');
});

test('t401 AT6 — a malformed report is refused by field, and writes nothing', async (t) => {
  requireArtifacts(...Object.values(T401_ARTIFACTS));
  const ctx = await startControlPlane(t);
  const token = await pairedRunnerToken(ctx, 'runner-at6');

  const good = report({ cli: { version: '2.1.263' } });
  await call(ctx, 'POST', '/v1/runners/runner-at6/probes', token, good);

  const malformed: Array<[string, Record<string, unknown>]> = [
    ['cli.available', { ...report(), cli: { version: '9', authenticated: true } }],
    ['mcp.supported', { ...report(), mcp: { supported: 'yes' } }],
    ['workspace.working_dir', { ...report(), workspace: { ...(report().workspace as object), working_dir: undefined } }],
  ];

  for (const [field, body] of malformed) {
    const refused = await call<ErrorBody>(
      ctx,
      'POST',
      '/v1/runners/runner-at6/probes',
      token,
      body,
    );
    assert.equal(refused.status, 400, `${field} should have been refused: ${JSON.stringify(refused.body)}`);
    assert.ok(
      (refused.body.message ?? '').includes(field),
      `a refusal names the offending field ("${field}"); got ${JSON.stringify(refused.body)}`,
    );
  }

  const runners = await fleet(ctx);
  assert.equal(
    runners[0]?.probe?.cli.version,
    '2.1.263',
    'all-or-nothing: a refused report leaves the previous probe exactly as it was',
  );
});

test('t401 AT7 — GET /v1/runners carries `probe: null` until one is reported', async (t) => {
  requireArtifacts(...Object.values(T401_ARTIFACTS));
  const ctx = await startControlPlane(t);
  await pairedRunnerToken(ctx, 'runner-at7-quiet');
  const loud = await pairedRunnerToken(ctx, 'runner-at7-loud');

  const before = await fleet(ctx);
  assert.equal(before.length, 2);
  for (const runner of before) {
    assert.equal(runner.probe, null, `${runner.id} reported nothing, so it publishes nothing`);
  }

  await call(ctx, 'POST', '/v1/runners/runner-at7-loud/probes', loud, report());

  const after = await fleet(ctx);
  assert.equal(after.find((runner) => runner.id === 'runner-at7-quiet')?.probe, null);
  assert.equal(
    after.find((runner) => runner.id === 'runner-at7-loud')?.probe?.cli.available,
    true,
    'and the one that DID report publishes what it said',
  );
});

test('t401 AT8 — asking for a re-check twice while it is pending is idempotent', async (t) => {
  requireArtifacts(...Object.values(T401_ARTIFACTS));
  const ctx = await startControlPlane(t);
  await pairedRunnerToken(ctx, 'runner-at8');

  const first = await request<{ recheck: StoredRecheck }>(
    ctx,
    'POST',
    '/v1/runners/runner-at8/rechecks',
  );
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.equal(first.body.recheck.runner_id, 'runner-at8');
  assert.equal(first.body.recheck.served_at, null, 'a fresh request is pending by definition');

  const again = await request<{ recheck: StoredRecheck }>(
    ctx,
    'POST',
    '/v1/runners/runner-at8/rechecks',
  );
  assert.equal(again.status, 200, 'the second call matched what was already pending, it did not create');
  assert.equal(
    again.body.recheck.id,
    first.body.recheck.id,
    'the SAME row comes back: asking twice must not queue two re-checks',
  );
});

test('t401 AT9 — ordering a re-check is the operator\'s, never a runner\'s', async (t) => {
  requireArtifacts(...Object.values(T401_ARTIFACTS));
  const ctx = await startControlPlane(t);
  const token = await pairedRunnerToken(ctx, 'runner-at9');

  // Its OWN id, so nothing about identity can be what refuses it: the route is
  // simply not in the runner allowlist, the way `GET /v1/engines` is not.
  const refused = await call<ErrorBody>(ctx, 'POST', '/v1/runners/runner-at9/rechecks', token);
  assert.equal(refused.status, 403, JSON.stringify(refused.body));
  assert.equal(refused.body.error, 'out_of_scope_credential');
});

test('t401 AT10 — a re-check for a runner that never paired is a 404', async (t) => {
  requireArtifacts(...Object.values(T401_ARTIFACTS));
  const ctx = await startControlPlane(t);

  const missing = await request<ErrorBody>(ctx, 'POST', '/v1/runners/nobody/rechecks');
  assert.equal(missing.status, 404, JSON.stringify(missing.body));
  assert.equal(missing.body.error, 'unknown_runner');
});

test('t401 AT11 — a runner reads its own pending re-check, and `null` when there is none', async (t) => {
  requireArtifacts(...Object.values(T401_ARTIFACTS));
  const ctx = await startControlPlane(t);
  const token = await pairedRunnerToken(ctx, 'runner-at11');

  const quiet = await call<{ recheck: StoredRecheck | null }>(
    ctx,
    'GET',
    '/v1/runners/runner-at11/rechecks',
    token,
  );
  assert.equal(quiet.status, 200, JSON.stringify(quiet.body));
  assert.equal(quiet.body.recheck, null, 'nothing pending is `null`, never an empty object');

  const ordered = await request<{ recheck: StoredRecheck }>(
    ctx,
    'POST',
    '/v1/runners/runner-at11/rechecks',
  );
  assert.equal(ordered.status, 201);

  const pending = await call<{ recheck: StoredRecheck | null }>(
    ctx,
    'GET',
    '/v1/runners/runner-at11/rechecks',
    token,
  );
  assert.deepEqual(pending.body.recheck, {
    id: ordered.body.recheck.id,
    runner_id: 'runner-at11',
    requested_at: ordered.body.recheck.requested_at,
    served_at: null,
  });
});

test('t401 AT12 — a runner cannot read another runner\'s re-check', async (t) => {
  requireArtifacts(...Object.values(T401_ARTIFACTS));
  const ctx = await startControlPlane(t);
  const mine = await pairedRunnerToken(ctx, 'runner-at12-mine');
  await pairedRunnerToken(ctx, 'runner-at12-other');
  await request(ctx, 'POST', '/v1/runners/runner-at12-other/rechecks');

  const refused = await call<ErrorBody>(
    ctx,
    'GET',
    '/v1/runners/runner-at12-other/rechecks',
    mine,
  );
  assert.equal(refused.status, 403, JSON.stringify(refused.body));
  assert.equal(refused.body.error, 'out_of_scope_credential');
});

test('t401 AT13 — reporting a probe IS what serves the pending re-check', async (t) => {
  requireArtifacts(...Object.values(T401_ARTIFACTS));
  const ctx = await startControlPlane(t);
  const token = await pairedRunnerToken(ctx, 'runner-at13');

  await request(ctx, 'POST', '/v1/runners/runner-at13/rechecks');
  const pending = await call<{ recheck: StoredRecheck | null }>(
    ctx,
    'GET',
    '/v1/runners/runner-at13/rechecks',
    token,
  );
  assert.notEqual(pending.body.recheck, null, 'the precondition: something IS pending');

  await call(ctx, 'POST', '/v1/runners/runner-at13/probes', token, report());

  const served = await call<{ recheck: StoredRecheck | null }>(
    ctx,
    'GET',
    '/v1/runners/runner-at13/rechecks',
    token,
  );
  assert.equal(
    served.body.recheck,
    null,
    'a fresh probe is the answer to the request; there is no third endpoint to acknowledge it',
  );

  // ...and a NEW request after that one is pending again, so serving is per
  // request and never a switch that stays off.
  const again = await request<{ recheck: StoredRecheck }>(
    ctx,
    'POST',
    '/v1/runners/runner-at13/rechecks',
  );
  assert.equal(again.status, 201, 'the served row is not what the next call deduplicates against');
});

test('t401 AT14 — a runner credential still cannot read the fleet', async (t) => {
  requireArtifacts(...Object.values(T401_ARTIFACTS));
  const ctx = await startControlPlane(t);
  const token = await pairedRunnerToken(ctx, 'runner-at14');

  const refused = await call<ErrorBody>(ctx, 'GET', '/v1/runners', token);
  assert.equal(
    refused.status,
    403,
    'embedding the probe in this route must not have widened who may call it',
  );
  assert.equal(refused.body.error, 'out_of_scope_credential');
});

/* -------------------------------------------------------------------------- */
/* t1974 — the probe carries the adapter's tool-surface audit                  */
/* -------------------------------------------------------------------------- */

/** The artifacts t1974 adds; the initial red names the missing one. */
const T1974_ARTIFACTS = Object.freeze({
  migration: 'migrations/0042_runner_tool_surface.sql',
  repository: 'src/repositories/runner-probes.ts',
  routes: 'src/routes/runners.ts',
});

/** A supported audit that says closed. */
const AUDIT_CLOSED: ProbeToolSurface = {
  supported: true,
  closed: true,
  mechanism: 'every session starts with an explicit MCP config and strict mode',
  closed_by: ['--strict-mcp-config'],
  outside: [],
  not_closed: ['skills', 'plugins'],
  reason: null,
};

/** A supported audit that says not closed, with servers named and a reason. */
const AUDIT_OPEN: ProbeToolSurface = {
  supported: true,
  closed: false,
  mechanism: 'a user-level server list is merged in',
  closed_by: [],
  outside: [{ name: 'github' }, { name: 'slack' }],
  not_closed: ['skills'],
  reason: 'two servers sit outside the list',
};

/** Posts a report for `id` and returns the raw answer. */
function postProbe(ctx: TestContext, id: string, token: string, body: unknown) {
  return call<{ probe: StoredProbe } & ErrorBody>(ctx, 'POST', `/v1/runners/${id}/probes`, token, body);
}

/** The recheck a runner sees pending, or `null`. */
async function pendingRecheck(ctx: TestContext, id: string, token: string): Promise<StoredRecheck | null> {
  const answer = await call<{ recheck: StoredRecheck | null }>(
    ctx,
    'GET',
    `/v1/runners/${id}/rechecks`,
    token,
  );
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  return answer.body.recheck;
}

test('t1974 AT7 — a full supported tool_surface is accepted and answered back as sent', async (t) => {
  requireArtifacts(...Object.values(T1974_ARTIFACTS));
  const ctx = await startControlPlane(t);
  const token = await pairedRunnerToken(ctx, 'runner-t1974-at7');

  const stored = await postProbe(ctx, 'runner-t1974-at7', token, report({ tool_surface: AUDIT_OPEN }));
  assert.equal(stored.status, 200, JSON.stringify(stored.body));
  assert.deepEqual(stored.body.probe.tool_surface, AUDIT_OPEN);

  const closed = await postProbe(ctx, 'runner-t1974-at7', token, report({ tool_surface: AUDIT_CLOSED }));
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
  assert.deepEqual(closed.body.probe.tool_surface, AUDIT_CLOSED, 'reason: null survives as null');
});

test('t1974 AT8 — a malformed tool_surface is refused by field and writes nothing', async (t) => {
  requireArtifacts(...Object.values(T1974_ARTIFACTS));
  const ctx = await startControlPlane(t);
  const id = 'runner-t1974-at8';
  const token = await pairedRunnerToken(ctx, id);

  const good = await postProbe(ctx, id, token, report({ tool_surface: AUDIT_CLOSED }));
  assert.equal(good.status, 200, JSON.stringify(good.body));
  await request(ctx, 'POST', `/v1/runners/${id}/rechecks`);
  assert.notEqual(await pendingRecheck(ctx, id, token), null, 'the precondition: a recheck is pending');

  const supported = (patch: Record<string, unknown>): Record<string, unknown> => ({ ...AUDIT_CLOSED, ...patch });
  const malformed: Array<[string, unknown]> = [
    ['tool_surface', null],
    ['tool_surface', 'closed'],
    ['tool_surface', []],
    ['tool_surface.supported', {}],
    ['tool_surface.supported', { supported: 'yes' }],
    ['tool_surface.closed', supported({ closed: 'true' })],
    ['tool_surface.mechanism', supported({ mechanism: '' })],
    ['tool_surface.closed_by', supported({ closed_by: 'x' })],
    ['tool_surface.closed_by', supported({ closed_by: [''] })],
    ['tool_surface.outside', supported({ outside: [{}] })],
    ['tool_surface.outside', supported({ outside: ['a'] })],
    ['tool_surface.not_closed', supported({ not_closed: [1] })],
    ['tool_surface.reason', supported({ reason: 7 })],
  ];

  for (const [field, value] of malformed) {
    const refused = await postProbe(ctx, id, token, report({ tool_surface: value }));
    assert.equal(refused.status, 400, `${field} / ${JSON.stringify(value)}: ${JSON.stringify(refused.body)}`);
    assert.equal(refused.body.error, 'invalid_body');
    assert.ok(
      (refused.body.message ?? '').includes(field),
      `the refusal names "${field}"; got ${JSON.stringify(refused.body)}`,
    );
  }

  const [runner] = await fleet(ctx);
  assert.deepEqual(runner?.probe?.tool_surface, AUDIT_CLOSED, 'the earlier good probe is unchanged');
  assert.equal(runner?.probe?.reported_at, good.body.probe.reported_at);
  const stillPending = await pendingRecheck(ctx, id, token);
  assert.notEqual(stillPending, null, 'a refused report does not serve the recheck');
  assert.equal(stillPending?.served_at, null);
});

test('t1974 AT9 — a report replaces the audit, never merges with it', async (t) => {
  requireArtifacts(...Object.values(T1974_ARTIFACTS));
  const ctx = await startControlPlane(t);
  const id = 'runner-t1974-at9';
  const token = await pairedRunnerToken(ctx, id);

  await postProbe(ctx, id, token, report({ tool_surface: AUDIT_CLOSED }));
  const unsupported = await postProbe(ctx, id, token, report({ tool_surface: { supported: false } }));
  assert.deepEqual(unsupported.body.probe.tool_surface, { supported: false });
  const keys = Object.keys(unsupported.body.probe.tool_surface);
  for (const leaked of ['closed', 'mechanism', 'closed_by', 'outside', 'not_closed', 'reason']) {
    assert.ok(!keys.includes(leaked), `"${leaked}" must not be readable after an unsupported report`);
  }
  assert.deepEqual((await fleet(ctx))[0]?.probe?.tool_surface, { supported: false });

  const back = await postProbe(ctx, id, token, report({ tool_surface: AUDIT_OPEN }));
  assert.deepEqual(back.body.probe.tool_surface, AUDIT_OPEN);
  assert.deepEqual((await fleet(ctx))[0]?.probe?.tool_surface, AUDIT_OPEN);
});

test('t1974 AT10 — a report with no tool_surface key is stored as unsupported', async (t) => {
  requireArtifacts(...Object.values(T1974_ARTIFACTS));
  const ctx = await startControlPlane(t);
  const id = 'runner-t1974-at10';
  const token = await pairedRunnerToken(ctx, id);

  const first = await postProbe(ctx, id, token, report({ omitToolSurface: true }));
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.deepEqual(first.body.probe.tool_surface, { supported: false });

  await postProbe(ctx, id, token, report({ tool_surface: AUDIT_CLOSED }));
  const replaced = await postProbe(ctx, id, token, report({ omitToolSurface: true }));
  assert.equal(replaced.status, 200, JSON.stringify(replaced.body));
  assert.deepEqual(replaced.body.probe.tool_surface, { supported: false }, 'a report is whole');
  assert.deepEqual((await fleet(ctx))[0]?.probe?.tool_surface, { supported: false });
});

test('t1974 AT11 — GET /v1/runners returns the latest tool_surface beside mcp', async (t) => {
  requireArtifacts(...Object.values(T1974_ARTIFACTS));
  const ctx = await startControlPlane(t);
  const id = 'runner-t1974-at11';
  const token = await pairedRunnerToken(ctx, id);

  await postProbe(ctx, id, token, report({ tool_surface: AUDIT_CLOSED }));
  await postProbe(ctx, id, token, report({ tool_surface: AUDIT_OPEN }));

  const [runner] = await fleet(ctx);
  assert.deepEqual(runner?.probe?.tool_surface, AUDIT_OPEN);
  assert.equal(runner?.probe?.mcp.supported, true, 'the mcp half is still beside it');
});

test('t1974 AT12 — a probe with a valid tool_surface serves a pending recheck; a refused one does not', async (t) => {
  requireArtifacts(...Object.values(T1974_ARTIFACTS));
  const ctx = await startControlPlane(t);
  const id = 'runner-t1974-at12';
  const token = await pairedRunnerToken(ctx, id);

  await request(ctx, 'POST', `/v1/runners/${id}/rechecks`);
  const refused = await postProbe(ctx, id, token, report({ tool_surface: { supported: 'maybe' } }));
  assert.equal(refused.status, 400);
  assert.notEqual(await pendingRecheck(ctx, id, token), null, 'a refused probe leaves it pending');

  const served = await postProbe(ctx, id, token, report({ tool_surface: AUDIT_CLOSED }));
  assert.equal(served.status, 200, JSON.stringify(served.body));
  assert.equal(await pendingRecheck(ctx, id, token), null, 'the valid probe served it, in the same call');
});

test('t1974 AT13 — an older runner reads back unsupported; no probe is still null; the migration adds columns', async (t) => {
  requireArtifacts(...Object.values(T1974_ARTIFACTS));
  const ctx = await startControlPlane(t);
  const token = await pairedRunnerToken(ctx, 'runner-t1974-at13-old');
  await pairedRunnerToken(ctx, 'runner-t1974-at13-new');

  await postProbe(ctx, 'runner-t1974-at13-old', token, report({ omitToolSurface: true }));

  const runners = await fleet(ctx);
  const old = runners.find((runner) => runner.id === 'runner-t1974-at13-old');
  const fresh = runners.find((runner) => runner.id === 'runner-t1974-at13-new');
  assert.deepEqual(old?.probe?.tool_surface, { supported: false });
  assert.equal(fresh?.probe, null, 'a runner that never reported still answers probe: null');

  const migration = readFileSync(path.join(import.meta.dirname, '..', T1974_ARTIFACTS.migration), 'utf8');
  assert.match(migration, /ALTER TABLE runner_probe ADD COLUMN tool_surface_supported INTEGER NOT NULL DEFAULT 0/);
  assert.match(migration, /ALTER TABLE runner_probe ADD COLUMN tool_surface TEXT/);
  const statements = migration.split('\n').filter((line) => !line.startsWith('--')).join('\n');
  assert.doesNotMatch(statements, /DROP|RENAME|DELETE/i, 'additive only');
});

test('t1974 AT14 — each runner reads its own audit, with no cross-contamination', async (t) => {
  requireArtifacts(...Object.values(T1974_ARTIFACTS));
  const ctx = await startControlPlane(t);
  const audits: Array<[string, ProbeToolSurface]> = [
    ['runner-t1974-at14-a', AUDIT_CLOSED],
    ['runner-t1974-at14-b', AUDIT_OPEN],
    ['runner-t1974-at14-c', { supported: false }],
  ];
  for (const [id, audit] of audits) {
    const token = await pairedRunnerToken(ctx, id);
    const stored = await postProbe(ctx, id, token, report({ tool_surface: audit }));
    assert.equal(stored.status, 200, JSON.stringify(stored.body));
  }

  const runners = await fleet(ctx);
  for (const [id, audit] of audits) {
    assert.deepEqual(runners.find((runner) => runner.id === id)?.probe?.tool_surface, audit, id);
  }
});

test('t1974 AT15 — extra keys on an unsupported tool_surface are ignored and not stored', async (t) => {
  requireArtifacts(...Object.values(T1974_ARTIFACTS));
  const ctx = await startControlPlane(t);
  const id = 'runner-t1974-at15';
  const token = await pairedRunnerToken(ctx, id);

  const stored = await postProbe(
    ctx,
    id,
    token,
    report({ tool_surface: { supported: false, closed: true, mechanism: 'x' } }),
  );
  assert.equal(stored.status, 200, JSON.stringify(stored.body));
  assert.deepEqual(stored.body.probe.tool_surface, { supported: false });
  assert.deepEqual((await fleet(ctx))[0]?.probe?.tool_surface, { supported: false });
});
