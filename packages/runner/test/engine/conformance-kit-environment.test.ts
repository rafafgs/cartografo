/**
 * The kit's C13 helper, `requireClosedEnvironment`, and the four adapters'
 * `auditEnvironment` (t2197, AT8-AT9).
 *
 * C13 is what makes a closed session environment part of being a conformant
 * adapter: two canaries are planted in the runner's own environment, one session
 * runs, and nothing the process received may carry either of them. The audit is
 * the static half of the claim and has to be well formed beside it.
 *
 * One case here runs a real fake-engine session, because the adapter that fails
 * C13 has to fail it for the right reason: what it handed the process, not a
 * stub's say-so.
 */

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { ClaudeCodeAdapter } from '../../src/engine/claude-code-adapter.ts';
import { CodexAdapter } from '../../src/engine/codex-adapter.ts';
import { buildCommand as buildClaudeCommand } from '../../src/engine/command.ts';
import { requireClosedEnvironment, runConformanceKit } from '../../src/engine/conformance-kit.ts';
import { CopilotAdapter } from '../../src/engine/copilot-adapter.ts';
import { SESSION_ENV_VARIABLE } from '../../src/engine/environment.ts';
import { ShellAdapter } from '../../src/engine/shell-adapter.ts';
import type { EngineAdapter, EnvironmentAudit } from '../../src/engine/types.ts';

const FAKE_ENGINE = fileURLToPath(new URL('../fixtures/fake-engine.mjs', import.meta.url));

interface Received {
  argv: string[];
  env: Record<string, string>;
  stdin: string;
  files: Record<string, string>;
}

const CLEAN: Received = { argv: ['--print'], env: { PATH: '/usr/bin' }, stdin: '', files: {} };

const CANARIES = [
  { name: 'T2197_KIT_API_KEY_0A1B', value: 'kit-credential-0a1b' },
  { name: 'T2197_KIT_SECRET_0A1B', value: 'kit-secret-0a1b' },
];

function audit(overrides: Record<string, unknown> = {}): EnvironmentAudit {
  return {
    engine: 'stub',
    closed: true,
    mechanism: 'the stub starts every session from an empty environment',
    passed: ['PATH'],
    declared: [],
    notClosed: ['files under HOME'],
    reason: null,
    ...overrides,
  } as EnvironmentAudit;
}

function stub(answer?: () => Promise<EnvironmentAudit> | EnvironmentAudit): EngineAdapter {
  const adapter: Record<string, unknown> = {
    engineName: 'stub',
    async startSession() {
      throw new Error('not used');
    },
    async getStatus() {
      throw new Error('not used');
    },
    async cancel() {},
    capabilities() {
      throw new Error('not used');
    },
    async verifyCli() {
      throw new Error('not used');
    },
  };
  if (answer !== undefined) adapter.auditEnvironment = async () => answer();
  return adapter as unknown as EngineAdapter;
}

async function refusedWith(run: () => Promise<void>, ...patterns: RegExp[]): Promise<void> {
  await assert.rejects(run, (error: Error) => {
    assert.match(error.message, /^C13:/);
    for (const pattern of patterns) assert.match(error.message, pattern);
    return true;
  });
}

test('t2197 AT8 — an adapter whose environment builder spreads process.env fails C13 on what it handed the process', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cartografo-t2197-at8-'));
  const tag = randomBytes(4).toString('hex').toUpperCase();
  const planted = [
    { name: `T2197_LEAK_API_KEY_${tag}`, value: `leak-credential-${tag}` },
    { name: `T2197_LEAK_SECRET_${tag}`, value: `leak-secret-${tag}` },
  ];
  const recordPath = join(root, 'record.json');
  try {
    for (const { name, value } of planted) process.env[name] = value;
    const leaky = new ClaudeCodeAdapter({
      environmentBuilder: (spec) => ({ ...process.env, ...spec.envOverrides }),
      commandBuilder: (spec) => {
        const built = buildClaudeCommand(spec);
        return { ...built, command: process.execPath, args: [FAKE_ENGINE, ...built.args] };
      },
      graceMs: 300,
    });
    await new Promise<void>((resolve, reject) => {
      leaky
        .startSession(
          {
            workingDir: root,
            instructions: 'node instructions',
            prompt: 'the work',
            timeoutSeconds: 30,
            envOverrides: { FAKE_ENGINE_RECORD: recordPath, FAKE_ENGINE_EXIT_CODE: '0' },
          },
          { onOutput: () => undefined, onFinished: () => resolve() },
        )
        .catch(reject);
    });
    const record = JSON.parse(readFileSync(recordPath, 'utf8')) as Received;
    // Its audit is the honest one of the real adapter: the leak is in the builder.
    await refusedWith(() => requireClosedEnvironment(leaky, record, planted), /claude-code/, /T2197_LEAK_/);
  } finally {
    for (const { name } of planted) delete process.env[name];
    rmSync(root, { recursive: true, force: true });
  }
});

test('t2197 AT8 — a missing or rejecting audit, and closed: false, are C13 failures', async () => {
  await refusedWith(() => requireClosedEnvironment(stub(), CLEAN, CANARIES), /auditEnvironment/, /not implemented/);
  await refusedWith(
    () => requireClosedEnvironment(stub(() => Promise.reject(new Error('audit down'))), CLEAN, CANARIES),
    /rejected/,
    /audit down/,
  );
  await refusedWith(
    () => requireClosedEnvironment(stub(() => audit({ closed: false, reason: 'inherits' })), CLEAN, CANARIES),
    /"closed"/,
  );
});

test('t2197 AT8 — each malformed audit field is named', async () => {
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [{ engine: 'another' }, /"engine"/],
    [{ mechanism: '  ' }, /"mechanism"/],
    [{ passed: 'PATH' }, /"passed"/],
    [{ declared: null }, /"declared"/],
    [{ notClosed: undefined }, /"notClosed"/],
    [{ reason: 'something' }, /"reason"/],
  ];
  for (const [overrides, pattern] of cases) {
    await refusedWith(() => requireClosedEnvironment(stub(() => audit(overrides)), CLEAN, CANARIES), pattern);
  }
  // And the well-formed one over a clean record passes.
  await requireClosedEnvironment(stub(() => audit()), CLEAN, CANARIES);
});

test('t2197 AT8 — a canary in any channel is a failure, by name or by value', async () => {
  const channels: Array<Received> = [
    { ...CLEAN, env: { ...CLEAN.env, T2197_KIT_API_KEY_0A1B: 'x' } },
    { ...CLEAN, env: { ...CLEAN.env, RENAMED: 'kit-secret-0a1b' } },
    { ...CLEAN, argv: ['--print', 'kit-credential-0a1b'] },
    { ...CLEAN, stdin: 'here is kit-secret-0a1b' },
    { ...CLEAN, files: { '.cartografo-system-prompt': 'T2197_KIT_SECRET_0A1B' } },
  ];
  for (const received of channels) {
    await refusedWith(() => requireClosedEnvironment(stub(() => audit()), received, CANARIES), /canary/);
  }
});

test('t2197 AT8 — skip.C13 is refused before any adapter is built', () => {
  let made = 0;
  assert.throws(
    () =>
      runConformanceKit(
        () => {
          made += 1;
          return stub(() => audit());
        },
        '/nonexistent/fake-engine.mjs',
        { skip: { C13: 'reason' } },
      ),
    (error: Error) => {
      assert.match(error.message, /C13/);
      assert.match(error.message, /cannot be skipped/);
      return true;
    },
  );
  assert.equal(made, 0);
});

test('t2197 AT9 — the four audits have the shape and the notClosed entries of the requirement', async () => {
  const secretValue = `audit-secret-${randomBytes(6).toString('hex')}`;
  const base: NodeJS.ProcessEnv = {
    PATH: '/usr/bin',
    [SESSION_ENV_VARIABLE]: ' ZETA_NAME,ALPHA_NAME,, ZETA_NAME ',
    ZETA_NAME: secretValue,
    ALPHA_NAME: secretValue,
    ANTHROPIC_API_KEY: secretValue,
  };
  const agents: EngineAdapter[] = [
    new ClaudeCodeAdapter({ baseEnvironment: base }),
    new CodexAdapter({ baseEnvironment: base }),
    new CopilotAdapter({ baseEnvironment: base }),
  ];
  for (const adapter of agents) {
    const result = await adapter.auditEnvironment!();
    assert.deepEqual(Object.keys(result).sort(), [
      'closed',
      'declared',
      'engine',
      'mechanism',
      'notClosed',
      'passed',
      'reason',
    ]);
    assert.equal(result.engine, adapter.engineName);
    assert.equal(result.closed, true);
    assert.equal(result.reason, null);
    assert.ok(result.mechanism.trim() !== '');
    assert.deepEqual(result.declared, ['ALPHA_NAME', 'ZETA_NAME'], `${adapter.engineName}: sorted, deduplicated`);
    for (const entry of ['files under HOME', 'shell profile files', 'engine sign-in keys']) {
      assert.ok(result.notClosed.includes(entry), `${adapter.engineName}: notClosed names ${entry}`);
    }
    assert.ok(result.passed.includes('PATH'));
    assert.ok(!result.passed.includes('SSH_AUTH_SOCK') && !result.passed.includes(SESSION_ENV_VARIABLE));
    assert.ok(!JSON.stringify(result).includes(secretValue), `${adapter.engineName}: no value anywhere`);
  }

  const shell = await new ShellAdapter().auditEnvironment!();
  assert.equal(shell.engine, 'shell');
  assert.equal(shell.closed, true);
  assert.equal(shell.reason, null);
  assert.deepEqual(shell.passed, []);
  assert.deepEqual(shell.declared, []);
  assert.match(shell.mechanism, /command\.env_allowlist/);
  assert.ok(shell.notClosed.includes('files under HOME'));
});
