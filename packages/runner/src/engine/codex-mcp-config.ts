/**
 * The MCP servers of a `codex` session, as `-c` overrides and environment
 * variables (t1971, factory issue #106).
 *
 * Pure and I/O free, like `codex-command.ts`, which is its only caller. Nothing
 * is written to disk: `--ignore-user-config` removes every configuration file
 * from the session, so the listed servers are carried by two things that live and
 * die with the child process — argv elements (`-c mcp_servers.<name>=<table>`)
 * and its environment.
 *
 * **Secrets never touch the argv.** A stdio server's `env` is forwarded by
 * `env_vars=["KEY",...]` (codex copies those variables from its own
 * environment), and an http server's headers by `env_http_headers={"Header"="ENV"}`
 * (codex reads the value of `ENV`). Only NAMES are in the table; the values are
 * returned by {@link mcpServerEnvironment} for the adapter to put in the child's
 * environment. A stdio `command` and its `args` ARE on the argv, so they are
 * visible in the process list: a credential belongs in `env` or `headers`.
 *
 * **Why names are restricted.** Server names, env keys and header names are
 * written as bare or plain-quoted TOML keys, and the dotted-path parsing of
 * `-c` for quoted keys was never measured, so a name outside `[A-Za-z0-9_-]` is
 * refused instead of escaped.
 *
 * **Refusals name the offender and nothing else** — a server name, an env key
 * or a header name, never a value, a command, an argument or a url — because the
 * message reaches an operator's screen.
 */

import { SessionStartError, type McpServerConnection, type SessionSpec } from './types.ts';

/**
 * Prefix of the refusal of an unusable server list.
 *
 * The identical literal `command.ts` exports under the same name, REDECLARED
 * rather than imported, for the reason the permission prefixes are: the string
 * is part of each adapter's own contract with its callers.
 */
export const MCP_SERVERS_INVALID_PREFIX = 'mcp servers invalid: ';

/** The config override flag; it takes exactly one value. */
export const MCP_CONFIG_FLAG = '-c';

/** The dotted prefix of a server's config path. */
const MCP_SERVERS_KEY = 'mcp_servers';

const NAME_PATTERN = /^[A-Za-z0-9_-]+$/;
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HEADER_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;

type ListedServers = NonNullable<SessionSpec['mcpServers']>;

/** What the servers add to a session. */
export interface RenderedMcpServers {
  /** Two argv elements per server, in listed order. Empty for no servers. */
  readonly args: string[];
  /** Total bytes of {@link RenderedMcpServers.args}. */
  readonly bytes: number;
}

/** Where the value of the `headerIndex`-th header of the `serverIndex`-th server travels. */
export function headerEnvironmentName(serverIndex: number, headerIndex: number): string {
  return `CARTOGRAFO_MCP_${serverIndex}_HEADER_${headerIndex}`;
}

/**
 * A TOML basic string: `JSON.stringify`, with U+007F (which TOML forbids
 * unescaped and JSON leaves alone) written as `\u007f`.
 */
export function tomlString(value: string): string {
  return JSON.stringify(value).replaceAll('\u007f', '\\u007f');
}

function refuse(detail: string): SessionStartError {
  return new SessionStartError(`${MCP_SERVERS_INVALID_PREFIX}${detail}`);
}

function tomlTable(index: number, connection: McpServerConnection): string {
  if (connection.transport === 'stdio') {
    const parts = [
      `command=${tomlString(connection.command)}`,
      `args=[${connection.args.map(tomlString).join(',')}]`,
    ];
    const keys = Object.keys(connection.env);
    if (keys.length > 0) parts.push(`env_vars=[${keys.map(tomlString).join(',')}]`);
    return `{${parts.join(',')}}`;
  }
  const parts = [`url=${tomlString(connection.url)}`];
  const names = Object.keys(connection.headers ?? {});
  if (names.length > 0) {
    const pairs = names.map(
      (header, j) => `${tomlString(header)}=${tomlString(headerEnvironmentName(index, j))}`,
    );
    parts.push(`env_http_headers={${pairs.join(',')}}`);
  }
  return `{${parts.join(',')}}`;
}

/**
 * Validates the list and renders it.
 *
 * @param servers The listed servers; `undefined` or empty renders nothing.
 * @param context The adapter's environment (what `buildCommand` was given), the
 *   spec's overrides and the byte limit of the argv elements.
 * @throws {SessionStartError} With {@link MCP_SERVERS_INVALID_PREFIX}.
 */
export function renderMcpServers(
  servers: ListedServers | undefined,
  context: {
    readonly env: NodeJS.ProcessEnv;
    readonly envOverrides: Readonly<Record<string, string>> | undefined;
    /** The platform's inline limit (`argvInlineLimitBytes`), which bounds the argv bytes. */
    readonly limitBytes: number;
  },
): RenderedMcpServers {
  if (servers === undefined || servers.length === 0) return { args: [], bytes: 0 };

  const names = new Set<string>();
  // A Map, never an object: an env key such as `__proto__` is a legal name.
  const values = new Map<string, string>();
  const claim = (key: string, value: string): void => {
    const known = values.has(key) ? values.get(key) : context.env[key];
    const overridden = context.envOverrides?.[key];
    for (const other of [known, overridden]) {
      if (other !== undefined && other !== value) {
        throw refuse(`the environment variable ${JSON.stringify(key)} is given two different values`);
      }
    }
    values.set(key, value);
  };

  const args: string[] = [];
  servers.forEach(({ name, connection }, index) => {
    if (name.trim() === '') throw refuse('a server has a blank name');
    if (!NAME_PATTERN.test(name)) {
      throw refuse(`the name ${JSON.stringify(name)} must match ${NAME_PATTERN.source}`);
    }
    if (names.has(name)) throw refuse(`the name ${JSON.stringify(name)} is listed more than once`);
    names.add(name);

    if (connection.transport === 'stdio') {
      for (const [key, value] of Object.entries(connection.env)) {
        if (!ENV_KEY_PATTERN.test(key)) {
          throw refuse(
            `server ${JSON.stringify(name)} has an env key ${JSON.stringify(key)} that must match ${ENV_KEY_PATTERN.source}`,
          );
        }
        claim(key, value);
      }
    } else {
      for (const header of Object.keys(connection.headers ?? {})) {
        if (!HEADER_NAME_PATTERN.test(header)) {
          throw refuse(
            `server ${JSON.stringify(name)} has a header name ${JSON.stringify(header)} that must match ${HEADER_NAME_PATTERN.source}`,
          );
        }
      }
    }
    args.push(MCP_CONFIG_FLAG, `${MCP_SERVERS_KEY}.${name}=${tomlTable(index, connection)}`);
  });

  const bytes = args.reduce((sum, element) => sum + Buffer.byteLength(element, 'utf8'), 0);
  const limit = context.limitBytes;
  if (bytes > limit) {
    throw refuse(`the listed servers need ${bytes} bytes of arguments, over the ${limit}-byte limit`);
  }
  return { args, bytes };
}

/**
 * The variables the listed servers need in the child's environment: each stdio
 * env key under its own name, each header value under
 * {@link headerEnvironmentName}. Assumes a list {@link renderMcpServers} accepted.
 */
export function mcpServerEnvironment(servers: ListedServers | undefined): Record<string, string> {
  const entries: Array<[string, string]> = [];
  (servers ?? []).forEach(({ connection }, index) => {
    if (connection.transport === 'stdio') {
      entries.push(...Object.entries(connection.env));
    } else {
      Object.values(connection.headers ?? {}).forEach((value, j) => {
        entries.push([headerEnvironmentName(index, j), value]);
      });
    }
  });
  return Object.fromEntries(entries);
}
