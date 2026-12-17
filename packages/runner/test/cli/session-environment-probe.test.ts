/**
 * The runner reports the session-environment closure, and refuses to start on
 * an invalid declaration (t2197, AT10-AT11).
 *
 * `buildProbeReport` already asks the adapter for its tool-surface audit; this
 * ticket adds `auditEnvironment?()`, reported as `session_environment` in the
 * wire's spelling. Absence, a throw and a rejection are `{supported: false}`:
 * unknown, never closed.
 *
 * Stub adapters and real temporary directories for the workspace; no CLI is
 * spawned and no control plane is dialled.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { runRunnerCli } from '../../src/cli/index.ts';
import { buildProbeReport } from '../../src/cli/run.ts';
import type { EngineAdapter, EnvironmentAudit } from '../../src/engine/types.ts';

const AUDIT: EnvironmentAudit = {
  engine: 'stub-engine',
  closed: true,
  mechanism: 'every session starts from an empty environment and receives a closed list of names',
  passed: ['HOME', 'PATH'],
  declared: ['GIT_AUTHOR_NAME'],
  notClosed: ['files under HOME', 'shell profile files', 'engine sign-in keys'],
  reason: null,
};

function stubAdapter(overrides: Record<string, unknown> = {}): EngineAdapter {
  return {
    engineName: 'stub-engine',
    verifyCli: async () => ({ available: true, version: '1.0.0', authenticated: true }),
    ...overrides,
  } as unknown as EngineAdapter;
}

function withWorkspace<T>(run: (repo: string, worktrees: string) => Promise<T>): Promise<T> {
  const base = mkdtempSync(path.join(tmpdir(), 'cartografo-t2197-'));
  return run(base, path.join(base, 'worktrees')).finally(() => {
    rmSync(base, { recursive: true, force: true });
  });
}

/** Captures what the code writes on stderr while `run` is going. */
async function captureStderr<T>(run: () => Promise<T>): Promise<{ value: T; written: string }> {
  const original = process.stderr.write.bind(process.stderr);
  let written = '';
  process.stderr.write = ((chunk: string | Uint8Array): boolean => {
    written += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  }) as typeof process.stderr.write;
  try {
    return { value: await run(), written };
  } finally {
    process.stderr.write = original;
  }
}

test('t2197 AT10 — the probe carries the audit in wire spelling, copied', async () => {
  await withWorkspace(async (repo, worktrees) => {
    const passed = ['HOME', 'PATH'];
    const adapter = stubAdapter({ auditEnvironment: async () => ({ ...AUDIT, passed }) });
    const report = await buildProbeReport(adapter, 'stub-engine', repo, worktrees);
    assert.deepEqual(report.session_environment, {
      supported: true,
      closed: true,
      mechanism: AUDIT.mechanism,
      passed: ['HOME', 'PATH'],
      declared: ['GIT_AUTHOR_NAME'],
      not_closed: ['files under HOME', 'shell profile files', 'engine sign-in keys'],
      reason: null,
    });
    passed.push('LATER');
    assert.deepEqual((report.session_environment as { passed: string[] }).passed, ['HOME', 'PATH']);
  });
});

test('t2197 AT10 — no method is {supported: false}, silently', async () => {
  await withWorkspace(async (repo, worktrees) => {
    const { value, written } = await captureStderr(() =>
      buildProbeReport(stubAdapter(), 'stub-engine', repo, worktrees),
    );
    assert.deepEqual(value.session_environment, { supported: false });
    assert.ok(!written.includes('environment audit'), written);
  });
});

test('t2197 AT10 — a throwing or rejecting audit is {supported: false} with one stderr line naming the engine', async () => {
  await withWorkspace(async (repo, worktrees) => {
    const cases: Array<[string, () => Promise<EnvironmentAudit>]> = [
      [
        'environment audit exploded',
        () => {
          throw new Error('environment audit exploded');
        },
      ],
      ['environment audit rejected', () => Promise.reject(new Error('environment audit rejected'))],
    ];
    for (const [cause, auditEnvironment] of cases) {
      const { value, written } = await captureStderr(() =>
        buildProbeReport(stubAdapter({ auditEnvironment }), 'stub-engine', repo, worktrees),
      );
      assert.deepEqual(value.session_environment, { supported: false }, cause);
      assert.equal(value.cli.available, true, `${cause}: the rest of the probe is still built`);
      const lines = written.split('\n').filter((line) => line.includes('environment audit of'));
      assert.equal(lines.length, 1, `${cause}: exactly one line, got ${JSON.stringify(written)}`);
      assert.match(lines[0] ?? '', /^cartografo-runner: environment audit of "stub-engine" failed/);
      assert.ok(lines[0]?.includes(cause), `${cause}: the cause is named`);
    }
  });
});

test('t2197 AT11 — an invalid CARTOGRAFO_SESSION_ENV exits 2 before the runner starts, never echoing a value', async () => {
  const cases: Array<[string, number, string | null]> = [
    ['PATH,GIT_AUTHOR_NAME=s3cret-value', 2, 'GIT_AUTHOR_NAME'],
    ['HOME, ,CARTOGRAFO_TOKEN', 3, 'CARTOGRAFO_TOKEN'],
    ['9bad=s3cret-value', 1, null],
    ['HOME,has space', 2, null],
  ];
  for (const [declaration, position, named] of cases) {
    let started = 0;
    const { value: code, written } = await captureStderr(() =>
      runRunnerCli(
        ['--url', 'http://127.0.0.1:9', '--token', 'tok', '--working-dir', '/tmp/a', '--worktrees-root', '/tmp/b'],
        { CARTOGRAFO_SESSION_ENV: declaration },
        {
          run: async () => {
            started += 1;
          },
        },
      ),
    );
    assert.equal(code, 2, `${declaration}: exit 2`);
    assert.equal(started, 0, `${declaration}: the runner never started, so nothing reached the control plane`);
    const lines = written.split('\n').filter((line) => line !== '');
    assert.equal(lines.length, 1, `${declaration}: one stderr line, got ${JSON.stringify(written)}`);
    const line = lines[0] ?? '';
    assert.ok(line.includes('CARTOGRAFO_SESSION_ENV'), line);
    assert.match(line, new RegExp(`\\b${position}\\b`), `${declaration}: the position ${position}`);
    if (named !== null) assert.ok(line.includes(named), `${declaration}: names ${named}`);
    assert.ok(!line.includes('s3cret-value'), `${declaration}: nothing after = is printed`);
    assert.ok(!line.includes('has space') && !line.includes('9bad'), `${declaration}: an invalid name is not echoed`);
  }
});

test('t2197 AT11 — a valid declaration starts the runner as before', async () => {
  let started = 0;
  const code = await runRunnerCli(
    ['--url', 'http://127.0.0.1:9', '--token', 'tok', '--working-dir', '/tmp/a', '--worktrees-root', '/tmp/b'],
    { CARTOGRAFO_SESSION_ENV: ' GIT_AUTHOR_NAME, ,SSH_AUTH_SOCK ' },
    {
      run: async () => {
        started += 1;
      },
    },
  );
  assert.equal(code, 0);
  assert.equal(started, 1);
});

test('t2197 — --help documents CARTOGRAFO_SESSION_ENV', async () => {
  const original = process.stdout.write.bind(process.stdout);
  let written = '';
  process.stdout.write = ((chunk: string | Uint8Array): boolean => {
    written += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  }) as typeof process.stdout.write;
  try {
    assert.equal(await runRunnerCli(['--help'], {}), 0);
  } finally {
    process.stdout.write = original;
  }
  assert.ok(written.includes('CARTOGRAFO_SESSION_ENV'), 'the help names the variable');
});
