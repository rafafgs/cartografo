/**
 * The skill manifest's optional `permissions.env` at registration (t2197, AT14).
 *
 * `permissions.env` names variables of the runner's own environment that an
 * agent session of this skill may read, on top of the engine's closed list. It
 * is a permission, so it sits inside the pin (`permissions` is hashed) and the
 * registry re-checks it: a list of variable names, never a value, and never the
 * control plane's own credential.
 *
 * The content hash is recomputed HERE, as `skill-routes.test.ts` does, so the
 * test does not ask the implementation what the right answer is.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';

import { request, startControlPlane, type TestContext } from './support.ts';

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (typeof value === 'object' && value !== null) {
    const source = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) sorted[key] = canonical(source[key]);
    return sorted;
  }
  return value;
}

function contentHash(manifest: Record<string, unknown>): string {
  const subset = {
    instructions: manifest.instructions,
    input: manifest.input,
    output: manifest.output,
    checks: manifest.checks,
    permissions: manifest.permissions,
  };
  return `sha256:${createHash('sha256').update(JSON.stringify(canonical(subset)), 'utf8').digest('hex')}`;
}

const BASE_PERMISSIONS = {
  filesystem: { read: ['**'], write: ['**'] },
  network: { allowed: false },
};

function manifest(version: string, permissions: Record<string, unknown>): Record<string, unknown> {
  const body: Record<string, unknown> = {
    id: 'write-module',
    version,
    hash: '',
    role: 'work',
    description: 'Writes a module against a sample source.',
    input: { type: 'object' },
    output: { type: 'object' },
    preconditions: [],
    checks: [],
    permissions,
    instructions: '# Write the module\n\nUse the sample, never the live source.',
    origin: { type: 'native' },
  };
  body.hash = contentHash(body);
  return body;
}

async function post(ctx: TestContext, body: Record<string, unknown>) {
  return await request<{ hash?: string; permissions?: Record<string, unknown>; error?: string; details?: string[] }>(
    ctx,
    'POST',
    '/v1/skills',
    body,
  );
}

test('t2197 AT14 — a valid permissions.env registers, comes back whole and moves the pin', async (t) => {
  const ctx = await startControlPlane(t);

  const without = manifest('1.0.0', BASE_PERMISSIONS);
  const withEnv = manifest('1.1.0', { ...BASE_PERMISSIONS, env: ['GIT_AUTHOR_NAME', 'SAMPLE_DSN', '_PRIVATE'] });
  assert.notEqual(withEnv.hash, without.hash, 'the declaration is inside the pin');

  for (const body of [without, withEnv]) {
    const created = await post(ctx, body);
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.hash, body.hash);
  }
  const read = await request<{ permissions: Record<string, unknown> }>(
    ctx,
    'GET',
    '/v1/skills/write-module?version=1.1.0',
  );
  assert.equal(read.status, 200, JSON.stringify(read.body));
  assert.deepEqual(read.body.permissions.env, ['GIT_AUTHOR_NAME', 'SAMPLE_DSN', '_PRIVATE']);
});

test('t2197 AT14 — a non-list, an entry with = and CARTOGRAFO_TOKEN are refused, naming permissions.env', async (t) => {
  const ctx = await startControlPlane(t);
  const cases: unknown[] = ['GIT_AUTHOR_NAME', ['GIT_AUTHOR_NAME=someone'], ['CARTOGRAFO_TOKEN'], ['1BAD'], [''], [7]];
  for (const [index, env] of cases.entries()) {
    const refused = await post(ctx, manifest(`2.0.${index}`, { ...BASE_PERMISSIONS, env }));
    // The registry's one status for a manifest it refuses (skill-routes.test.ts).
    assert.equal(refused.status, 422, `${JSON.stringify(env)}: ${JSON.stringify(refused.body)}`);
    assert.equal(refused.body.error, 'manifest_rejected');
    const reason = [refused.body.error, ...(refused.body.details ?? [])].join('\n');
    assert.ok(reason.includes('permissions.env'), `${JSON.stringify(env)}: names the field — ${reason}`);
    assert.ok(!reason.includes('someone'), 'the text after = is never repeated');
  }
});

test('t2197 AT14 — a manifest without the field keeps its hash', () => {
  // The subset is the same object with or without this ticket: no `env` key,
  // nothing serialized for it.
  const before = manifest('1.0.0', BASE_PERMISSIONS);
  assert.equal(
    before.hash,
    'sha256:' +
      createHash('sha256')
        .update(
          JSON.stringify(
            canonical({
              instructions: before.instructions,
              input: before.input,
              output: before.output,
              checks: before.checks,
              permissions: BASE_PERMISSIONS,
            }),
          ),
          'utf8',
        )
        .digest('hex'),
  );
});
