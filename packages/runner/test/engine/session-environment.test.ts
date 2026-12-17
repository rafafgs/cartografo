/**
 * A real session of each agent adapter, with the DEFAULT environment builder,
 * receives none of the runner's own secrets (t2197, AT7).
 *
 * The builders' unit tests (`environment.test.ts`) pass a base by hand. This
 * file asks the question the founder's decision is about: the runner's own
 * `process.env` holds a credential and a secret, a session is started the way
 * production starts one, and the fake engine records everything the process
 * received. Neither the names nor the values may be anywhere in it.
 *
 * Only the binary is swapped for the fake engine. The environment goes through
 * the adapter's own default path, which is the whole point.
 */

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { ClaudeCodeAdapter } from '../../src/engine/claude-code-adapter.ts';
import { CodexAdapter } from '../../src/engine/codex-adapter.ts';
import { buildCommand as buildCodexCommand } from '../../src/engine/codex-command.ts';
import { buildCommand as buildClaudeCommand } from '../../src/engine/command.ts';
import { CopilotAdapter } from '../../src/engine/copilot-adapter.ts';
import { buildCommand as buildCopilotCommand } from '../../src/engine/copilot-command.ts';
import {
  SessionStartError,
  type EngineAdapter,
  type SessionSpec,
  type SessionStatus,
} from '../../src/engine/types.ts';

const FAKE_ENGINE = fileURLToPath(new URL('../fixtures/fake-engine.mjs', import.meta.url));

const DEADLINE_MS = 15_000;

interface Record {
  readonly argv: string[];
  readonly env: { [name: string]: string };
  readonly stdin: string;
  readonly files: { [name: string]: string };
}

/** Two canaries, random each run, shaped like what a runner really holds. */
function canaries(): Array<{ name: string; value: string }> {
  const tag = randomBytes(4).toString('hex').toUpperCase();
  return [
    { name: `T2197_CANARY_API_KEY_${tag}`, value: `credential-${randomBytes(8).toString('hex')}` },
    { name: `T2197_CANARY_SECRET_${tag}`, value: `secret-${randomBytes(8).toString('hex')}` },
  ];
}

function adapters(sessionHomeRoot: string): ReadonlyArray<{ name: string; make: () => EngineAdapter }> {
  return [
    {
      name: 'claude-code',
      make: () =>
        new ClaudeCodeAdapter({
          commandBuilder: (s) => {
            const built = buildClaudeCommand(s);
            return { ...built, command: process.execPath, args: [FAKE_ENGINE, ...built.args] };
          },
          graceMs: 300,
        }),
    },
    {
      name: 'codex',
      make: () =>
        new CodexAdapter({
          commandBuilder: (s) => {
            const built = buildCodexCommand(s);
            return { ...built, command: process.execPath, args: [FAKE_ENGINE, ...built.args] };
          },
          graceMs: 300,
        }),
    },
    {
      name: 'copilot',
      make: () =>
        new CopilotAdapter({
          sessionHomeRoot,
          commandBuilder: (s, engineRef) => {
            const built = buildCopilotCommand(s, engineRef);
            return { ...built, command: process.execPath, args: [FAKE_ENGINE, ...built.args] };
          },
          graceMs: 300,
        }),
    },
  ];
}

/** Runs one session to its end and returns its status. */
async function runToEnd(adapter: EngineAdapter, spec: SessionSpec): Promise<SessionStatus> {
  let settle: (status: SessionStatus) => void = () => undefined;
  const ended = new Promise<SessionStatus>((resolve) => {
    settle = resolve;
  });
  await adapter.startSession(spec, { onOutput: () => undefined, onFinished: (status) => settle(status) });
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('the session did not end in time')), DEADLINE_MS);
  });
  try {
    return await Promise.race([ended, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** Everything the process received, keys included, as one string. */
function everything(record: Record): string {
  return [
    record.argv.join('\n'),
    Object.keys(record.env).join('\n'),
    Object.values(record.env).join('\n'),
    record.stdin,
    Object.values(record.files).join('\n'),
  ].join('\n');
}

/** Sets the canaries in this process's environment for the length of `run`. */
async function withCanaries<T>(
  planted: ReadonlyArray<{ name: string; value: string }>,
  run: () => Promise<T>,
): Promise<T> {
  for (const { name, value } of planted) process.env[name] = value;
  try {
    return await run();
  } finally {
    for (const { name } of planted) delete process.env[name];
  }
}

test('t2197 AT7 — a session started with the default builder receives no canary from the runner', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cartografo-t2197-at7-'));
  const homes = join(root, 'homes');
  mkdirSync(homes);
  try {
    for (const { name, make } of adapters(homes)) {
      const planted = canaries();
      const workingDir = join(root, `work-${name}`);
      mkdirSync(workingDir);
      const recordPath = join(root, `record-${name}.json`);

      await withCanaries(planted, async () => {
        const status = await runToEnd(make(), {
          workingDir,
          instructions: 'node instructions',
          prompt: 'the work of this turn',
          timeoutSeconds: 30,
          envOverrides: { FAKE_ENGINE_RECORD: recordPath, FAKE_ENGINE_EXIT_CODE: '0' },
        });
        assert.equal(status, 'completed', `${name}: the session ran to a clean end`);
      });

      const record = JSON.parse(readFileSync(recordPath, 'utf8')) as Record;
      const received = everything(record);
      for (const { name: variable, value } of planted) {
        assert.ok(!received.includes(variable), `${name}: the canary name ${variable} reached the session`);
        assert.ok(!received.includes(value), `${name}: the canary value of ${variable} reached the session`);
      }
      assert.ok('PATH' in record.env || process.env.PATH === undefined, `${name}: the toolchain still arrives`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('t2197 AT7 — a resumed claude-code session builds its environment again and stays closed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cartografo-t2197-at7r-'));
  try {
    const planted = canaries();
    const recordPath = join(root, 'record.json');
    await withCanaries(planted, async () => {
      const adapter = adapters(root)[0]!.make();
      const status = await runToEnd(adapter, {
        workingDir: root,
        instructions: 'node instructions',
        prompt: 'the turn that continues',
        timeoutSeconds: 30,
        resumeFrom: 'engine-ref-of-an-earlier-session',
        envOverrides: { FAKE_ENGINE_RECORD: recordPath, FAKE_ENGINE_EXIT_CODE: '0' },
      });
      assert.equal(status, 'completed');
    });

    const record = JSON.parse(readFileSync(recordPath, 'utf8')) as Record;
    assert.ok(record.argv.includes('engine-ref-of-an-earlier-session'), 'the session was a resumed one');
    const received = everything(record);
    for (const { name, value } of planted) {
      assert.ok(!received.includes(name) && !received.includes(value), `${name} reached the resumed session`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('t2197 AT7 — codex refuses a resumed session before any environment is built', async () => {
  // codex has no resume (`RESUME_REFUSAL_MESSAGE`): the refusal comes before the
  // spawn, so the closure question cannot arise. What is pinned is that the
  // refusal still spawns nothing that could have received a canary.
  const root = mkdtempSync(join(tmpdir(), 'cartografo-t2197-at7c-'));
  try {
    const planted = canaries();
    const recordPath = join(root, 'record.json');
    await withCanaries(planted, async () => {
      const adapter = adapters(root)[1]!.make();
      await assert.rejects(
        adapter.startSession(
          {
            workingDir: root,
            instructions: 'node instructions',
            prompt: 'the turn that continues',
            timeoutSeconds: 30,
            resumeFrom: 'engine-ref-of-an-earlier-session',
            envOverrides: { FAKE_ENGINE_RECORD: recordPath, FAKE_ENGINE_EXIT_CODE: '0' },
          },
          { onOutput: () => undefined, onFinished: () => undefined },
        ),
        SessionStartError,
      );
    });
    assert.equal(existsSync(recordPath), false, 'nothing was spawned');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
