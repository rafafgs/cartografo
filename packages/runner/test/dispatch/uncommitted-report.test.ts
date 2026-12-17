/**
 * Acceptance tests of what an `uncommitted_work` block says about the tree it
 * retained (t2198, AT1-AT9): which files were dirty, how many there were and how
 * many commits the session made.
 *
 * Against REAL git repositories and the real `GitWorktreeManager`, because what
 * is asserted is what git answers: the porcelain codes, the NUL-separated paths
 * and which commits were not reachable when the tree was cut.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { bootCore, resolvePins } from '@cartografo/test-support';

import { createClaudeCodeDispatch } from '../../src/dispatch/dispatch.ts';
import { GitWorktreeManager } from '../../src/dispatch/session-worktree.ts';
import type { EngineAdapter } from '../../src/engine/types.ts';

const FIXTURES = path.resolve(import.meta.dirname, '..', 'fixtures');
const TRACKED_FILE = 'README.md';

interface TestHook {
  after: (fn: () => void | Promise<void>) => void;
}

/** Runs git in a directory and gives back its stdout, trimmed. */
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' }).trim();
}

/** Writes a file under `root`, creating its directories. */
function write(root: string, file: string, content = `${file}\n`): void {
  const target = path.join(root, file);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
}

/** Writes a file and commits it, alone. */
function commit(cwd: string, file: string): void {
  write(cwd, file);
  git(cwd, 'add', '--', file);
  git(cwd, 'commit', '--quiet', '-m', file);
}

/** A disposable repository with one commit, and the manager over it. */
function fixture(t: TestHook) {
  const base = mkdtempSync(path.join(tmpdir(), 'cartografo-t2198-'));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const repoRoot = path.join(base, 'repo');
  const worktreesRoot = path.join(base, 'worktrees');
  mkdirSync(repoRoot);
  git(repoRoot, 'init', '--quiet', '--initial-branch', 'main');
  git(repoRoot, 'config', 'user.email', 'fixture@cartografo.local');
  git(repoRoot, 'config', 'user.name', 'Fixture t2198');
  commit(repoRoot, TRACKED_FILE);
  const manager = new GitWorktreeManager({ repoRoot, worktreesRoot });
  return { repoRoot, worktreesRoot, manager };
}

/** Cuts a tree, lets `session` work in it and releases it asking for removal. */
async function run(manager: GitWorktreeManager, session: (tree: string) => void) {
  const worktree = await manager.acquire(2198);
  session(worktree.path);
  return manager.release(worktree, { keep: false });
}

test('t2198 AT1 — the posted block names the dirty files and counts the commits', async (t) => {
  const { manager } = fixture(t);
  const { url, token } = await bootCore(t);
  const call = async (method: string, route: string, body?: unknown, expected = 200) => {
    const headers: Record<string, string> = { authorization: `Bearer ${token}` };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const response = await fetch(`${url}${route}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    assert.equal(response.status, expected, `${method} ${route}: ${text}`);
    return JSON.parse(text) as unknown;
  };
  const fixtureJson = (name: string): Record<string, unknown> =>
    JSON.parse(readFileSync(path.join(FIXTURES, name), 'utf8')) as Record<string, unknown>;

  await call('POST', '/v1/skills', fixtureJson('skill-do-crossing.json'), 201);
  const graph = fixtureJson('graph-traversal.json');
  await resolvePins(url, token ?? '', graph);
  const registered = (await call('POST', '/v1/graphs', graph, 201)) as {
    graph_version: { id: string };
  };
  const job = (await call(
    'POST',
    '/v1/jobs',
    {
      title: 'a ticket whose session leaves a dirty tree',
      entry_node_id: 'implementar',
      graph_version_id: registered.graph_version.id,
    },
    201,
  )) as { id: number };

  let workingDir = '';
  const adapter: EngineAdapter = {
    engineName: 'claude-code',
    startSession: (spec, listener) => {
      workingDir = spec.workingDir;
      commit(workingDir, 'first.txt');
      commit(workingDir, 'second.txt');
      write(workingDir, TRACKED_FILE, 'changed, not staged\n');
      write(workingDir, '.tool-cache/a.bin');
      write(workingDir, '.tool-cache/deeper/b.bin');
      queueMicrotask(() => {
        for (const line of ['```resultado', '{"nota":"done"}', '```']) listener.onOutput(line);
        listener.onFinished('completed', 0);
      });
      return Promise.resolve('stub-session');
    },
    getStatus: () => Promise.resolve('completed'),
    cancel: () => Promise.resolve(),
    capabilities: () => ({}),
    verifyCli: () => Promise.resolve({ available: true, version: 'stub', authenticated: true }),
  };
  const sessionIds: number[] = [];
  const dispatch = createClaudeCodeDispatch({
    urlBase: url,
    token,
    engines: { 'claude-code': { adapter, decodeSessionText: (lines) => lines.join('\n') } },
    worktrees: manager,
    timeoutSeconds: 60,
    doFetch: async (input, init) => {
      const response = await fetch(input, init);
      if (init?.method === 'POST' && new URL(String(input)).pathname === '/v1/sessions') {
        sessionIds.push(((await response.clone().json()) as { id: number }).id);
      }
      return response;
    },
  });

  await dispatch(job.id);

  const blocked = (await call('GET', `/v1/jobs/${String(job.id)}`)) as {
    current_node_id: string;
    blocked: boolean;
    block_code: string;
    block_reason: string;
    block_data: Record<string, unknown>;
  };
  assert.equal(blocked.block_code, 'uncommitted_work');
  assert.equal(sessionIds.length, 1);
  assert.deepEqual(blocked.block_data, {
    node_id: 'implementar',
    session_id: sessionIds[0],
    worktree_path: workingDir,
    uncommitted: [
      { status: ' M', path: TRACKED_FILE },
      { status: '??', path: '.tool-cache/a.bin' },
      { status: '??', path: '.tool-cache/deeper/b.bin' },
    ],
    uncommitted_total: 3,
    session_commits: 2,
  });
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.current_node_id, 'implementar', 'the job advanced over a dirty tree');
  assert.equal(
    blocked.block_reason,
    'The session of node `implementar` ended as completed, but left uncommitted work in ' +
      `\`${workingDir}\` — the \`git status\` of the tree was not clean. The tree was RETAINED ` +
      'instead of removed, and the work did not advance: what that session produced exists only ' +
      'in that directory. Commit what is worth keeping, discard the rest and unblock.',
  );
});

test('t2198 AT2 — the list is cut to 20, tracked entries first', async (t) => {
  const { manager } = fixture(t);

  const outcome = await run(manager, (tree) => {
    for (let index = 0; index < 25; index += 1) {
      write(tree, `a-${String(index).padStart(2, '0')}.txt`);
    }
    write(tree, 'z-tracked.txt', 'x\n');
    git(tree, 'add', 'z-tracked.txt');
    git(tree, 'commit', '--quiet', '-m', 'z');
    write(tree, 'z-tracked.txt', 'changed\n');
  });

  assert.equal(outcome.report?.uncommitted.length, 20);
  assert.deepEqual(outcome.report?.uncommitted[0], { status: ' M', path: 'z-tracked.txt' });
  assert.deepEqual(outcome.report?.uncommitted[1], { status: '??', path: 'a-00.txt' });
  assert.deepEqual(outcome.report?.uncommitted[19], { status: '??', path: 'a-18.txt' });
  assert.equal(outcome.report?.uncommitted_total, 26);
});

test('t2198 AT3 — a staged rename is one entry carrying the new path, unquoted', async (t) => {
  const { manager } = fixture(t);

  const outcome = await run(manager, (tree) => {
    git(tree, 'mv', TRACKED_FILE, 'read me.md');
  });

  assert.deepEqual(outcome.report?.uncommitted, [{ status: 'R ', path: 'read me.md' }]);
  assert.equal(outcome.report?.uncommitted_total, 1);
});

test('t2198 AT4 — a status output over 1 MiB is read whole', async (t) => {
  const { manager } = fixture(t);

  const outcome = await run(manager, (tree) => {
    for (let index = 0; index < 6000; index += 1) {
      writeFileSync(path.join(tree, `${String(index).padStart(4, '0')}-${'x'.repeat(195)}`), '');
    }
  });

  assert.equal(outcome.kept, true);
  assert.equal(outcome.report?.uncommitted.length, 20);
  assert.equal(outcome.report?.uncommitted_total, 6000);
});

test('t2198 AT5 — the commits of an earlier attempt are not counted', async (t) => {
  const { manager } = fixture(t);

  const first = await run(manager, (tree) => {
    commit(tree, 'first-attempt.txt');
  });
  assert.deepEqual(first, { kept: false });

  const second = await run(manager, (tree) => {
    commit(tree, 'second-attempt.txt');
    write(tree, 'dirty.txt');
  });

  assert.equal(second.report?.session_commits, 1);
});

test('t2198 AT6 — merged commits that already existed are not counted', async (t) => {
  const { repoRoot, manager } = fixture(t);
  git(repoRoot, 'checkout', '--quiet', '-b', 'other');
  commit(repoRoot, 'other-1.txt');
  commit(repoRoot, 'other-2.txt');
  git(repoRoot, 'checkout', '--quiet', 'main');

  const outcome = await run(manager, (tree) => {
    git(tree, 'merge', '--quiet', '--no-ff', '-m', 'merge other', 'other');
    write(tree, 'dirty.txt');
  });

  assert.equal(outcome.report?.session_commits, 1);
});

test('t2198 AT7 — a session that committed nothing counts exactly zero', async (t) => {
  const { manager } = fixture(t);

  const outcome = await run(manager, (tree) => {
    write(tree, 'dirty.txt');
  });

  assert.equal(outcome.report?.session_commits, 0);
});

test('t2198 AT8 — an unresolvable HEAD reads null commits and still lists the files', async (t) => {
  const { manager } = fixture(t);

  const outcome = await run(manager, (tree) => {
    git(tree, 'checkout', '--quiet', '--orphan', 'unborn');
  });

  assert.equal(outcome.kept, true);
  assert.deepEqual(outcome.report, {
    uncommitted: [{ status: 'A ', path: TRACKED_FILE }],
    uncommitted_total: 1,
    session_commits: null,
  });
});

test('t2198 AT9 — status.showUntrackedFiles=no does not hide an untracked file', async (t) => {
  const { repoRoot, manager } = fixture(t);
  git(repoRoot, 'config', 'status.showUntrackedFiles', 'no');

  const outcome = await run(manager, (tree) => {
    write(tree, 'only-untracked.txt');
  });

  assert.equal(outcome.kept, true);
  assert.deepEqual(outcome.report?.uncommitted, [{ status: '??', path: 'only-untracked.txt' }]);
});

test('t2198 — a tree the manager holds no snapshot for reads null commits', async (t) => {
  const { repoRoot, worktreesRoot, manager } = fixture(t);
  const worktree = await manager.acquire(2198);
  write(worktree.path, 'dirty.txt');

  const other = new GitWorktreeManager({ repoRoot, worktreesRoot });
  const outcome = await other.release(worktree, { keep: false });

  assert.equal(outcome.report?.session_commits, null);
  assert.equal(outcome.report?.uncommitted_total, 1);
});
