/**
 * A skill's `permissions.env` reaches the session spec (t2197, AT13).
 *
 * Which of the runner's variables a session may read is a permission, so it
 * travels where `filesystem` and `network` already travel: from the registered
 * manifest, through `resolveSkillPermissions`, into `SessionSpec.permissions`,
 * where the three agent builders add it to that session's closed list. A
 * manifest without the field produces exactly the permissions object it
 * produced before this ticket.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  renderSkillInstructions,
  resolveSkillPermissions,
  type ReadSkill,
  type RegisteredSkill,
} from '../../src/dispatch/render-skill-instructions.ts';
import type { ResolvedNode } from '../../src/dispatch/resolve-node.ts';
import { buildSessionSpec } from '../../src/dispatch/session-spec.ts';
import type { ControlPlaneCall } from '../../src/dispatch/control-plane-client.ts';
import type { Job } from '../../src/dispatch/options.ts';

const SKILL_HASH = `sha256:${'b'.repeat(64)}`;

function registered(permissions: Record<string, unknown>): RegisteredSkill {
  return {
    id: 'write-module',
    version: '1.0.0',
    hash: SKILL_HASH,
    role: 'work',
    description: 'Writes a module.',
    input: { type: 'object' },
    output: { type: 'object' },
    preconditions: [],
    checks: [],
    permissions,
    instructions: '# Write the module',
  } as RegisteredSkill;
}

function resolvedNode(): ResolvedNode {
  return {
    versionId: 'sha256:cafe',
    node: {
      id: 'write',
      role: 'developer',
      node_type: 'work',
      description: 'Writes the module.',
      skill_ref: { id: 'write-module', version: '1.0.0', hash: SKILL_HASH },
    },
    edges: [],
  } as unknown as ResolvedNode;
}

const BASE_PERMISSIONS = {
  filesystem: { read: ['**'], write: ['**'] },
  network: { allowed: false },
};

/** A control-plane call that answers the two reads the spec builder makes. */
const call = (async (route: string) =>
  route.includes('/events') ? { events: [] } : { input_requests: [] }) as unknown as ControlPlaneCall;

const JOB = { id: 2197, title: 'the work', body: 'what to do', tier: null } as unknown as Job;

async function specFor(permissions: Record<string, unknown>) {
  const read: ReadSkill = async () => registered(permissions);
  const rendered = await renderSkillInstructions(resolvedNode(), read, {});
  assert.ok(rendered !== null);
  return await buildSessionSpec(call, JOB, resolvedNode(), {
    workingDir: '/tmp/work',
    instructions: rendered.instructions,
    timeoutSeconds: 60,
    silenceSeconds: 60,
    ...(rendered.permissions === undefined ? {} : { permissions: rendered.permissions }),
  });
}

test('t2197 AT13 — a skill with permissions.env reaches SessionSpec.permissions.env', async () => {
  const spec = await specFor({ ...BASE_PERMISSIONS, env: ['GIT_AUTHOR_NAME', 'SAMPLE_DSN'] });
  assert.deepEqual(spec.permissions, {
    filesystem: { write: ['**'] },
    network: { allowed: false },
    env: ['GIT_AUTHOR_NAME', 'SAMPLE_DSN'],
  });
});

test('t2197 AT13 — without permissions.env the permissions object is what it is today', async () => {
  const spec = await specFor(BASE_PERMISSIONS);
  assert.deepEqual(spec.permissions, { filesystem: { write: ['**'] }, network: { allowed: false } });
  assert.ok(!('env' in (spec.permissions ?? {})), 'no env key at all, not an empty list');

  assert.deepEqual(resolveSkillPermissions({ ...BASE_PERMISSIONS, env: [] }), {
    filesystem: { write: ['**'] },
    network: { allowed: false },
    env: [],
  });
});
