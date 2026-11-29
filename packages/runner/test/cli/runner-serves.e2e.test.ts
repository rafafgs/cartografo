/**
 * What a running runner publishes in `GET /v1/runners` (t1534, tests 9-11).
 *
 * A real control plane (the binary, as a child process) and the fake engine
 * reached through the `engineFactory` seam. There are no jobs: what is under
 * test is the declaration, not a session. Every read happens while the runner
 * is up, because a runner deregisters on its way out and leaves the listing.
 *
 * English only.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { bootCore } from '@cartografo/test-support';

import { runRunner, type RunnerOptions } from '../../src/cli/run.ts';
import type { EngineRoute } from '../../src/dispatch/dispatch.ts';
import { decodeClaudeCodeSessionText } from '../../src/dispatch/session-text.ts';
import { ClaudeCodeAdapter } from '../../src/engine/claude-code-adapter.ts';
import { buildCommand, type EngineCommand } from '../../src/engine/command.ts';

const FAKE_ENGINE = fileURLToPath(new URL('../fixtures/fake-engine.mjs', import.meta.url));

/** Deadline of every wait in this file. Wide slack, on purpose. */
const DEADLINE_MS = 45_000;

interface Plane {
  baseUrl: string;
  token: string;
}

/** One JSON call with the operator credential, asserting the status. */
async function api<T>(plane: Plane, method: string, route: string, body?: unknown, expected = 200): Promise<T> {
  const headers: Record<string, string> = { authorization: `Bearer ${plane.token}` };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${plane.baseUrl}${route}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  assert.equal(response.status, expected, `${method} ${route} answered ${response.status}: ${text}`);
  return (text === '' ? undefined : JSON.parse(text)) as T;
}

function fakeEngine(): EngineRoute {
  return {
    adapter: new ClaudeCodeAdapter({
      commandBuilder: (spec) => ({ command: process.execPath, args: [FAKE_ENGINE, ...buildCommand(spec).args] }),
      probeCommandBuilder: (): EngineCommand => ({ command: process.execPath, args: [FAKE_ENGINE, '--version'] }),
      mcpListCommandBuilder: (): EngineCommand => ({ command: process.execPath, args: [FAKE_ENGINE, 'mcp', 'list'] }),
    }),
    decodeSessionText: decodeClaudeCodeSessionText,
  };
}

/**
 * Starts a runner, waits until it announces it is ready, reads its row, and
 * stops it.
 */
async function servesWhileUp(
  plane: Plane,
  runnerId: string,
  selection: Pick<RunnerOptions, 'projectId' | 'projects'>,
): Promise<unknown> {
  const aborter = new AbortController();
  let ready = false;
  let failure: unknown = null;
  const finished = runRunner({
    url: plane.baseUrl,
    token: plane.token,
    ...selection,
    runnerId,
    runnerCap: 1,
    projectCap: 4,
    intervalMs: 200,
    leaseTtlSeconds: 15,
    engineFactory: fakeEngine,
    signal: aborter.signal,
    onReady: () => {
      ready = true;
    },
    onReadyProjects: () => {
      ready = true;
    },
  }).catch((error: unknown) => {
    failure = error;
  });

  try {
    const deadline = Date.now() + DEADLINE_MS;
    while (!ready) {
      assert.equal(failure, null, String(failure));
      assert.ok(Date.now() < deadline, 'the runner never announced it was ready');
      await delay(50);
    }
    const { runners } = await api<{ runners: Array<{ id: string; serves?: unknown }> }>(plane, 'GET', '/v1/runners');
    const row = runners.find((runner) => runner.id === runnerId);
    assert.ok(row !== undefined, `"${runnerId}" is not listed`);
    return row.serves;
  } finally {
    aborter.abort();
    await finished;
  }
}

test('t1534 — what a running runner declares it serves', async (parent) => {
  const { url, token } = await bootCore(parent);
  const plane: Plane = { baseUrl: url, token };

  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'cartografo-t1534-')));
  parent.after(() => {
    rmSync(base, { recursive: true, force: true });
  });

  // Project 1 exists from the migrations; 2, 3 and 4 are declared here. Only
  // 1-3 get settings: 4 is the project a runner cannot serve.
  for (const id of [2, 3, 4]) {
    const created = await api<{ id: number }>(plane, 'POST', '/v1/projects', { name: `t1534-${String(id)}` }, 201);
    assert.equal(created.id, id);
  }
  for (const id of [1, 2, 3]) {
    await api(plane, 'PATCH', '/v1/settings', {
      project_id: id,
      workspace_root: path.join(base, `repo-${String(id)}`),
      worktrees_root: path.join(base, `worktrees-${String(id)}`),
      engine: 'claude-code',
    });
  }

  await parent.test('AT9 — --all-projects lists every project and the one it skips', async () => {
    assert.deepEqual(await servesWhileUp(plane, 'runner-t1534-all', { projectId: 1, projects: { kind: 'all' } }), {
      all: true,
      project_ids: [1, 2, 3, 4],
      skipped_project_ids: [4],
    });
  });

  await parent.test('AT10 — --projects 2,3 lists its selection', async () => {
    assert.deepEqual(
      await servesWhileUp(plane, 'runner-t1534-list', { projectId: 1, projects: { kind: 'list', ids: [2, 3] } }),
      { all: false, project_ids: [2, 3], skipped_project_ids: [] },
    );
  });

  await parent.test('AT11 — --project 2 lists that one project', async () => {
    assert.deepEqual(await servesWhileUp(plane, 'runner-t1534-single', { projectId: 2 }), {
      all: false,
      project_ids: [2],
      skipped_project_ids: [],
    });
  });
});
