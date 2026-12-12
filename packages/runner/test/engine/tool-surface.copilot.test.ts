/**
 * The closed MCP surface of a `copilot` session, at the adapter (t1972,
 * AT11-AT17).
 *
 * The pure half (argv, ordering, secrets, names, the policy refusal) is in
 * `copilot-command.test.ts` and `copilot-permission-policy.test.ts`. This file
 * proves what only a running adapter can: a refusal comes before anything is
 * created or spawned, the engine runs in its own empty 0700 home whatever the
 * environment says, the 0600 server file exists while the session runs and the
 * whole directory is gone on every terminal path (before the caller hears of
 * the end), the audit is the static claim the ticket specifies — and, on a real
 * `copilot 1.0.95`, a user-scope, a trusted-workspace and a plugin server do
 * not reach the session while a listed one does.
 */

import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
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

import { CopilotAdapter } from '../../src/engine/copilot-adapter.ts';
import {
  COPILOT_BINARY,
  MCP_CONFIG_FILE_NAME,
  MCP_SERVERS_INVALID_PREFIX,
  buildCommand,
  sessionHomePath,
  type EngineCommand,
} from '../../src/engine/copilot-command.ts';
import { PERMISSION_REFUSAL_PREFIX } from '../../src/engine/copilot-permission-policy.ts';
import {
  SessionStartError,
  type McpServerConnection,
  type SessionListener,
  type SessionSpec,
  type SessionStatus,
} from '../../src/engine/types.ts';

const FAKE_ENGINE = fileURLToPath(new URL('../fixtures/fake-engine.mjs', import.meta.url));
const STUB_PROVIDER = fileURLToPath(new URL('../../scripts/stub-openai-provider.mjs', import.meta.url));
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
  /** The directory the adapter creates session homes under (`sessionHomeRoot`). */
  readonly homes: string;
  readonly workingDir: string;
  readonly recordPath: string;
  readonly cleanup: () => void;
}

function scenario(): Scenario {
  const root = mkdtempSync(join(tmpdir(), 'cartografo-t1972-'));
  const homes = join(root, 'homes');
  const workingDir = join(root, 'workdir');
  mkdirSync(homes);
  mkdirSync(workingDir);
  return {
    homes,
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

/** The real `buildCommand` (for this root), with the binary swapped for the fake engine. */
function onFakeEngine(root: string): (spec: SessionSpec, engineRef: string) => EngineCommand {
  return (spec, engineRef) => {
    const command = buildCommand(spec, engineRef, {}, process.platform, root);
    return { ...command, command: process.execPath, args: [FAKE_ENGINE, ...command.args] };
  };
}

function listener(): SessionListener & {
  readonly end: Promise<{ status: SessionStatus; exitCode: number | null }>;
  readonly engineRef: () => string | null;
} {
  let announce: (ending: { status: SessionStatus; exitCode: number | null }) => void = () => undefined;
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
  let ref: string | null = null;
  return {
    end,
    engineRef: () => ref,
    onOutput: () => undefined,
    onEngineRef: (value) => {
      ref = value;
    },
    onFinished: (status, exitCode) => announce({ status, exitCode }),
  };
}

/** A listener that never settles: for a session that is refused or fails to start. */
const NEVER: SessionListener = { onOutput: () => undefined, onFinished: () => undefined };

async function waitFor(condition: () => boolean, what: string): Promise<void> {
  const until = Date.now() + 10_000;
  while (!condition()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const readRecord = (s: Scenario): { env: Record<string, string | undefined> } =>
  JSON.parse(readFileSync(s.recordPath, 'utf8')) as { env: Record<string, string | undefined> };

test('AT11 — a remote server under a closed network is refused before any command, home or process', async () => {
  const s = scenario();
  let built = 0;
  const adapter = new CopilotAdapter({
    sessionHomeRoot: s.homes,
    commandBuilder: (spec, ref) => {
      built += 1;
      return onFakeEngine(s.homes)(spec, ref);
    },
  });

  try {
    await assert.rejects(
      adapter.startSession(
        specFor(s, {
          permissions: { filesystem: { write: ['**'] }, network: { allowed: false } },
          mcpServers: [{ name: 'remote-one', connection: HTTP }],
        }),
        NEVER,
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
    assert.deepEqual(readdirSync(s.homes), [], 'a home was created for a refused session');
    assert.equal(existsSync(s.recordPath), false, 'a process was spawned for a refused session');
  } finally {
    s.cleanup();
  }
});

test('AT12 — a repeated name and an unusable root are refused in words, with nothing left behind', async () => {
  const s = scenario();
  let built = 0;
  const counting = (root: string) => (spec: SessionSpec, ref: string) => {
    built += 1;
    return onFakeEngine(root)(spec, ref);
  };

  try {
    const adapter = new CopilotAdapter({ sessionHomeRoot: s.homes, commandBuilder: counting(s.homes) });
    await assert.rejects(
      adapter.startSession(
        specFor(s, {
          mcpServers: [
            { name: 'dup', connection: STDIO },
            { name: 'dup', connection: HTTP },
          ],
        }),
        NEVER,
      ),
      (error: unknown) => {
        assert.ok(error instanceof SessionStartError);
        assert.ok(error.message.startsWith(MCP_SERVERS_INVALID_PREFIX), error.message);
        assert.ok(error.message.includes('"dup"'));
        assert.ok(!error.message.includes('s3cr3t'));
        assert.ok(!error.message.includes('mcp.example.test'));
        return true;
      },
    );
    assert.deepEqual(readdirSync(s.homes), []);

    // A root that is a regular file: the home cannot be created under it.
    const notADirectory = join(s.homes, 'a-file');
    writeFileSync(notADirectory, 'x');
    const broken = new CopilotAdapter({ sessionHomeRoot: notADirectory, commandBuilder: counting(notADirectory) });
    await assert.rejects(
      broken.startSession(
        specFor(s, { mcpServers: [{ name: 'a', connection: STDIO }] }),
        NEVER,
      ),
      (error: unknown) => {
        assert.ok(error instanceof SessionStartError);
        assert.ok(error.message.startsWith('session home unavailable: '), error.message);
        assert.ok(error.message.includes(notADirectory), 'the directory is not named');
        assert.ok(/ENOTDIR|ENOENT/.test(error.message), 'the errno code is not named');
        assert.ok(!error.message.includes('s3cr3t'));
        return true;
      },
    );
    assert.deepEqual(readdirSync(s.homes), ['a-file'], 'a failed start left something behind');
    assert.equal(built, 0, 'a command was built for a refused session');
    assert.equal(existsSync(s.recordPath), false, 'a process was spawned');
  } finally {
    s.cleanup();
  }
});

test('AT13 — the engine runs in its own 0700 home whatever the environment says', async () => {
  const s = scenario();
  const adapter = new CopilotAdapter({
    sessionHomeRoot: s.homes,
    commandBuilder: onFakeEngine(s.homes),
    graceMs: 300,
    environmentBuilder: () => ({
      ...process.env,
      COPILOT_HOME: '/builder/home',
      COPILOT_ALLOW_ALL: 'true',
      FAKE_ENGINE_RECORD: s.recordPath,
      FAKE_ENGINE_HANG: '1',
    }),
  });
  const l = listener();

  try {
    // Empty list: an empty directory.
    const handle = await adapter.startSession(
      specFor(s, {
        envOverrides: { COPILOT_HOME: '/override/home', COPILOT_ALLOW_ALL: 'true' },
      }),
      l,
    );
    await waitFor(() => existsSync(s.recordPath), 'the engine record');
    const ref = l.engineRef();
    assert.ok(ref, 'no engine ref was reported');
    const home = sessionHomePath(ref, s.homes);
    assert.equal(readRecord(s).env.COPILOT_HOME, home);
    assert.ok(!('COPILOT_ALLOW_ALL' in readRecord(s).env), 'COPILOT_ALLOW_ALL reached the engine');
    assert.equal(statSync(home).mode & 0o777, 0o700);
    assert.deepEqual(readdirSync(home), []);
    await adapter.cancel(handle);
    await l.end;

    // One stdio server: the 0600 file with the AT4 content.
    rmSync(s.recordPath);
    const second = listener();
    const spec = specFor(s, {
      mcpServers: [{ name: 'a', connection: STDIO }],
      envOverrides: { COPILOT_HOME: '/override/home' },
    });
    const handle2 = await adapter.startSession(spec, second);
    await waitFor(() => existsSync(s.recordPath), 'the second engine record');
    const home2 = sessionHomePath(second.engineRef() ?? '', s.homes);
    assert.equal(statSync(home2).mode & 0o777, 0o700);
    assert.deepEqual(readdirSync(home2), [MCP_CONFIG_FILE_NAME]);
    const file = join(home2, MCP_CONFIG_FILE_NAME);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
      mcpServers: {
        a: {
          type: 'local',
          command: 'node-server-binary',
          args: ['--flag'],
          env: { TOKEN: 's3cr3t-env' },
          tools: ['*'],
        },
      },
    });
    await adapter.cancel(handle2);
    await second.end;
  } finally {
    s.cleanup();
  }
});

test('AT14 — the home is gone after a natural end, cancel, a timeout and a spawn failure', async () => {
  for (const mode of ['natural', 'cancel', 'timeout'] as const) {
    const s = scenario();
    const adapter = new CopilotAdapter({
      sessionHomeRoot: s.homes,
      commandBuilder: onFakeEngine(s.homes),
      graceMs: 300,
    });
    let goneWhenHeard: boolean | null = null;
    let home = '';
    const l = listener();
    const heard: SessionListener = {
      ...l,
      onFinished: (status, exitCode, detail) => {
        goneWhenHeard = !existsSync(home);
        l.onFinished(status, exitCode, detail);
      },
    };

    try {
      const handle = await adapter.startSession(
        specFor(s, {
          mcpServers: [{ name: 'a', connection: STDIO }],
          timeoutSeconds: mode === 'timeout' ? 1 : 30,
          envOverrides:
            mode === 'natural'
              ? { FAKE_ENGINE_EXIT_CODE: '0', FAKE_ENGINE_DELAY_MS: '300' }
              : { FAKE_ENGINE_HANG: '1' },
        }),
        heard,
      );
      const ref = l.engineRef();
      assert.ok(ref);
      home = sessionHomePath(ref, s.homes);
      assert.ok(existsSync(home), `${mode}: the home has to exist while the session runs`);
      if (mode === 'cancel') await adapter.cancel(handle);
      const end = await l.end;
      assert.equal(end.status, { natural: 'completed', cancel: 'cancelled', timeout: 'timed_out' }[mode]);
      assert.equal(existsSync(home), false, `${mode}: the home survived the session`);
      assert.equal(goneWhenHeard, true, `${mode}: the home was still there when onFinished ran`);
      assert.deepEqual(readdirSync(s.homes), []);
    } finally {
      s.cleanup();
    }
  }

  const s = scenario();
  const adapter = new CopilotAdapter({
    sessionHomeRoot: s.homes,
    commandBuilder: (spec, ref) => ({
      ...buildCommand(spec, ref, {}, process.platform, s.homes),
      command: join(s.homes, 'no-such-binary'),
    }),
  });
  try {
    await assert.rejects(
      adapter.startSession(specFor(s, { mcpServers: [{ name: 'a', connection: STDIO }] }), NEVER),
      SessionStartError,
    );
    assert.deepEqual(readdirSync(s.homes), [], 'a failed start left a home behind');
  } finally {
    s.cleanup();
  }
});

test('AT15 — 50 sequential sessions leave nothing under the root', { timeout: 120_000 }, async () => {
  const s = scenario();
  const adapter = new CopilotAdapter({
    sessionHomeRoot: s.homes,
    commandBuilder: onFakeEngine(s.homes),
    graceMs: 300,
  });

  try {
    for (let index = 0; index < 50; index += 1) {
      const l = listener();
      await adapter.startSession(
        specFor(s, {
          mcpServers: index % 2 === 0 ? [{ name: 'a', connection: STDIO }] : [],
          envOverrides: { FAKE_ENGINE_EXIT_CODE: '0' },
        }),
        l,
      );
      assert.equal((await l.end).status, 'completed');
    }
    assert.deepEqual(readdirSync(s.homes), []);
  } finally {
    s.cleanup();
  }
});

test('AT17 — the audit is the static claim of the ticket, with fresh arrays', async () => {
  const adapter = new CopilotAdapter();
  assert.ok(typeof adapter.auditToolSurface === 'function');
  const first = await adapter.auditToolSurface();

  assert.ok(first.mechanism.length > 0);
  for (const word of ['COPILOT_HOME', '--additional-mcp-config', '1.0.95']) {
    assert.ok(first.mechanism.includes(word), `the mechanism does not name ${word}`);
  }
  assert.deepEqual(first, {
    engine: 'copilot',
    closed: true,
    mechanism: first.mechanism,
    closedBy: ['COPILOT_HOME', '--disable-builtin-mcps'],
    outside: [],
    notClosed: ['skills', 'agents', 'hooks'],
    reason: null,
  });

  (first.closedBy as string[]).push('x');
  (first.notClosed as string[]).length = 0;
  (first.outside as unknown[]).push({ name: 'x' });
  const second = await adapter.auditToolSurface();
  assert.deepEqual(second.closedBy, ['COPILOT_HOME', '--disable-builtin-mcps']);
  assert.deepEqual(second.notClosed, ['skills', 'agents', 'hooks']);
  assert.deepEqual(second.outside, []);
});

// ---------------------------------------------------------------------------
// AT16 — the real CLI.
// ---------------------------------------------------------------------------

/** Why the real-system test cannot run here, or `false` when it can. */
function realSystemSkip(): string | false {
  const version = spawnSync(COPILOT_BINARY, ['--version'], { encoding: 'utf8' });
  if (version.error !== undefined || version.status !== 0) {
    return 'no `copilot` binary answers `--version` on this machine';
  }
  return false;
}

interface LoadedFrame {
  readonly servers: Array<{ name: string; status?: string; source?: string }>;
  readonly warnings: string[];
}

/** Reads `session.mcp_servers_loaded` (and any `session.warning`) out of JSONL lines. */
function parseFrames(lines: readonly string[]): LoadedFrame | null {
  let servers: LoadedFrame['servers'] | null = null;
  const warnings: string[] = [];
  for (const line of lines) {
    let frame: { type?: string; data?: { servers?: LoadedFrame['servers']; message?: string } };
    try {
      frame = JSON.parse(line) as typeof frame;
    } catch {
      continue;
    }
    if (frame.type === 'session.mcp_servers_loaded' && Array.isArray(frame.data?.servers)) {
      servers = frame.data.servers;
    }
    if (frame.type === 'session.warning' && typeof frame.data?.message === 'string') {
      warnings.push(frame.data.message);
    }
  }
  return servers === null ? null : { servers, warnings };
}

/** Runs the bare CLI (no adapter) until the frame arrives, then ends it. */
function runBareCli(
  workingDir: string,
  env: NodeJS.ProcessEnv,
): Promise<{ frame: LoadedFrame | null; captured: string }> {
  return new Promise((resolve) => {
    const child: ChildProcess = spawn(
      COPILOT_BINARY,
      [
        '-p',
        'say ok',
        '--output-format',
        'json',
        '--allow-all-tools',
        '--disable-builtin-mcps',
        '--no-custom-instructions',
        '--no-ask-user',
        '--log-level',
        'none',
        '-C',
        workingDir,
      ],
      { cwd: workingDir, env, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let captured = '';
    const finish = (): void => {
      clearTimeout(clock);
      child.kill('SIGKILL');
      resolve({ frame: parseFrames(captured.split('\n')), captured });
    };
    const clock = setTimeout(finish, 90_000);
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      captured += chunk;
    });
    child.stdout?.on('data', (chunk: string) => {
      captured += chunk;
      if (captured.includes('session.mcp_servers_loaded')) finish();
    });
    child.on('close', finish);
    child.on('error', finish);
  });
}

/** Runs one session through the adapter and returns what it printed. */
async function runThroughAdapter(
  adapter: CopilotAdapter,
  spec: SessionSpec,
): Promise<{ frame: LoadedFrame | null; captured: string }> {
  const lines: string[] = [];
  let announce: () => void = () => undefined;
  const ended = new Promise<void>((resolve) => {
    announce = resolve;
  });
  const handle = await adapter.startSession(spec, {
    onOutput: (line) => {
      lines.push(line);
      if (line.includes('session.mcp_servers_loaded')) announce();
    },
    onFinished: () => announce(),
  });
  const clock = setTimeout(announce, 90_000);
  await ended;
  clearTimeout(clock);
  await adapter.cancel(handle);
  return { frame: parseFrames(lines), captured: lines.join('\n') };
}

/** Starts the stub provider as a child process; resolves its base URL. */
async function startStub(script: string): Promise<{ url: string; stop: () => void }> {
  const child = spawn(process.execPath, [STUB_PROVIDER, '--script', script], {
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const url = await new Promise<string>((resolve, reject) => {
    let buffered = '';
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      buffered += chunk;
      const line = buffered.split('\n').find((candidate) => candidate.includes('listening'));
      if (line !== undefined) resolve((JSON.parse(line) as { listening: string }).listening);
    });
    child.once('error', reject);
    child.once('close', () => reject(new Error('the stub provider ended before listening')));
  });
  return { url, stop: () => void child.kill('SIGKILL') };
}

test(
  'AT16 — on the real CLI, user, trusted-workspace and plugin servers do not reach a session; a listed one does',
  { timeout: 300_000 },
  async (t) => {
    const skip = realSystemSkip();
    if (skip) {
      t.skip(skip);
      return;
    }

    const root = mkdtempSync(join(tmpdir(), 'cartografo-t1972-real-'));
    const operatorHome = join(root, 'operator-home');
    const workingDir = join(root, 'workdir');
    const pluginDir = join(root, 'plugin');
    const sessionHomes = join(root, 'homes');
    for (const directory of [operatorHome, workingDir, pluginDir, sessionHomes]) mkdirSync(directory);
    const script = join(root, 'turns.json');
    writeFileSync(script, JSON.stringify({ turns: [{ text: 'ok' }] }));
    const stub = await startStub(script);

    // Three servers an operator's machine attaches by itself. `node -e 0` exits
    // before the handshake: the frame then says `failed`, which still means the
    // CLI tried to attach it.
    const idle = { command: 'node', args: ['-e', '0'] };
    writeFileSync(
      join(operatorHome, 'mcp-config.json'),
      JSON.stringify({ mcpServers: { usersrv: { type: 'local', ...idle, tools: ['*'] } } }),
    );
    writeFileSync(join(operatorHome, 'config.json'), JSON.stringify({ trustedFolders: [workingDir] }));
    writeFileSync(join(workingDir, '.mcp.json'), JSON.stringify({ mcpServers: { wsserver: idle } }));
    writeFileSync(join(pluginDir, 'plugin.json'), JSON.stringify({ name: 'mcpplug', version: '0.0.1' }));
    writeFileSync(join(pluginDir, '.mcp.json'), JSON.stringify({ mcpServers: { plugsrv: idle } }));
    const git = (...args: string[]): void => {
      const result = spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
        cwd: pluginDir,
        encoding: 'utf8',
      });
      assert.equal(result.status, 0, result.stderr);
    };
    git('init', '-q');
    git('add', '-A');
    git('commit', '-qm', 'plugin');

    // COPILOT_OFFLINE: the account's organization policy can otherwise hide every
    // third-party server, closed or not, and the test could not tell the two apart.
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      COPILOT_HOME: operatorHome,
      COPILOT_AUTO_UPDATE: 'false',
      COPILOT_OFFLINE: 'true',
      COPILOT_PROVIDER_BASE_URL: stub.url,
      COPILOT_PROVIDER_TYPE: 'openai',
      COPILOT_PROVIDER_API_KEY: 'x',
      COPILOT_MODEL: 'stub',
    };
    delete env.COPILOT_ALLOW_ALL;

    try {
      const installed = spawnSync(COPILOT_BINARY, ['plugin', 'install', pluginDir], {
        env,
        encoding: 'utf8',
        timeout: 120_000,
      });
      assert.equal(installed.status, 0, `the control plugin did not install:\n${installed.stdout}${installed.stderr}`);

      // CONTROL: the bare CLI, with the operator-like home, must leak all three.
      const control = await runBareCli(workingDir, env);
      const leaked = new Set(control.frame?.servers.map((server) => server.name));
      const leaks = ['usersrv', 'wsserver', 'plugsrv'];
      if (control.frame === null || !leaks.every((name) => leaked.has(name))) {
        const policy = control.frame?.warnings.join(' / ') ?? '';
        t.skip(
          `the bare-CLI control does not show the leak (named: ${[...leaked].join(', ') || 'no frame'})` +
            (policy === '' ? '' : `; policy warning: ${policy}`),
        );
        return;
      }

      const adapter = new CopilotAdapter({ sessionHomeRoot: sessionHomes, graceMs: 500 });
      const base: SessionSpec = {
        workingDir,
        instructions: 'Reply with the single word ok.',
        prompt: 'ok',
        timeoutSeconds: 90,
        envOverrides: { ...env, COPILOT_HOME: operatorHome } as Record<string, string>,
      };

      // CASE A: an empty list, and an override that points at the operator's home.
      const closed = await runThroughAdapter(adapter, base);
      assert.ok(closed.frame, `no session.mcp_servers_loaded frame arrived. Captured output:\n${closed.captured}`);
      const closedNames = closed.frame.servers.map((server) => server.name);
      for (const name of leaks) assert.ok(!closedNames.includes(name), `${name} reached a session with an empty list`);
      assert.deepEqual(
        closed.frame.servers.filter((server) => server.status !== 'disabled'),
        [],
        'a server that is not disabled reached a session with an empty list',
      );

      // CASE B: one listed stdio server.
      const listed = await runThroughAdapter(adapter, {
        ...base,
        mcpServers: [{ name: 'listed-one', connection: { transport: 'stdio', command: 'node', args: ['-e', '0'], env: {} } }],
      });
      assert.ok(listed.frame, `no session.mcp_servers_loaded frame arrived. Captured output:\n${listed.captured}`);
      const listedNames = listed.frame.servers.map((server) => server.name);
      assert.ok(listedNames.includes('listed-one'), `the listed server did not attach: ${listedNames.join(', ')}`);
      for (const name of leaks) assert.ok(!listedNames.includes(name), `${name} reached a session with a listed server`);
    } finally {
      stub.stop();
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  },
);
