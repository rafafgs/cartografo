/**
 * The closed MCP surface of a `codex` session, at the argv (t1971, AT1-AT8).
 *
 * Pure on purpose: `buildCommand` and `buildEnvironment` spawn nothing and read
 * no file, so the claim "a session gets only the MCP servers its spec lists" is
 * checked here with no CLI installed. The adapter half (refusal before the
 * spawn, the audit, the real CLI) is in `tool-surface.codex.test.ts`.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  IGNORE_USER_CONFIG_FLAG,
  buildCommand,
  buildEnvironment,
} from '../../src/engine/codex-command.ts';
import { MCP_SERVERS_INVALID_PREFIX } from '../../src/engine/codex-mcp-config.ts';
import {
  SessionStartError,
  type McpServerConnection,
  type SessionSpec,
} from '../../src/engine/types.ts';

const INSTRUCTIONS = 'Be brief.';
const PROMPT = 'Say hi.';

type Listed = { readonly name: string; readonly connection: McpServerConnection };

const stdio = (
  env: Record<string, string> = {},
  extra: Partial<Extract<McpServerConnection, { transport: 'stdio' }>> = {},
): McpServerConnection => ({
  transport: 'stdio',
  command: 'node',
  args: ['a.js', '--x'],
  env,
  ...extra,
});

const http = (headers?: Record<string, string>, url = 'https://h.example/mcp'): McpServerConnection => ({
  transport: 'http',
  url,
  ...(headers === undefined ? {} : { headers }),
});

const spec = (extra: Partial<SessionSpec> = {}): SessionSpec => ({
  workingDir: '/tmp/wt',
  instructions: INSTRUCTIONS,
  prompt: PROMPT,
  timeoutSeconds: 60,
  ...extra,
});

const BOTH: Listed[] = [
  { name: 's1', connection: stdio({ TOK: 's3cr3t-env' }) },
  { name: 's2', connection: http({ 'X-Api': 's3cr3t-hdr' }) },
];

const refusal = (fn: () => unknown): SessionStartError => {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof SessionStartError, String(error));
    assert.ok(error.message.startsWith(MCP_SERVERS_INVALID_PREFIX), error.message);
    return error;
  }
  assert.fail('expected a refusal');
};

test('AT1 — --ignore-user-config follows --skip-git-repo-check, whatever else the spec says', () => {
  assert.equal(IGNORE_USER_CONFIG_FLAG, '--ignore-user-config');
  const variants: Array<[string, Partial<SessionSpec>]> = [
    ['plain', {}],
    ['closed network', { permissions: { filesystem: { write: [] }, network: { allowed: false } } }],
    [
      'workspace-write',
      { permissions: { filesystem: { write: ['**'] }, network: { allowed: false } } },
    ],
    ['model', { model: 'gpt-5.5' }],
    ['capability', { capability: 'general' }],
  ];
  for (const [label, extra] of variants) {
    const { args } = buildCommand(spec(extra), { CODEX_MODEL_GENERAL: 'gpt-5.5', CODEX_EFFORT_GENERAL: 'high' });
    const at = args.indexOf('--skip-git-repo-check');
    assert.equal(args[at + 1], IGNORE_USER_CONFIG_FLAG, label);
    assert.ok(args.indexOf('-C') > at + 1, label);
  }
  const closed = buildCommand(
    spec({ permissions: { filesystem: { write: [] }, network: { allowed: false } } }),
  ).args;
  assert.deepEqual(closed.slice(3, 6), [IGNORE_USER_CONFIG_FLAG, '-s', 'read-only']);

  const absent = buildCommand(spec());
  assert.deepEqual(buildCommand(spec({ mcpServers: undefined })), absent);
  assert.deepEqual(buildCommand(spec({ mcpServers: [] })), absent);

  const big = buildCommand(spec({ instructions: 'i'.repeat(100 * 1024) }));
  assert.ok(big.stdin !== undefined);
  assert.equal(big.args[big.args.indexOf('--skip-git-repo-check') + 1], IGNORE_USER_CONFIG_FLAG);
});

test('AT2 — each listed server is exactly one -c pair, after model and effort, before --', () => {
  const env = { CODEX_MODEL_GENERAL: 'gpt-5.5', CODEX_EFFORT_GENERAL: 'high' };
  const { args } = buildCommand(spec({ capability: 'general', mcpServers: BOTH }), env);
  const pairs = [
    '-c',
    'mcp_servers.s1={command="node",args=["a.js","--x"],env_vars=["TOK"]}',
    '-c',
    'mcp_servers.s2={url="https://h.example/mcp",env_http_headers={"X-Api"="CARTOGRAFO_MCP_1_HEADER_0"}}',
  ];
  const end = args.indexOf('--');
  assert.deepEqual(args.slice(end - 4, end), pairs);
  assert.deepEqual(args.slice(end - 8, end - 4), ['-m', 'gpt-5.5', '-c', 'model_reasoning_effort="high"']);
  assert.equal(args.length, end + 2);
  assert.equal(args[end + 1], `${INSTRUCTIONS}\n\n---\n\n${PROMPT}`);
  assert.equal(args.filter((a) => a.includes('mcp_servers')).length, 2);

  const bare = buildCommand(
    spec({
      mcpServers: [
        { name: 'a', connection: stdio({}, { args: [] }) },
        { name: 'b', connection: http({}) },
        { name: 'c', connection: http() },
      ],
    }),
  ).args;
  assert.ok(bare.includes('mcp_servers.a={command="node",args=[]}'));
  assert.ok(bare.includes('mcp_servers.b={url="https://h.example/mcp"}'));
  assert.ok(bare.includes('mcp_servers.c={url="https://h.example/mcp"}'));
});

test('AT3 — no secret on the argv or stdin; the values travel in the environment', () => {
  for (const instructions of [INSTRUCTIONS, 'i'.repeat(100 * 1024)]) {
    const s = spec({ instructions, mcpServers: BOTH });
    const command = buildCommand(s);
    for (const secret of ['s3cr3t-env', 's3cr3t-hdr']) {
      assert.ok(!command.args.some((a) => a.includes(secret)), secret);
      assert.ok(!(command.stdin ?? '').includes(secret), secret);
    }
  }
  const s = spec({ mcpServers: BOTH });
  assert.deepEqual(buildEnvironment(s, { PATH: '/usr/bin' }), {
    PATH: '/usr/bin',
    TOK: 's3cr3t-env',
    CARTOGRAFO_MCP_1_HEADER_0: 's3cr3t-hdr',
  });
  const wins = spec({ mcpServers: BOTH, envOverrides: { CARTOGRAFO_MCP_1_HEADER_0: 'x', EXTRA: 'e' } });
  const merged = buildEnvironment(wins, {});
  assert.equal(merged.CARTOGRAFO_MCP_1_HEADER_0, 'x');
  assert.equal(merged.EXTRA, 'e');
  assert.deepEqual(buildEnvironment(spec(), { PATH: '/usr/bin' }), { PATH: '/usr/bin' });
});

test('AT4 — strings are TOML basic strings, pinned as literals', () => {
  const nasty = 'q"b\\n\nt\tá\u007f';
  const { args } = buildCommand(
    spec({
      mcpServers: [
        { name: 'x', connection: stdio({}, { command: nasty, args: [nasty] }) },
        { name: 'y', connection: http({}, nasty) },
      ],
    }),
  );
  const literal = '"q\\"b\\\\n\\nt\\tá\\u007f"';
  assert.ok(args.includes(`mcp_servers.x={command=${literal},args=[${literal}]}`));
  assert.ok(args.includes(`mcp_servers.y={url=${literal}}`));
});

test('AT5 — invalid names, env keys and header names are refused, naming only the offender', () => {
  const secrets = ['env-secret', 'hdr-secret', 'secret-cmd', 'https://secret.example/'];
  const cases: Array<[string, Listed[], string]> = [
    ['blank', [{ name: ' ', connection: stdio() }], 'blank'],
    [
      'repeated',
      [
        { name: 'dup', connection: stdio() },
        { name: 'dup', connection: stdio() },
      ],
      'dup',
    ],
    ['a.b', [{ name: 'a.b', connection: stdio() }], 'a.b'],
    ['space', [{ name: 'a b', connection: stdio() }], 'a b'],
    ['1BAD', [{ name: 'a', connection: stdio({ '1BAD': 'env-secret' }, { command: 'secret-cmd' }) }], '1BAD'],
    ['A-B', [{ name: 'a', connection: stdio({ 'A-B': 'env-secret' }) }], 'A-B'],
    [
      'header',
      [{ name: 'a', connection: http({ 'Bad Header': 'hdr-secret' }, 'https://secret.example/') }],
      'Bad Header',
    ],
  ];
  for (const [label, mcpServers, offender] of cases) {
    const error = refusal(() => buildCommand(spec({ mcpServers })));
    assert.ok(error.message.includes(offender), `${label}: ${error.message}`);
    for (const secret of secrets) assert.ok(!error.message.includes(secret), `${label}: ${error.message}`);
  }
});

test('AT6 — an env key declared with two values is refused naming the key', () => {
  const two = (a: string, b: string): Listed[] => [
    { name: 'a', connection: stdio({ TOK: a }) },
    { name: 'b', connection: stdio({ TOK: b }) },
  ];
  const error = refusal(() => buildCommand(spec({ mcpServers: two('v1', 'v2') })));
  assert.ok(error.message.includes('TOK'));
  assert.ok(!error.message.includes('v1') && !error.message.includes('v2'));
  assert.doesNotThrow(() => buildCommand(spec({ mcpServers: two('v1', 'v1') })));

  const one: Listed[] = [{ name: 'a', connection: stdio({ TOK: 'v1' }) }];
  refusal(() => buildCommand(spec({ mcpServers: one }), { TOK: 'other' }));
  assert.doesNotThrow(() => buildCommand(spec({ mcpServers: one }), { TOK: 'v1' }));
  refusal(() => buildCommand(spec({ mcpServers: one, envOverrides: { TOK: 'other' } })));
  assert.doesNotThrow(() => buildCommand(spec({ mcpServers: one, envOverrides: { TOK: 'v1' } })));
});

test('AT7 — the same spec gives the same argv and environment', () => {
  const s = spec({ mcpServers: BOTH });
  assert.deepEqual(buildCommand(s, {}), buildCommand(s, {}));
  assert.deepEqual(buildEnvironment(s, { A: 'b' }), buildEnvironment(s, { A: 'b' }));
});

test('AT8 — the servers count toward the inline limit', () => {
  const many: Listed[] = Array.from({ length: 200 }, (_, i) => ({
    name: `server-${i}`,
    connection: stdio({}, { command: 'secret-cmd', args: ['x'.repeat(40)] }),
  }));
  const error = refusal(() => buildCommand(spec({ mcpServers: many }), {}, 'win32'));
  assert.ok(!error.message.includes('secret-cmd'));

  // One byte under the limit with no servers; the composition is a single element.
  const limit = 12 * 1024;
  const fill = 'x'.repeat(limit - 1 - Buffer.byteLength(INSTRUCTIONS) - Buffer.byteLength(PROMPT));
  const base = spec({ prompt: PROMPT + fill });
  const inline = buildCommand(base, {}, 'win32');
  assert.equal(inline.stdin, undefined);
  assert.ok(inline.args.includes('--'));

  const withServer = buildCommand(
    { ...base, mcpServers: [{ name: 'a', connection: stdio() }] },
    {},
    'win32',
  );
  assert.ok(withServer.stdin !== undefined);
  assert.ok(!withServer.args.includes('--'));
  assert.ok(!withServer.args.includes(withServer.stdin));
});
