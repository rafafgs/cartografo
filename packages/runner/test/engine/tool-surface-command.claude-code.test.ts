/**
 * The closed MCP surface of a `claude-code` session, at the argv (t1970, AT1-AT9).
 *
 * Pure on purpose: `buildCommand` and `resolvePermissions` spawn nothing and
 * read no file, so the whole claim "a session gets only the MCP servers its spec
 * lists" is checked here with no CLI installed. The adapter half (the file's
 * lifecycle, the refusal before the spawn) lives in
 * `tool-surface.claude-code.test.ts`.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  MCP_CONFIG_FILE_NAME,
  MCP_CONFIG_FLAG,
  STRICT_MCP_CONFIG_FLAG,
  SYSTEM_PROMPT_FILE_FLAG,
  SYSTEM_PROMPT_FILE_NAME,
  buildCommand,
} from '../../src/engine/command.ts';
import { resolvePermissions } from '../../src/engine/permission-policy.ts';
import {
  SessionStartError,
  type McpServerConnection,
  type SessionSpec,
} from '../../src/engine/types.ts';

const INSTRUCTIONS = 'Be brief.';
const PROMPT = 'Say hi.';

const CLOSED_POLICY = { filesystem: { write: [] }, network: { allowed: false } } as const;

type ListedServer = { readonly name: string; readonly connection: McpServerConnection };

const stdio = (
  env: Record<string, string> = { TOKEN: 's3cr3t-env' },
  extra: Partial<Extract<McpServerConnection, { transport: 'stdio' }>> = {},
): McpServerConnection => ({
  transport: 'stdio',
  command: 'node-server-binary',
  args: ['--flag', 'arg-value'],
  env,
  ...extra,
});

const http = (headers?: Record<string, string>): McpServerConnection => ({
  transport: 'http',
  url: 'https://mcp.example.test/endpoint',
  ...(headers === undefined ? {} : { headers }),
});

const spec = (extra: Partial<SessionSpec> = {}): SessionSpec => ({
  workingDir: '/tmp/wt',
  instructions: INSTRUCTIONS,
  prompt: PROMPT,
  timeoutSeconds: 60,
  ...extra,
});

const NO_SERVERS = '{"mcpServers":{}}';

test('AT1 — the argv always closes the MCP list, before the denied list or the system prompt', () => {
  const bare = buildCommand(spec(), {}, 'linux').args;
  const at = bare.indexOf('--mcp-config');
  assert.notEqual(at, -1, 'no --mcp-config in the argv of a session that listed nothing');
  assert.deepEqual(bare.slice(at, at + 3), ['--mcp-config', NO_SERVERS, '--strict-mcp-config']);
  assert.ok(at < bare.indexOf('--system-prompt'), 'the MCP flags must come before --system-prompt');

  const closed = buildCommand(spec({ permissions: CLOSED_POLICY }), {}, 'linux').args;
  const strict = closed.indexOf('--strict-mcp-config');
  assert.equal(closed[strict + 1], '--disallowedTools', 'the denied list must follow the MCP flags');
  assert.deepEqual(closed.slice(strict - 2, strict + 1), [
    '--mcp-config',
    NO_SERVERS,
    '--strict-mcp-config',
  ]);
  const denied = closed.slice(strict + 2, closed.indexOf('--system-prompt'));
  assert.deepEqual(denied.slice(0, 3), ['Edit', 'Write', 'NotebookEdit']);
  assert.ok(denied.includes('WebFetch') && denied.includes('Bash(curl *)'));
  assert.ok(!closed.includes('--add-dir'));
});

test('AT2 — absent, undefined and an empty list give the same argv', () => {
  const absent = buildCommand(spec(), {}, 'linux');
  const undef = buildCommand(spec({ mcpServers: undefined }), {}, 'linux');
  const empty = buildCommand(spec({ mcpServers: [] }), {}, 'linux');
  assert.deepEqual(undef, absent);
  assert.deepEqual(empty, absent);
});

test('AT3 — a non-empty list travels as a file, in listed order, and never on the argv', () => {
  const servers: ListedServer[] = [
    { name: 'a', connection: stdio({ TOKEN: 's3cr3t-env' }) },
    { name: 'b', connection: http({ Authorization: 's3cr3t-hdr' }) },
    { name: 'c', connection: stdio({}) },
    { name: 'd', connection: http() },
  ];
  const command = buildCommand(spec({ mcpServers: servers }), {}, 'linux');

  assert.equal(command.args[command.args.indexOf('--mcp-config') + 1], MCP_CONFIG_FILE_NAME);
  assert.equal(MCP_CONFIG_FILE_NAME, '.cartografo-mcp-config.json');
  assert.equal(command.mcpConfigFile?.relativePath, MCP_CONFIG_FILE_NAME);

  const parsed = JSON.parse(command.mcpConfigFile?.content ?? 'null');
  assert.deepEqual(parsed, {
    mcpServers: {
      a: {
        type: 'stdio',
        command: 'node-server-binary',
        args: ['--flag', 'arg-value'],
        env: { TOKEN: 's3cr3t-env' },
      },
      b: {
        type: 'http',
        url: 'https://mcp.example.test/endpoint',
        headers: { Authorization: 's3cr3t-hdr' },
      },
      c: { type: 'stdio', command: 'node-server-binary', args: ['--flag', 'arg-value'] },
      d: { type: 'http', url: 'https://mcp.example.test/endpoint' },
    },
  });
  assert.deepEqual(Object.keys(parsed.mcpServers), ['a', 'b', 'c', 'd'], 'listed order');
  assert.ok(!('env' in parsed.mcpServers.c), 'an empty env must be omitted');
  assert.ok(!('headers' in parsed.mcpServers.d), 'absent headers must be omitted');

  const one = buildCommand(spec({ mcpServers: [servers[0]!] }), {}, 'linux').args;
  const many = buildCommand(
    spec({
      mcpServers: Array.from({ length: 200 }, (_, index) => ({
        name: `server-${index}`,
        connection: stdio({ TOKEN: `value-${index}` }),
      })),
    }),
    {},
    'linux',
  ).args;
  assert.equal(many.length, one.length, 'the argv grew with the number of servers');
  assert.equal(many.join('\n').length, one.join('\n').length, 'the argv text grew with the list');
});

test('AT4 — the order is resume, model, effort, mcp flags, denied list, trailer', () => {
  const env = { CLAUDE_MODEL_GENERAL: 'claude-sonnet-5-5', CLAUDE_EFFORT_GENERAL: 'high' };
  const servers = [{ name: 'a', connection: stdio() }];
  const full = spec({
    resumeFrom: 'ref-123',
    capability: 'general',
    permissions: CLOSED_POLICY,
    mcpServers: servers,
  });
  const { args, mcpConfigFile } = buildCommand(full, env, 'linux');

  const order = ['--resume', '--model', '--effort', '--mcp-config', '--strict-mcp-config', '--disallowedTools', '--system-prompt'].map(
    (flag) => args.indexOf(flag),
  );
  assert.ok(order.every((position) => position !== -1), `a flag is missing: ${args.join(' ')}`);
  assert.deepEqual([...order].sort((a, b) => a - b), order, 'the flags are out of order');
  const mcp = args.indexOf('--mcp-config');
  assert.equal(args[mcp + 2], '--strict-mcp-config', 'the strict flag must close the variadic');
  assert.equal(args[mcp + 3], '--disallowedTools');
  assert.equal(args.at(-1), PROMPT, 'the prompt stays last');
  assert.ok(mcpConfigFile !== undefined);

  // The oversized branch: the trailer is the file flag, and both files travel.
  const big = buildCommand(
    { ...full, instructions: 'i'.repeat(200 * 1024) },
    env,
    'linux',
  );
  assert.deepEqual(big.args.slice(-2), [SYSTEM_PROMPT_FILE_FLAG, SYSTEM_PROMPT_FILE_NAME]);
  assert.equal(big.ephemeralFile?.relativePath, SYSTEM_PROMPT_FILE_NAME);
  assert.equal(big.ephemeralFile?.content, 'i'.repeat(200 * 1024));
  assert.equal(big.stdin, PROMPT);
  assert.ok(big.mcpConfigFile !== undefined, 'the MCP config file is lost on the oversized path');
  assert.equal(
    big.args.indexOf('--strict-mcp-config'),
    big.args.indexOf('--mcp-config') + 2,
  );
});

test('AT5 — no secret, command or arg of a listed server reaches the argv, stdin or system-prompt file', () => {
  const servers: ListedServer[] = [
    { name: 'a', connection: stdio({ TOKEN: 's3cr3t-env' }, { command: 'distinct-bin-xyz', args: ['distinct-arg-xyz'] }) },
    { name: 'b', connection: http({ Authorization: 's3cr3t-hdr' }) },
  ];
  for (const instructions of [INSTRUCTIONS, 'i'.repeat(200 * 1024)]) {
    const command = buildCommand(spec({ mcpServers: servers, instructions }), {}, 'linux');
    const haystacks = [...command.args, command.stdin ?? '', command.ephemeralFile?.content ?? ''];
    for (const needle of ['s3cr3t-env', 's3cr3t-hdr', 'distinct-bin-xyz', 'distinct-arg-xyz', 'mcp.example.test']) {
      for (const haystack of haystacks) {
        assert.ok(!haystack.includes(needle), `${needle} leaked outside the 0600 file`);
      }
    }
    assert.ok(command.mcpConfigFile?.content.includes('s3cr3t-env'));
  }
});

test('AT6 — an empty list writes no file', () => {
  assert.equal(buildCommand(spec(), {}, 'linux').mcpConfigFile, undefined);
  assert.equal(buildCommand(spec({ mcpServers: [] }), {}, 'linux').mcpConfigFile, undefined);
});

test('AT7 — the same spec twice gives the same command', () => {
  const full = spec({ mcpServers: [{ name: 'a', connection: stdio() }, { name: 'b', connection: http({ H: 'v' }) }] });
  assert.deepEqual(buildCommand(full, {}, 'linux'), buildCommand(full, {}, 'linux'));
});

test('AT8 — a repeated or blank name is refused, naming the name and never a value', () => {
  const cases: Array<readonly ListedServer[]> = [
    [
      { name: 'dup', connection: stdio({ TOKEN: 's3cr3t-env' }) },
      { name: 'dup', connection: http({ H: 's3cr3t-hdr' }) },
    ],
    [{ name: '   ', connection: stdio({ TOKEN: 's3cr3t-env' }) }],
    [{ name: '', connection: http({ H: 's3cr3t-hdr' }) }],
  ];
  for (const mcpServers of cases) {
    assert.throws(
      () => buildCommand(spec({ mcpServers }), {}, 'linux'),
      (error: unknown) => {
        assert.ok(error instanceof SessionStartError);
        assert.ok(error.message.startsWith('mcp servers invalid: '), error.message);
        assert.ok(!error.message.includes('s3cr3t-env'));
        assert.ok(!error.message.includes('s3cr3t-hdr'));
        assert.ok(!error.message.includes('mcp.example.test'));
        return true;
      },
    );
  }
  assert.throws(
    () => buildCommand(spec({ mcpServers: cases[0]! }), {}, 'linux'),
    /dup/,
    'the message must name the repeated name',
  );
});

test('AT9 — a remote server under a closed network is a refusal that adds up and names no url', () => {
  const remote: ListedServer = { name: 'remote-one', connection: http({ H: 's3cr3t-hdr' }) };
  const local: ListedServer = { name: 'local-one', connection: stdio() };
  const closed = { filesystem: { write: ['**'] }, network: { allowed: false } };

  const refused = resolvePermissions(closed, [remote]);
  assert.equal(refused.refusals.length, 1);
  assert.ok(refused.refusals[0]!.includes('remote-one'));
  assert.ok(!refused.refusals[0]!.includes('mcp.example.test'));
  assert.ok(!refused.refusals[0]!.includes('s3cr3t-hdr'));

  assert.deepEqual(resolvePermissions(closed, [local]).refusals, []);
  assert.deepEqual(
    resolvePermissions({ filesystem: { write: ['**'] }, network: { allowed: true } }, [remote]).refusals,
    [],
  );
  const both = resolvePermissions({ filesystem: { write: ['src/**'] }, network: { allowed: false } }, [remote]);
  assert.equal(both.refusals.length, 2);

  // One argument is the call every existing caller makes.
  assert.deepEqual(resolvePermissions(closed), resolvePermissions(closed, undefined));
  assert.deepEqual(resolvePermissions(closed, []), resolvePermissions(closed));
  assert.deepEqual(resolvePermissions(undefined, [remote]).refusals, []);
});

test('the flag constants are the CLI spelling', () => {
  assert.equal(MCP_CONFIG_FLAG, '--mcp-config');
  assert.equal(STRICT_MCP_CONFIG_FLAG, '--strict-mcp-config');
});
