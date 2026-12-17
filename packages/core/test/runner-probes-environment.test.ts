/**
 * The probe carries the runner's session-environment audit (t2197, AT12).
 *
 * Mirrors `tool_surface` (t1974): the control plane validates
 * `session_environment`, stores it whole, replaces it on every report and
 * returns it from `GET /v1/runners`. An omitted key is an older runner and is
 * stored as `{supported: false}` — unknown, never closed. A malformed one is a
 * `400 invalid_body` naming the dotted field, and writes nothing.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { request, requireArtifacts, startControlPlane, type TestContext } from './support.ts';

const T2197_ARTIFACTS = Object.freeze({
  migration: 'migrations/0043_runner_session_environment.sql',
  repository: 'src/repositories/runner-probes.ts',
  routes: 'src/routes/runners.ts',
});

type SessionEnvironment =
  | { supported: false }
  | {
      supported: true;
      closed: boolean;
      mechanism: string;
      passed: string[];
      declared: string[];
      not_closed: string[];
      reason: string | null;
    };

interface StoredProbe {
  session_environment: SessionEnvironment;
  reported_at: string;
}

const AUDIT: SessionEnvironment = {
  supported: true,
  closed: true,
  mechanism: 'every session starts from an empty environment and receives a closed list of names',
  passed: ['HOME', 'PATH'],
  declared: ['GIT_AUTHOR_NAME'],
  not_closed: ['files under HOME', 'shell profile files', 'engine sign-in keys'],
  reason: null,
};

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

async function pairedRunnerToken(ctx: TestContext, id: string): Promise<string> {
  const paired = await request<{ token: string | null }>(ctx, 'POST', '/v1/runners', { id });
  assert.equal(paired.status, 201);
  return paired.body.token ?? '';
}

/** A well-formed report; `undefined` in `session_environment` leaves the key out. */
function report(sessionEnvironment?: unknown): Record<string, unknown> {
  const body: Record<string, unknown> = {
    cli: { available: true, version: '2.1.350', authenticated: true },
    mcp: { supported: false },
    tool_surface: { supported: false },
    workspace: {
      working_dir: '/home/op/cartografo',
      working_dir_resolved: '/home/op/cartografo',
      is_git_repo: true,
      worktrees_root: '/home/op/worktrees',
      worktrees_root_resolved: '/home/op/worktrees',
      worktrees_root_exists: false,
      worktrees_root_writable: true,
    },
  };
  if (sessionEnvironment !== undefined) body.session_environment = sessionEnvironment;
  return body;
}

function postProbe(ctx: TestContext, id: string, token: string, body: unknown) {
  return call<{ probe: StoredProbe; error?: string; message?: string }>(
    ctx,
    'POST',
    `/v1/runners/${id}/probes`,
    token,
    body,
  );
}

async function fleetProbe(ctx: TestContext, id: string): Promise<StoredProbe | null> {
  const response = await request<{ runners: Array<{ id: string; probe: StoredProbe | null }> }>(
    ctx,
    'GET',
    '/v1/runners',
  );
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body.runners.find((runner) => runner.id === id)?.probe ?? null;
}

test('t2197 AT12 — a supported report round-trips through the probe route and the fleet', async (t) => {
  requireArtifacts(...Object.values(T2197_ARTIFACTS));
  const ctx = await startControlPlane(t);
  const id = 'runner-t2197-at12a';
  const token = await pairedRunnerToken(ctx, id);

  const stored = await postProbe(ctx, id, token, report(AUDIT));
  assert.equal(stored.status, 200, JSON.stringify(stored.body));
  assert.deepEqual(stored.body.probe.session_environment, AUDIT);
  assert.deepEqual((await fleetProbe(ctx, id))?.session_environment, AUDIT);

  const open = { ...AUDIT, closed: false, reason: 'an older adapter inherits the runner environment' };
  const reopened = await postProbe(ctx, id, token, report(open));
  assert.equal(reopened.status, 200, JSON.stringify(reopened.body));
  assert.deepEqual((await fleetProbe(ctx, id))?.session_environment, open, 'the latest report wins');
});

test('t2197 AT12 — an omitted key reads {supported: false} and replaces a stored audit', async (t) => {
  requireArtifacts(...Object.values(T2197_ARTIFACTS));
  const ctx = await startControlPlane(t);
  const id = 'runner-t2197-at12b';
  const token = await pairedRunnerToken(ctx, id);

  const first = await postProbe(ctx, id, token, report());
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.deepEqual(first.body.probe.session_environment, { supported: false });

  await postProbe(ctx, id, token, report(AUDIT));
  const replaced = await postProbe(ctx, id, token, report());
  assert.equal(replaced.status, 200, JSON.stringify(replaced.body));
  assert.deepEqual(replaced.body.probe.session_environment, { supported: false });
  assert.deepEqual((await fleetProbe(ctx, id))?.session_environment, { supported: false });

  const explicit = await postProbe(ctx, id, token, report({ supported: false, closed: true }));
  assert.equal(explicit.status, 200, JSON.stringify(explicit.body));
  assert.deepEqual(explicit.body.probe.session_environment, { supported: false }, 'extra keys are not stored');
});

test('t2197 AT12 — a malformed session_environment is 400 naming the dotted field, and writes nothing', async (t) => {
  requireArtifacts(...Object.values(T2197_ARTIFACTS));
  const ctx = await startControlPlane(t);
  const id = 'runner-t2197-at12c';
  const token = await pairedRunnerToken(ctx, id);

  const good = await postProbe(ctx, id, token, report(AUDIT));
  assert.equal(good.status, 200, JSON.stringify(good.body));

  const supported = (patch: Record<string, unknown>): Record<string, unknown> => ({ ...AUDIT, ...patch });
  const malformed: Array<[string, unknown]> = [
    ['session_environment', null],
    ['session_environment', 'closed'],
    ['session_environment.supported', {}],
    ['session_environment.closed', supported({ closed: 'true' })],
    ['session_environment.closed', supported({ closed: undefined })],
    ['session_environment.mechanism', supported({ mechanism: ' ' })],
    ['session_environment.passed', supported({ passed: 'PATH' })],
    ['session_environment.passed', supported({ passed: [''] })],
    ['session_environment.declared', supported({ declared: [1] })],
    ['session_environment.declared', supported({ declared: null })],
    ['session_environment.not_closed', supported({ not_closed: {} })],
    ['session_environment.reason', supported({ reason: 7 })],
  ];
  for (const [field, value] of malformed) {
    const refused = await postProbe(ctx, id, token, report(value));
    assert.equal(refused.status, 400, `${field} / ${JSON.stringify(value)}: ${JSON.stringify(refused.body)}`);
    assert.equal(refused.body.error, 'invalid_body');
    assert.ok((refused.body.message ?? '').includes(field), `names "${field}": ${JSON.stringify(refused.body)}`);
  }

  const probe = await fleetProbe(ctx, id);
  assert.deepEqual(probe?.session_environment, AUDIT, 'the earlier good probe is unchanged');
  assert.equal(probe?.reported_at, good.body.probe.reported_at);
});

test('t2197 AT12 — the migration only adds the column pair', () => {
  requireArtifacts(T2197_ARTIFACTS.migration);
  const migration = readFileSync(path.join(import.meta.dirname, '..', T2197_ARTIFACTS.migration), 'utf8');
  assert.match(
    migration,
    /ALTER TABLE runner_probe ADD COLUMN session_environment_supported INTEGER NOT NULL DEFAULT 0/,
  );
  assert.match(migration, /ALTER TABLE runner_probe ADD COLUMN session_environment TEXT/);
  const statements = migration.split('\n').filter((line) => !line.startsWith('--')).join('\n');
  assert.doesNotMatch(statements, /DROP|RENAME|DELETE/i, 'additive only');
});
