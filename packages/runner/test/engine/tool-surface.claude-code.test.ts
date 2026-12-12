/**
 * The closed MCP surface of a `claude-code` session, at the adapter (t1970,
 * AT10-AT15).
 *
 * The pure half (argv, ordering, secrets, names) is in
 * `tool-surface-command.claude-code.test.ts`. This file proves what only a
 * running adapter can: the refusal comes before anything is written or spawned,
 * the 0600 config file exists while the session runs and is gone on every
 * terminal path, the audit is the static claim the ticket specifies, and — on a
 * real, authenticated `claude` — the flags do close the surface.
 */

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  PERMISSION_REFUSAL_PREFIX,
  ClaudeCodeAdapter,
} from '../../src/engine/claude-code-adapter.ts';
import {
  CLAUDE_BINARY,
  MCP_CONFIG_FILE_NAME,
  SYSTEM_PROMPT_FILE_NAME,
  buildCommand,
  type EngineCommand,
} from '../../src/engine/command.ts';
import { CodexAdapter } from '../../src/engine/codex-adapter.ts';
import { CopilotAdapter } from '../../src/engine/copilot-adapter.ts';
import { ShellAdapter } from '../../src/engine/shell-adapter.ts';
import {
  SessionStartError,
  type EngineAdapter,
  type McpServerConnection,
  type SessionSpec,
  type SessionStatus,
} from '../../src/engine/types.ts';

const FAKE_ENGINE = fileURLToPath(new URL('../fixtures/fake-engine.mjs', import.meta.url));
const DEADLINE_MS = 15_000;

const STDIO: McpServerConnection = {
  transport: 'stdio',
  command: 'node-server-binary',
  args: ['--flag'],
  env: { TOKEN: 's3cr3t-env' },
};
const HTTP: McpServerConnection = {
  transport: 'http',
  url: 'https://mcp.example.test/endpoint',
  headers: { Authorization: 's3cr3t-hdr' },
};

interface Scenario {
  readonly root: string;
  readonly workingDir: string;
  readonly recordPath: string;
  readonly cleanup: () => void;
}

function scenario(): Scenario {
  const root = mkdtempSync(join(tmpdir(), 'cartografo-t1970-'));
  const workingDir = join(root, 'workdir');
  mkdirSync(workingDir);
  return {
    root,
    workingDir,
    recordPath: join(root, 'record.json'),
    cleanup: () => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
  };
}

function specFor(s: Scenario, extra: Partial<SessionSpec> = {}): SessionSpec {
  return {
    workingDir: s.workingDir,
    instructions: 'node instructions',
    prompt: 'the work of this turn',
    timeoutSeconds: 30,
    ...extra,
    envOverrides: { FAKE_ENGINE_RECORD: s.recordPath, ...extra.envOverrides },
  };
}

/** The real `buildCommand`, with the binary swapped for the fake engine. */
function onFakeEngine(): (spec: SessionSpec) => EngineCommand {
  return (spec) => {
    const command = buildCommand(spec);
    return { ...command, command: process.execPath, args: [FAKE_ENGINE, ...command.args] };
  };
}

function listener(): {
  readonly end: Promise<{ status: SessionStatus; exitCode: number | null }>;
  readonly onOutput: () => void;
  readonly onFinished: (status: SessionStatus, exitCode: number | null) => void;
} {
  let announce: (ending: { status: SessionStatus; exitCode: number | null }) => void = () =>
    undefined;
  const settled = new Promise<{ status: SessionStatus; exitCode: number | null }>((resolve) => {
    announce = resolve;
  });
  const end = Promise.race([
    settled,
    new Promise<never>((_, reject) => {
      const clock = setTimeout(() => {
        reject(new Error(`the session did not end within ${DEADLINE_MS}ms`));
      }, DEADLINE_MS);
      clock.unref();
    }),
  ]);
  return {
    end,
    onOutput: () => undefined,
    onFinished: (status, exitCode) => announce({ status, exitCode }),
  };
}

const mcpPath = (s: Scenario): string => join(s.workingDir, MCP_CONFIG_FILE_NAME);
const promptPath = (s: Scenario): string => join(s.workingDir, SYSTEM_PROMPT_FILE_NAME);

test('AT10 — a remote server under a closed network is refused before any command or file', async () => {
  const s = scenario();
  let built = 0;
  const adapter = new ClaudeCodeAdapter({
    commandBuilder: (spec) => {
      built += 1;
      return onFakeEngine()(spec);
    },
  });

  try {
    await assert.rejects(
      adapter.startSession(
        specFor(s, {
          permissions: { filesystem: { write: ['**'] }, network: { allowed: false } },
          mcpServers: [{ name: 'remote-one', connection: HTTP }],
        }),
        // Never settled: a refused session has no end to wait for, so the
        // deadline-bearing `listener()` would reject unhandled 15s later.
        { onOutput: () => undefined, onFinished: () => undefined },
      ),
      (error: unknown) => {
        assert.ok(error instanceof SessionStartError);
        assert.ok(error.message.startsWith(PERMISSION_REFUSAL_PREFIX), error.message);
        assert.ok(error.message.includes('remote-one'));
        assert.ok(!error.message.includes('mcp.example.test'));
        assert.ok(!error.message.includes('s3cr3t-hdr'));
        return true;
      },
    );
    assert.equal(built, 0, 'the command builder ran for a refused session');
    assert.deepEqual(readdirSync(s.workingDir), [], 'a file was written for a refused session');
    assert.equal(existsSync(s.recordPath), false, 'a process was spawned for a refused session');
  } finally {
    s.cleanup();
  }
});

test('AT11 — a listed stdio server is written to a 0600 file while the session runs', async () => {
  const s = scenario();
  const adapter = new ClaudeCodeAdapter({ commandBuilder: onFakeEngine(), graceMs: 300 });
  const l = listener();

  try {
    await adapter.startSession(
      specFor(s, {
        mcpServers: [{ name: 'a', connection: STDIO }],
        envOverrides: { FAKE_ENGINE_EXIT_CODE: '0', FAKE_ENGINE_DELAY_MS: '500' },
      }),
      l,
    );
    assert.ok(existsSync(mcpPath(s)), 'the MCP config file was not written before the spawn');
    assert.equal(statSync(mcpPath(s)).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(readFileSync(mcpPath(s), 'utf8')), {
      mcpServers: {
        a: {
          type: 'stdio',
          command: 'node-server-binary',
          args: ['--flag'],
          env: { TOKEN: 's3cr3t-env' },
        },
      },
    });
    assert.equal((await l.end).status, 'completed');
    assert.equal(existsSync(mcpPath(s)), false);
  } finally {
    s.cleanup();
  }
});

test('AT11 — a leftover file with a wider mode is truncated and chmodded', async () => {
  const s = scenario();
  writeFileSync(mcpPath(s), 'x'.repeat(5000), { mode: 0o644 });
  const adapter = new ClaudeCodeAdapter({ commandBuilder: onFakeEngine(), graceMs: 300 });
  const l = listener();

  try {
    await adapter.startSession(
      specFor(s, {
        mcpServers: [{ name: 'a', connection: STDIO }],
        envOverrides: { FAKE_ENGINE_EXIT_CODE: '0', FAKE_ENGINE_DELAY_MS: '500' },
      }),
      l,
    );
    assert.equal(statSync(mcpPath(s)).mode & 0o777, 0o600);
    assert.ok(readFileSync(mcpPath(s), 'utf8').startsWith('{"mcpServers"'));
    await l.end;
  } finally {
    s.cleanup();
  }
});

test('AT12 — the file is gone after a natural end, with the system-prompt file too', async () => {
  const s = scenario();
  const adapter = new ClaudeCodeAdapter({ commandBuilder: onFakeEngine(), graceMs: 300 });
  const l = listener();

  try {
    await adapter.startSession(
      specFor(s, {
        instructions: 'i'.repeat(200 * 1024),
        mcpServers: [{ name: 'a', connection: STDIO }],
        envOverrides: { FAKE_ENGINE_EXIT_CODE: '0', FAKE_ENGINE_DELAY_MS: '300' },
      }),
      l,
    );
    assert.ok(existsSync(mcpPath(s)) && existsSync(promptPath(s)), 'both files must exist');
    assert.equal((await l.end).status, 'completed');
    assert.equal(existsSync(mcpPath(s)), false, 'the MCP config survived the session');
    assert.equal(existsSync(promptPath(s)), false, 'the system prompt survived the session');
  } finally {
    s.cleanup();
  }
});

test('AT12 — the file is gone after cancel and after a timeout', async () => {
  for (const mode of ['cancel', 'timeout'] as const) {
    const s = scenario();
    const adapter = new ClaudeCodeAdapter({ commandBuilder: onFakeEngine(), graceMs: 300 });
    const l = listener();

    try {
      const handle = await adapter.startSession(
        specFor(s, {
          mcpServers: [{ name: 'a', connection: STDIO }],
          timeoutSeconds: mode === 'timeout' ? 1 : 30,
          envOverrides: { FAKE_ENGINE_HANG: '1' },
        }),
        l,
      );
      assert.ok(existsSync(mcpPath(s)), `${mode}: the file has to exist while the session runs`);
      if (mode === 'cancel') await adapter.cancel(handle);
      const end = await l.end;
      assert.equal(end.status, mode === 'cancel' ? 'cancelled' : 'timed_out');
      assert.equal(existsSync(mcpPath(s)), false, `${mode}: the MCP config survived`);
    } finally {
      s.cleanup();
    }
  }
});

test('AT12 — a spawn failure removes both files', async () => {
  const s = scenario();
  const adapter = new ClaudeCodeAdapter({
    commandBuilder: (spec) => ({
      ...buildCommand(spec),
      command: join(s.root, 'no-such-binary'),
    }),
  });

  try {
    await assert.rejects(
      adapter.startSession(
        specFor(s, {
          instructions: 'i'.repeat(200 * 1024),
          mcpServers: [{ name: 'a', connection: STDIO }],
        }),
        listener(),
      ),
      SessionStartError,
    );
    assert.deepEqual(readdirSync(s.workingDir), [], 'a failed start left a file behind');
  } finally {
    s.cleanup();
  }
});

test('AT13 — the audit is the static claim of the ticket, with fresh arrays', async () => {
  const adapter = new ClaudeCodeAdapter();
  assert.ok(typeof adapter.auditToolSurface === 'function');
  const first = await adapter.auditToolSurface!();

  assert.ok(first.mechanism.includes('--strict-mcp-config'));
  assert.ok(first.mechanism.includes('--mcp-config'));
  assert.deepEqual(first, {
    engine: 'claude-code',
    closed: true,
    mechanism: first.mechanism,
    closedBy: ['--strict-mcp-config'],
    outside: [],
    notClosed: ['skills', 'slash commands', 'plugins', 'agents'],
    reason: null,
  });

  (first.closedBy as string[]).push('x');
  (first.notClosed as string[]).length = 0;
  (first.outside as unknown[]).push({ name: 'x' });
  const second = await adapter.auditToolSurface!();
  assert.deepEqual(second.closedBy, ['--strict-mcp-config']);
  assert.deepEqual(second.notClosed, ['skills', 'slash commands', 'plugins', 'agents']);
  assert.deepEqual(second.outside, []);
});

test('AT14 — only the claude-code, codex and copilot adapters have the audit; absence is not a closed surface', () => {
  const adapters: EngineAdapter[] = [
    new ClaudeCodeAdapter(),
    new CodexAdapter(),
    new CopilotAdapter(),
    new ShellAdapter(),
  ];
  assert.deepEqual(
    adapters.map((adapter) => typeof adapter.auditToolSurface === 'function'),
    // codex gained it in t1971 and copilot in t1972; shell still ignores `mcpServers`.
    [true, true, true, false],
  );
});

// ---------------------------------------------------------------------------
// AT15 — the real CLI.
// ---------------------------------------------------------------------------

/** Why the real-system test cannot run here, or `false` when it can. */
async function realSystemSkip(): Promise<string | false> {
  const version = spawnSync(CLAUDE_BINARY, ['--version'], { encoding: 'utf8' });
  if (version.error !== undefined || version.status !== 0) {
    return 'no `claude` binary answers `--version` on this machine';
  }
  const probe = await new ClaudeCodeAdapter().verifyCli();
  if (!probe.authenticated) return '`claude` is installed but verifyCli() reports it unauthenticated';
  return false;
}

interface InitRecord {
  readonly tools: string[];
  readonly mcp_servers: Array<{ name: string; status?: string }>;
}

/**
 * Runs the real argv until the `system`/`init` record, then terminates the
 * process: no model turn is spent. Resolves the init record, or the captured
 * output when none arrived within the bound.
 */
function readInit(
  spec: SessionSpec,
  env: NodeJS.ProcessEnv,
): Promise<{ init: InitRecord | null; captured: string }> {
  const command = buildCommand(spec);
  if (command.mcpConfigFile) {
    writeFileSync(join(spec.workingDir, command.mcpConfigFile.relativePath), command.mcpConfigFile.content, {
      mode: 0o600,
    });
  }
  return new Promise((resolve) => {
    const child = spawn(command.command, command.args, {
      cwd: spec.workingDir,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let captured = '';
    let pending = '';
    let settled = false;
    const finish = (init: InitRecord | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(clock);
      child.kill('SIGKILL');
      resolve({ init, captured });
    };
    const clock = setTimeout(() => finish(null), 60_000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      captured += chunk;
    });
    child.stdout.on('data', (chunk: string) => {
      captured += chunk;
      pending += chunk;
      const lines = pending.split('\n');
      pending = lines.pop() ?? '';
      for (const line of lines) {
        try {
          const frame = JSON.parse(line) as { type?: string; subtype?: string };
          if (frame.type === 'system' && frame.subtype === 'init') finish(frame as unknown as InitRecord);
        } catch {
          /* not a frame */
        }
      }
    });
    child.on('close', () => finish(null));
    child.on('error', () => finish(null));
  });
}

test('AT15 — on the real CLI, only the listed MCP servers are attached', { timeout: 150_000 }, async (t) => {
  const skip = await realSystemSkip();
  if (skip) {
    t.skip(skip);
    return;
  }

  const root = mkdtempSync(join(tmpdir(), 'cartografo-t1970-real-'));
  const configDir = join(root, 'claude-config');
  const workingDir = join(root, 'workdir');
  mkdirSync(configDir);
  mkdirSync(workingDir);
  const idle = { type: 'stdio', command: process.execPath, args: ['-e', 'setTimeout(()=>{},5000)'] };
  writeFileSync(join(configDir, '.claude.json'), JSON.stringify({ mcpServers: { 'user-scope-leak': idle } }));
  writeFileSync(join(workingDir, '.mcp.json'), JSON.stringify({ mcpServers: { 'project-leak': idle } }));
  const env = { ...process.env, CLAUDE_CONFIG_DIR: configDir };

  const base: SessionSpec = {
    workingDir,
    instructions: 'Reply with the single word ok.',
    prompt: 'ok',
    timeoutSeconds: 60,
    permissions: { filesystem: { write: ['**'] }, network: { allowed: false } },
  };

  try {
    const closed = await readInit(base, env);
    assert.ok(closed.init, `no init record arrived. Captured output:\n${closed.captured}`);
    assert.deepEqual(
      closed.init.tools.filter((name) => name.startsWith('mcp__')),
      [],
      'an MCP tool reached a session that listed no server',
    );
    assert.deepEqual(closed.init.mcp_servers, []);
    assert.ok(closed.init.tools.includes('Read'), 'a built-in tool the policy allows is missing');
    assert.ok(!closed.init.tools.includes('WebFetch'), 'a denied tool is present');

    const listed = await readInit(
      {
        ...base,
        mcpServers: [
          {
            name: 'listed-one',
            connection: {
              transport: 'stdio',
              command: process.execPath,
              args: ['-e', 'setTimeout(()=>{},5000)'],
              env: {},
            },
          },
        ],
      },
      env,
    );
    assert.ok(listed.init, `no init record arrived. Captured output:\n${listed.captured}`);
    assert.deepEqual(
      listed.init.mcp_servers.map((server) => server.name),
      ['listed-one'],
    );
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
