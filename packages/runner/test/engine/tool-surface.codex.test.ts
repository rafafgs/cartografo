/**
 * The closed MCP surface of a `codex` session, at the adapter (t1971, AT9-AT15).
 *
 * The pure half (argv, escaping, validation) is in
 * `tool-surface-command.codex.test.ts`. This file proves what only a running
 * adapter can: the remote-server refusal comes before the command builder or any
 * process, the listed servers' values reach the child's environment and nowhere
 * on its argv, the audit is the static claim of the ticket, and — on the real
 * `codex`, with no login — the flag does close the surface.
 */

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { CodexAdapter } from '../../src/engine/codex-adapter.ts';
import {
  CODEX_BINARY,
  IGNORE_USER_CONFIG_FLAG,
  buildCommand,
  buildEnvironment,
} from '../../src/engine/codex-command.ts';
import {
  CLOSED_WRITE_OPEN_NETWORK_REASON,
  NARROW_WRITE_SCOPE_REASON,
  PERMISSION_REFUSAL_PREFIX,
  resolveCodexPermissions,
} from '../../src/engine/codex-permission-policy.ts';
import {
  SessionStartError,
  type McpServerConnection,
  type SessionPermissions,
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

const CLOSED_NETWORK: SessionPermissions = {
  filesystem: { read: [], write: ['**'] },
  network: { allowed: false },
};

/** A listener for a session that never ends: no deadline timer to leave pending. */
const NEVER: { onOutput: () => void; onFinished: () => void } = {
  onOutput: () => undefined,
  onFinished: () => undefined,
};

function spec(extra: Partial<SessionSpec> = {}): SessionSpec {
  return {
    workingDir: '/tmp/wt',
    instructions: 'Be brief.',
    prompt: 'Say hi.',
    timeoutSeconds: 60,
    ...extra,
  };
}

test('AT9 — a closed network refuses a remote server, naming it and not its url', () => {
  const remote = [{ name: 'remote-one', connection: HTTP }];

  const decision = resolveCodexPermissions(CLOSED_NETWORK, remote);
  assert.equal(decision.outcome, 'refuse');
  assert.equal(decision.refusals.length, 1);
  assert.ok(decision.refusals[0]!.includes('remote-one'));
  assert.ok(!decision.refusals[0]!.includes('mcp.example.test'));
  assert.ok(decision.refusals[0]!.includes('network.allowed: true'));
  assert.ok(decision.refusals[0]!.includes('stdio'));

  assert.equal(
    resolveCodexPermissions(CLOSED_NETWORK, [{ name: 'local', connection: STDIO }]).refusals.length,
    0,
  );
  assert.equal(
    resolveCodexPermissions({ ...CLOSED_NETWORK, network: { allowed: true } }, remote).refusals
      .length,
    0,
  );
  assert.equal(resolveCodexPermissions(undefined, remote).refusals.length, 0);

  const narrow: SessionPermissions = { ...CLOSED_NETWORK, filesystem: { read: [], write: ['src/**'] } };
  const both = resolveCodexPermissions(narrow, remote);
  assert.equal(both.refusals.length, 2);
  assert.ok(both.refusals.includes(NARROW_WRITE_SCOPE_REASON));

  // The one-argument call is what it was.
  assert.deepEqual(resolveCodexPermissions(CLOSED_NETWORK), resolveCodexPermissions(CLOSED_NETWORK, []));
  assert.equal(
    resolveCodexPermissions({ filesystem: { write: [] }, network: { allowed: true } }, remote)
      .refusals.length,
    1,
  );
  assert.ok(
    resolveCodexPermissions({ filesystem: { write: [] }, network: { allowed: true } }, remote)
      .refusals.includes(CLOSED_WRITE_OPEN_NETWORK_REASON),
  );
});

test('AT10 — a remote server under a closed network is refused before any command or process', async () => {
  let built = 0;
  const adapter = new CodexAdapter({
    commandBuilder: (s) => {
      built += 1;
      return buildCommand(s);
    },
  });

  await assert.rejects(
    adapter.startSession(
      spec({ permissions: CLOSED_NETWORK, mcpServers: [{ name: 'remote-one', connection: HTTP }] }),
      NEVER,
    ),
    (error: unknown) => {
      assert.ok(error instanceof SessionStartError);
      assert.ok(error.message.startsWith(PERMISSION_REFUSAL_PREFIX), error.message);
      assert.ok(error.message.includes('remote-one'));
      assert.ok(!error.message.includes('s3cr3t-hdr'));
      return true;
    },
  );
  assert.equal(built, 0, 'the command builder ran for a refused session');
  assert.equal(adapter.liveSessionCount, 0);
});

interface Scenario {
  readonly workingDir: string;
  readonly recordPath: string;
  readonly cleanup: () => void;
}

function scenario(): Scenario {
  const root = mkdtempSync(join(tmpdir(), 'cartografo-t1971-'));
  const workingDir = join(root, 'workdir');
  mkdirSync(workingDir);
  return {
    workingDir,
    recordPath: join(root, 'record.json'),
    cleanup: () => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
  };
}

function onFakeEngine(): CodexAdapter {
  return new CodexAdapter({
    commandBuilder: (s) => ({
      command: process.execPath,
      args: [FAKE_ENGINE, ...buildCommand(s).args],
    }),
    graceMs: 300,
  });
}

function ending(): {
  readonly end: Promise<SessionStatus>;
  readonly onOutput: () => void;
  readonly onFinished: (status: SessionStatus) => void;
} {
  let announce: (status: SessionStatus) => void = () => undefined;
  const end = new Promise<SessionStatus>((resolve) => {
    announce = resolve;
  });
  const bounded = Promise.race([
    end,
    new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error(`no end within ${DEADLINE_MS}ms`)), DEADLINE_MS).unref();
    }),
  ]);
  return { end: bounded, onOutput: () => undefined, onFinished: (status) => announce(status) };
}

test('AT11 — the listed server reaches the child through its environment, never its argv', async () => {
  const s = scenario();
  const l = ending();
  try {
    await onFakeEngine().startSession(
      {
        ...spec({
          workingDir: s.workingDir,
          mcpServers: [
            { name: 'a', connection: STDIO },
            { name: 'b', connection: { transport: 'http', url: 'https://h.example/mcp', headers: { 'X-Api': 's3cr3t-hdr' } } },
          ],
        }),
        envOverrides: { FAKE_ENGINE_RECORD: s.recordPath, FAKE_ENGINE_EXIT_CODE: '0' },
      },
      l,
    );
    assert.equal(await l.end, 'completed');

    const record = JSON.parse(readFileSync(s.recordPath, 'utf8')) as {
      argv: string[];
      env: Record<string, string>;
    };
    const at = record.argv.indexOf('--skip-git-repo-check');
    assert.equal(record.argv[at + 1], IGNORE_USER_CONFIG_FLAG);
    const pair = record.argv.indexOf('mcp_servers.a={command="node-server-binary",args=["--flag"],env_vars=["TOKEN"]}');
    assert.notEqual(pair, -1, record.argv.join(' '));
    assert.equal(record.argv[pair - 1], '-c');
    assert.equal(record.env.TOKEN, 's3cr3t-env');
    assert.equal(record.env.CARTOGRAFO_MCP_1_HEADER_0, 's3cr3t-hdr');
    assert.ok(!record.argv.some((a) => a.includes('s3cr3t')), 'a secret reached the argv');
  } finally {
    s.cleanup();
  }
});

test('AT12 — a closed network with a stdio server starts normally', async () => {
  const s = scenario();
  const l = ending();
  try {
    await onFakeEngine().startSession(
      {
        ...spec({
          workingDir: s.workingDir,
          permissions: CLOSED_NETWORK,
          mcpServers: [{ name: 'local', connection: STDIO }],
        }),
        envOverrides: { FAKE_ENGINE_RECORD: s.recordPath, FAKE_ENGINE_EXIT_CODE: '0' },
      },
      l,
    );
    assert.equal(await l.end, 'completed');
    assert.ok(existsSync(s.recordPath));
  } finally {
    s.cleanup();
  }
});

test('AT13 — the audit is the static claim of the ticket, with fresh arrays', async () => {
  const adapter = new CodexAdapter();
  assert.ok(typeof adapter.auditToolSurface === 'function');
  const first = await adapter.auditToolSurface!();

  assert.ok(first.mechanism.includes('--ignore-user-config'));
  assert.ok(first.mechanism.includes('-c'));
  assert.deepEqual(first, {
    engine: 'codex',
    closed: true,
    mechanism: first.mechanism,
    closedBy: ['--ignore-user-config'],
    outside: [],
    notClosed: ['account apps and connectors', 'plugins', 'skills'],
    reason: null,
  });

  (first.closedBy as string[]).push('x');
  (first.notClosed as string[]).length = 0;
  (first.outside as unknown[]).push({ name: 'x' });
  const second = await adapter.auditToolSurface!();
  assert.deepEqual(second.closedBy, ['--ignore-user-config']);
  assert.deepEqual(second.notClosed, ['account apps and connectors', 'plugins', 'skills']);
  assert.deepEqual(second.outside, []);

  const argv = buildCommand(spec()).args;
  for (const flag of first.closedBy) assert.ok(argv.includes(flag), flag);
});

// AT14 is `conformance.codex.test.ts`, run unchanged: it is not edited here.

// ---------------------------------------------------------------------------
// AT15 — the real CLI, with no login and no model turn.
// ---------------------------------------------------------------------------

function realSystemSkip(): string | false {
  const version = spawnSync(CODEX_BINARY, ['--version'], { encoding: 'utf8' });
  if (version.error !== undefined || version.status !== 0) {
    return 'no `codex` binary answers `--version` on this machine';
  }
  return false;
}

/** Appends one line to the marker file, then idles: a server whose spawn is observable. */
const MARKER_SCRIPT =
  "require('fs').appendFileSync(process.argv[1], (process.env.TOK ?? 'spawned') + '\\n');" +
  'setTimeout(() => {}, 5000);';

const nodeServer = (marker: string, env: Record<string, string> = {}): McpServerConnection => ({
  transport: 'stdio',
  command: process.execPath,
  args: ['-e', MARKER_SCRIPT, marker],
  env,
});

const toml = (value: string): string => JSON.stringify(value);

/**
 * Runs `codex` with the given argv until it exits (the model call is refused:
 * the temporary CODEX_HOME holds no login and the API-key variables are
 * stripped), bounded, then kills it.
 */
function runCodex(
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<{ captured: string; exited: boolean }> {
  return new Promise((resolve) => {
    const child = spawn(CODEX_BINARY, [...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let captured = '';
    // The servers are spawned before the model call fails, so a few seconds
    // after the turn starts every attachment has happened; waiting for the
    // CLI's own five retries would cost half a minute per run.
    let settle: NodeJS.Timeout | undefined;
    child.stdout.on('data', (chunk: Buffer) => {
      captured += chunk.toString();
      if (settle === undefined && captured.includes('turn.started')) {
        settle = setTimeout(() => done(), 6_000);
      }
    });
    child.stderr.on('data', (chunk: Buffer) => (captured += chunk.toString()));
    let exited = false;
    const clock = setTimeout(() => child.kill('SIGKILL'), 30_000);
    const done = (): void => {
      clearTimeout(clock);
      clearTimeout(settle);
      child.kill('SIGKILL');
      resolve({ captured, exited });
    };
    child.on('close', () => {
      exited = true;
      done();
    });
    child.on('error', done);
  });
}

const lines = (path: string): string[] =>
  existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter((line) => line !== '') : [];

test('AT15 — on the real codex, only the listed servers are attached', { timeout: 240_000 }, async (t) => {
  const skip = realSystemSkip();
  if (skip) {
    t.skip(skip);
    return;
  }

  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cartografo-t1971-real-')));
  const home = join(root, 'codex-home');
  const workingDir = join(root, 'workdir');
  mkdirSync(home);
  mkdirSync(join(workingDir, '.codex'), { recursive: true });
  const userMarker = join(root, 'user.marker');
  const projectMarker = join(root, 'project.marker');
  const listedMarker = join(root, 'listed.marker');
  const entry = (name: string, marker: string): string =>
    `[mcp_servers.${name}]\ncommand = ${toml(process.execPath)}\nargs = ${JSON.stringify(['-e', MARKER_SCRIPT, marker])}\n`;
  writeFileSync(
    join(home, 'config.toml'),
    `${entry('user-leak', userMarker)}\n[projects.${toml(workingDir)}]\ntrust_level = "trusted"\n`,
  );
  writeFileSync(join(workingDir, '.codex', 'config.toml'), entry('project-leak', projectMarker));

  const base: NodeJS.ProcessEnv = { ...process.env, CODEX_HOME: home };
  for (const key of ['OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN']) delete base[key];
  const reset = (): void => {
    for (const marker of [userMarker, projectMarker, listedMarker]) rmSync(marker, { force: true });
  };

  try {
    // Case A, control: without the flag both markers appear, so the harness sees a spawn.
    const control = buildCommand(spec({ workingDir })).args.filter((a) => a !== IGNORE_USER_CONFIG_FLAG);
    const a = await runCodex(control, workingDir, base);
    assert.ok(
      lines(userMarker).length > 0 && lines(projectMarker).length > 0,
      `the control run attached no server, so the test would pass vacuously. Output:\n${a.captured}`,
    );

    // Case B, empty list: neither marker.
    reset();
    const b = await runCodex(buildCommand(spec({ workingDir })).args, workingDir, base);
    assert.deepEqual(lines(userMarker), [], b.captured);
    assert.deepEqual(lines(projectMarker), [], b.captured);

    // Case C, one listed stdio server with an env value.
    reset();
    const listed = spec({
      workingDir,
      mcpServers: [{ name: 'listed', connection: nodeServer(listedMarker, { TOK: 'tok-value-1971' }) }],
    });
    const c = await runCodex(buildCommand(listed).args, workingDir, buildEnvironment(listed, base));
    assert.deepEqual(lines(listedMarker), ['tok-value-1971'], c.captured);
    assert.deepEqual(lines(userMarker), []);
    assert.deepEqual(lines(projectMarker), []);
    assert.ok(!buildCommand(listed).args.some((arg) => arg.includes('tok-value-1971')));

    // Case D, one listed http server that records the headers it receives.
    const received: IncomingHttpHeaders[] = [];
    const server = createServer((request, response) => {
      received.push(request.headers);
      request.resume();
      response.statusCode = 404;
      response.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      assert.ok(address !== null && typeof address === 'object');
      const remote = spec({
        workingDir,
        mcpServers: [
          {
            name: 'web',
            connection: {
              transport: 'http',
              url: `http://127.0.0.1:${address.port}/mcp`,
              headers: { 'X-Api': 'hdr-value-1971', Authorization: 'Bearer bearer-value-1971' },
            },
          },
        ],
      });
      const command = buildCommand(remote);
      assert.ok(!command.args.some((arg) => arg.includes('value-1971')));
      const d = await runCodex(command.args, workingDir, buildEnvironment(remote, base));
      assert.ok(received.length > 0, `the local server was never reached. Output:\n${d.captured}`);
      assert.ok(
        received.some((h) => h['x-api'] === 'hdr-value-1971'),
        JSON.stringify(received),
      );
      assert.ok(
        received.some((h) => h.authorization === 'Bearer bearer-value-1971'),
        JSON.stringify(received),
      );
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
