/**
 * Acceptance tests of what happens to a timed-out session's worktree (t1541,
 * AT10–AT12).
 *
 * The incident left four `ticket-20-*` trees behind a job that kept timing out.
 * A timed-out session's tree is now removed when it is clean and kept when it is
 * dirty; the branch stays either way. Against a REAL git repository and the real
 * `GitWorktreeManager`, because what is asserted is what ends up on disk.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { bootCore, resolvePins } from '@cartografo/test-support';

import { createClaudeCodeDispatch, DispatchError } from '../../src/dispatch/dispatch.ts';
import { decodeClaudeCodeSessionText } from '../../src/dispatch/session-text.ts';
import { GitWorktreeManager } from '../../src/dispatch/session-worktree.ts';
import type { EngineAdapter, SessionStatus } from '../../src/engine/types.ts';

const FIXTURES = path.resolve(import.meta.dirname, '..', 'fixtures');

interface TestHook {
  after: (fn: () => void | Promise<void>) => void;
}

interface Call {
  (method: string, route: string, body?: unknown, expected?: number): Promise<unknown>;
}

/** Runs git in a directory and gives back its stdout, trimmed. */
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' }).trim();
}

function fixtureJson(name: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path.join(FIXTURES, name), 'utf8')) as Record<string, unknown>;
}

/** An engine that ends every session in `status`, after `touch` ran in its tree. */
function stubAdapter(status: SessionStatus, touch?: (workingDir: string) => void): EngineAdapter {
  return {
    engineName: 'claude-code',
    startSession: (spec, listener) => {
      touch?.(spec.workingDir);
      queueMicrotask(() => {
        listener.onFinished(status, 1);
      });
      return Promise.resolve('stub-session');
    },
    getStatus: () => Promise.resolve(status),
    cancel: () => Promise.resolve(),
    capabilities: () => ({}),
    verifyCli: () => Promise.resolve({ available: true, version: 'stub', authenticated: true }),
  };
}

/**
 * A control plane with one job on a real graph, a disposable repository and a
 * dispatch over the real worktree manager.
 */
async function bench(t: TestHook, adapter: EngineAdapter) {
  const base = mkdtempSync(path.join(tmpdir(), 'cartografo-t1541-'));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const repoRoot = path.join(base, 'repo');
  const worktreesRoot = path.join(base, 'worktrees');
  mkdirSync(repoRoot);
  git(repoRoot, 'init', '--quiet', '--initial-branch', 'main');
  git(repoRoot, 'config', 'user.email', 'fixture@cartografo.local');
  git(repoRoot, 'config', 'user.name', 'Fixture t1541');
  writeFileSync(path.join(repoRoot, 'README.md'), '# Fixture repo of t1541\n');
  git(repoRoot, 'add', '.');
  git(repoRoot, 'commit', '--quiet', '-m', 'initial');

  const { url, token } = await bootCore(t);
  const call: Call = async (method, route, body, expected = 200) => {
    const headers: Record<string, string> = { authorization: `Bearer ${token}` };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const response = await fetch(`${url}${route}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    assert.equal(response.status, expected, `${method} ${route}: ${text}`);
    return text === '' ? undefined : JSON.parse(text);
  };

  const graph = fixtureJson('graph-traversal.json');
  const manifest = fixtureJson('skill-do-crossing.json');
  await call('POST', '/v1/skills', manifest, 201);
  await resolvePins(url, token ?? '', graph);
  const registered = (await call('POST', '/v1/graphs', graph, 201)) as {
    graph_version: { id: string };
  };
  const job = (await call(
    'POST',
    '/v1/jobs',
    {
      title: 'a ticket whose sessions run out of time',
      entry_node_id: 'implementar',
      graph_version_id: registered.graph_version.id,
    },
    201,
  )) as { id: number };

  const dispatch = createClaudeCodeDispatch({
    urlBase: url,
    token,
    engines: { 'claude-code': { adapter, decodeSessionText: decodeClaudeCodeSessionText } },
    worktrees: new GitWorktreeManager({ repoRoot, worktreesRoot }),
    timeoutSeconds: 60,
  });

  return { repoRoot, worktreesRoot, jobId: job.id, dispatch };
}

/** The job's tree directories still on disk. */
function treesOf(worktreesRoot: string, jobId: number): string[] {
  if (!existsSync(worktreesRoot)) return [];
  return readdirSync(worktreesRoot).filter((name) => name.startsWith(`ticket-${String(jobId)}-`));
}

/** The job's trees git still has registered, by directory name. */
function registeredOf(repoRoot: string, jobId: number): string[] {
  return git(repoRoot, 'worktree', 'list', '--porcelain')
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => path.basename(line.slice('worktree '.length)))
    .filter((name) => name.startsWith(`ticket-${String(jobId)}-`));
}

/** Dispatches once and expects the `DispatchError` of that terminal status. */
async function rejectsWith(
  dispatch: (jobId: number) => Promise<unknown>,
  jobId: number,
  status: SessionStatus,
): Promise<void> {
  await assert.rejects(
    async () => dispatch(jobId),
    (error: unknown) => {
      assert.ok(error instanceof DispatchError, `expected DispatchError, got: ${String(error)}`);
      assert.equal(error.status, status);
      return true;
    },
  );
}

test('t1541 AT10 — clean timed-out trees are removed, and the branch stays', async (t) => {
  const { repoRoot, worktreesRoot, jobId, dispatch } = await bench(t, stubAdapter('timed_out'));

  for (let attempt = 0; attempt < 3; attempt += 1) {
    await rejectsWith(dispatch, jobId, 'timed_out');
  }

  assert.deepEqual(treesOf(worktreesRoot, jobId), []);
  assert.deepEqual(registeredOf(repoRoot, jobId), []);
  git(repoRoot, 'show-ref', '--verify', '--quiet', `refs/heads/ticket-${String(jobId)}`);
});

test('t1541 AT11 — a timed-out session with an untracked file keeps its tree', async (t) => {
  const { worktreesRoot, jobId, dispatch } = await bench(
    t,
    stubAdapter('timed_out', (workingDir) => {
      writeFileSync(path.join(workingDir, 'half-done.txt'), 'not committed\n');
    }),
  );

  await rejectsWith(dispatch, jobId, 'timed_out');

  const trees = treesOf(worktreesRoot, jobId);
  assert.equal(trees.length, 1);
  assert.ok(existsSync(path.join(worktreesRoot, trees[0], 'half-done.txt')));
});

test('t1541 AT12 — regression pin: a failed session with a clean tree keeps it', async (t) => {
  const { worktreesRoot, jobId, dispatch } = await bench(t, stubAdapter('failed'));

  await rejectsWith(dispatch, jobId, 'failed');

  assert.equal(treesOf(worktreesRoot, jobId).length, 1);
});
