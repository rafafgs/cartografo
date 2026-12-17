/**
 * The closed session environment of the three agent engines (t2197, AT1-AT6).
 *
 * Before this ticket the claude-code, codex and copilot builders spread the
 * runner's whole `process.env` under the session's overrides, so every
 * credential the runner held reached the model's shell. These tests pin the
 * opposite: a session starts from an empty object and receives only the
 * toolchain list, its own engine's list, what the operator declares in
 * `CARTOGRAFO_SESSION_ENV` and what the skill declares in `permissions.env`.
 *
 * The builders are pure, so most cases need no process. AT5 is the exception:
 * an invalid declaration has to stop `startSession` before anything is spawned
 * or written, and only a real start can show that.
 */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  ClaudeCodeAdapter,
  CREDENTIAL_VARIABLES,
} from '../../src/engine/claude-code-adapter.ts';
import { CodexAdapter, CODEX_CREDENTIAL_VARIABLES } from '../../src/engine/codex-adapter.ts';
import {
  buildCommand as buildCodexCommand,
  buildEnvironment as buildCodexEnvironment,
  CODEX_SESSION_VARIABLES,
} from '../../src/engine/codex-command.ts';
import {
  buildCommand as buildClaudeCommand,
  buildEnvironment as buildClaudeEnvironment,
  CLAUDE_SESSION_VARIABLES,
} from '../../src/engine/command.ts';
import { CopilotAdapter, COPILOT_CREDENTIAL_VARIABLES } from '../../src/engine/copilot-adapter.ts';
import {
  buildCommand as buildCopilotCommand,
  buildEnvironment as buildCopilotEnvironment,
  COPILOT_SESSION_VARIABLES,
} from '../../src/engine/copilot-command.ts';
import {
  SESSION_ENV_VARIABLE,
  SESSION_ENVIRONMENT_INVALID_PREFIX,
  TOOLCHAIN_VARIABLES,
} from '../../src/engine/environment.ts';
import {
  SessionStartError,
  type EngineAdapter,
  type SessionListener,
  type SessionSpec,
} from '../../src/engine/types.ts';

const FAKE_ENGINE = fileURLToPath(new URL('../fixtures/fake-engine.mjs', import.meta.url));

type Builder = (spec: SessionSpec, base: NodeJS.ProcessEnv, platform?: NodeJS.Platform) => NodeJS.ProcessEnv;

/** The three agent builders, each with its own sign-in key and another engine's. */
const ENGINES: ReadonlyArray<{
  readonly name: string;
  readonly build: Builder;
  readonly ownKey: string;
  readonly foreignKey: string;
  /** What the builder always adds whatever the base holds. */
  readonly fixed: Readonly<Record<string, string>>;
}> = [
  {
    name: 'claude-code',
    build: (spec, base, platform) => buildClaudeEnvironment(spec, base, platform),
    ownKey: 'ANTHROPIC_API_KEY',
    foreignKey: 'OPENAI_API_KEY',
    fixed: {},
  },
  {
    name: 'codex',
    build: (spec, base, platform) => buildCodexEnvironment(spec, base, platform),
    ownKey: 'OPENAI_API_KEY',
    foreignKey: 'ANTHROPIC_API_KEY',
    fixed: {},
  },
  {
    name: 'copilot',
    build: (spec, base, platform) => buildCopilotEnvironment(spec, base, platform),
    ownKey: 'GH_TOKEN',
    foreignKey: 'ANTHROPIC_API_KEY',
    fixed: { COPILOT_AUTO_UPDATE: 'false' },
  },
];

function spec(overrides: Partial<SessionSpec> = {}): SessionSpec {
  return {
    workingDir: '/tmp/somewhere',
    instructions: 'node instructions',
    prompt: 'the work of this turn',
    timeoutSeconds: 30,
    ...overrides,
  };
}

const RANDOM_NAME = `T2197_RANDOM_${Math.random().toString(16).slice(2, 10).toUpperCase()}`;

test('t2197 AT1 — each builder returns exactly the listed names the base holds', () => {
  const base: NodeJS.ProcessEnv = {
    PATH: '/usr/bin:/bin',
    HOME: '/home/op',
    LANG: 'C.UTF-8',
    ANTHROPIC_API_KEY: 'sk-ant',
    OPENAI_API_KEY: 'sk-openai',
    GH_TOKEN: 'ghp_x',
    AWS_SECRET_ACCESS_KEY: 'aws-secret',
    SSH_AUTH_SOCK: '/tmp/ssh.sock',
    CARTOGRAFO_TOKEN: 'ct_x',
    GIT_AUTHOR_NAME: 'Somebody',
    [RANDOM_NAME]: 'random-value',
  };

  for (const engine of ENGINES) {
    const environment = engine.build(spec(), base);
    assert.deepEqual(
      environment,
      {
        PATH: '/usr/bin:/bin',
        HOME: '/home/op',
        LANG: 'C.UTF-8',
        [engine.ownKey]: base[engine.ownKey],
        ...engine.fixed,
      },
      `${engine.name}: only the toolchain names and the engine's own key pass`,
    );
    // An absent listed name contributes no key at all, not a key holding undefined.
    for (const absent of ['TMPDIR', 'TZ', 'XDG_CONFIG_HOME', 'HTTPS_PROXY']) {
      assert.ok(!(absent in environment), `${engine.name}: ${absent} is absent from the base and must be absent here`);
    }
    assert.ok(Object.values(environment).every((value) => typeof value === 'string'), engine.name);
  }
});

test('t2197 AT2 — on win32 names match case-insensitively under the base spelling; on linux they do not', () => {
  const windowsBase: NodeJS.ProcessEnv = {
    Path: 'C:\\Windows\\system32',
    systemroot: 'C:\\Windows',
    UserProfile: 'C:\\Users\\op',
    Some_Secret: 'nope',
  };
  for (const engine of ENGINES) {
    assert.deepEqual(
      engine.build(spec(), windowsBase, 'win32'),
      {
        Path: 'C:\\Windows\\system32',
        systemroot: 'C:\\Windows',
        UserProfile: 'C:\\Users\\op',
        ...engine.fixed,
      },
      `${engine.name} on win32`,
    );
    assert.deepEqual(
      engine.build(spec(), { Path: '/usr/bin', systemroot: '/x' }, 'linux'),
      { ...engine.fixed },
      `${engine.name} on linux: Path is not PATH`,
    );
    assert.deepEqual(
      engine.build(spec(), { PATH: '/usr/bin' }, 'linux'),
      { PATH: '/usr/bin', ...engine.fixed },
      `${engine.name} on linux: PATH is PATH`,
    );
  }
});

test('t2197 AT3 — declared names pass, the declaration itself and other engines\' keys do not, overrides win', () => {
  const declaredOnly = 'T2197_DECLARED_BY_OPERATOR';
  for (const engine of ENGINES) {
    const base: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      [SESSION_ENV_VARIABLE]: ` GIT_AUTHOR_NAME , ,SSH_AUTH_SOCK,GIT_AUTHOR_NAME,${declaredOnly},`,
      GIT_AUTHOR_NAME: 'Somebody',
      SSH_AUTH_SOCK: '/tmp/ssh.sock',
      [declaredOnly]: 'declared',
      T2197_SKILL_VAR: 'from-the-skill',
      T2197_UNDECLARED: 'not-passed',
      [engine.foreignKey]: 'foreign-secret',
      MY_KEY: 'old',
    };
    const subject = spec({
      permissions: {
        filesystem: { write: [] },
        network: { allowed: false },
        env: ['T2197_SKILL_VAR', 'GIT_AUTHOR_NAME'],
      },
      envOverrides: { MY_KEY: 'new', CARTOGRAFO_TOKEN: 'ct_override' },
    });

    assert.deepEqual(
      engine.build(subject, base),
      {
        PATH: '/usr/bin',
        GIT_AUTHOR_NAME: 'Somebody',
        SSH_AUTH_SOCK: '/tmp/ssh.sock',
        [declaredOnly]: 'declared',
        T2197_SKILL_VAR: 'from-the-skill',
        MY_KEY: 'new',
        ...engine.fixed,
      },
      `${engine.name}: declared names pass once; ${SESSION_ENV_VARIABLE}, the other engine's key and CARTOGRAFO_TOKEN do not`,
    );
  }

  // codex: a listed MCP server's env still arrives, as it did before.
  const withServer = spec({
    mcpServers: [
      { name: 'local', connection: { transport: 'stdio', command: 'node', args: [], env: { TOK: 's3cr3t-env' } } },
    ],
    envOverrides: { CARTOGRAFO_TOKEN: 'ct_override' },
  });
  const codex = buildCodexEnvironment(withServer, { PATH: '/usr/bin', CARTOGRAFO_TOKEN: 'ct_base' });
  assert.deepEqual(codex, { PATH: '/usr/bin', TOK: 's3cr3t-env' });
});

test('t2197 AT4 — five hundred declared names all pass, and an undeclared five-hundred-and-first does not', () => {
  const names = Array.from({ length: 500 }, (_, index) => `T2197_DECLARED_${index}`);
  const base: NodeJS.ProcessEnv = { PATH: '/usr/bin', [SESSION_ENV_VARIABLE]: names.join(',') };
  for (const name of names) base[name] = `value-${name}`;
  base.T2197_DECLARED_500 = 'not-declared';

  for (const engine of ENGINES) {
    const environment = engine.build(spec(), base);
    for (const name of names) assert.equal(environment[name], `value-${name}`, `${engine.name}: ${name}`);
    assert.ok(!('T2197_DECLARED_500' in environment), `${engine.name}: the undeclared name stays out`);
    assert.equal(Object.keys(environment).length, 501 + Object.keys(engine.fixed).length, engine.name);
  }
});

/** A listener that records nothing and never needs to end. */
const NO_OP_LISTENER: SessionListener = { onOutput: () => undefined, onFinished: () => undefined };

/** The three agent adapters, seamed onto the fake engine, built over `baseEnvironment`. */
function agentAdapters(
  baseEnvironment: NodeJS.ProcessEnv,
  sessionHomeRoot: string,
): ReadonlyArray<{ readonly name: string; readonly adapter: EngineAdapter }> {
  return [
    {
      name: 'claude-code',
      adapter: new ClaudeCodeAdapter({
        baseEnvironment,
        commandBuilder: (s) => {
          const built = buildClaudeCommand(s);
          return { ...built, command: process.execPath, args: [FAKE_ENGINE, ...built.args] };
        },
        graceMs: 300,
      }),
    },
    {
      name: 'codex',
      adapter: new CodexAdapter({
        baseEnvironment,
        commandBuilder: (s) => {
          const built = buildCodexCommand(s);
          return { ...built, command: process.execPath, args: [FAKE_ENGINE, ...built.args] };
        },
        graceMs: 300,
      }),
    },
    {
      name: 'copilot',
      adapter: new CopilotAdapter({
        baseEnvironment,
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

test('t2197 AT5 — an invalid declaration rejects startSession before any spawn, leaving no file and no value', async () => {
  for (const declaration of ['PATH,NAME=s3cret', 'CARTOGRAFO_TOKEN', 'HOME, bad name']) {
    const root = mkdtempSync(join(tmpdir(), 'cartografo-t2197-at5-'));
    try {
      const workingDir = join(root, 'work');
      const homes = join(root, 'homes');
      mkdirSync(workingDir);
      mkdirSync(homes);
      const record = join(root, 'record.json');

      for (const { name, adapter } of agentAdapters({ PATH: process.env.PATH, [SESSION_ENV_VARIABLE]: declaration }, homes)) {
        await assert.rejects(
          adapter.startSession(
            spec({
              workingDir,
              // Over the inline limit, so the claude-code adapter would write
              // its system-prompt file if it got that far.
              instructions: 'i'.repeat(70 * 1024),
              envOverrides: { FAKE_ENGINE_RECORD: record, FAKE_ENGINE_EXIT_CODE: '0' },
            }),
            NO_OP_LISTENER,
          ),
          (error: unknown) => {
            assert.ok(error instanceof SessionStartError, `${name}: a SessionStartError`);
            assert.ok(
              error.message.startsWith(SESSION_ENVIRONMENT_INVALID_PREFIX),
              `${name}: the message starts with the prefix, got ${JSON.stringify(error.message)}`,
            );
            assert.ok(!error.message.includes('s3cret'), `${name}: the value after = is never repeated`);
            return true;
          },
        );
        assert.equal(existsSync(record), false, `${name} (${declaration}): nothing was spawned`);
        assert.deepEqual(readdirSync(workingDir), [], `${name} (${declaration}): no file left in the working directory`);
        assert.deepEqual(readdirSync(homes), [], `${name} (${declaration}): no session home left`);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test('t2197 AT6 — every variable a preflight counts as signed in is in that engine\'s passed list', async () => {
  const cases: ReadonlyArray<[EngineAdapter, readonly string[], readonly string[]]> = [
    [new ClaudeCodeAdapter(), CREDENTIAL_VARIABLES, CLAUDE_SESSION_VARIABLES],
    [new CodexAdapter(), CODEX_CREDENTIAL_VARIABLES, CODEX_SESSION_VARIABLES],
    [new CopilotAdapter(), COPILOT_CREDENTIAL_VARIABLES, COPILOT_SESSION_VARIABLES],
  ];
  for (const [adapter, credentials, engineList] of cases) {
    assert.equal(typeof adapter.auditEnvironment, 'function', `${adapter.engineName} has auditEnvironment`);
    const audit = await adapter.auditEnvironment!();
    for (const name of credentials) {
      assert.ok(audit.passed.includes(name), `${adapter.engineName}: ${name} is in passed`);
      assert.ok(engineList.includes(name), `${adapter.engineName}: ${name} is on the engine's own list`);
    }
    for (const name of TOOLCHAIN_VARIABLES) {
      assert.ok(audit.passed.includes(name), `${adapter.engineName}: toolchain ${name} is in passed`);
    }
  }
});
