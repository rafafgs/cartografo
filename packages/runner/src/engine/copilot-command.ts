/**
 * Building the command and the environment of the `copilot` CLI (t675).
 *
 * Pure on purpose, symmetric to `codex-command.ts`: no spawn, no state, no
 * clock, no randomness. It is the seam the conformance kit demands ("an adapter
 * that does not expose that seam is an adapter you cannot certify",
 * `docs/formats/engine-adapter.md`), and keeping it side-effect free is what
 * lets the argv be checked by unit test without the CLI and without a login.
 * The engine ref is therefore a PARAMETER: the adapter generates the UUID, and
 * `SessionSpec` is frozen v1, so the id cannot ride on it.
 *
 * Every fact below was measured against `@github/copilot@1.0.95` on 2026-10-12
 * (`npx -y @github/copilot@1.0.95`, binary `copilot`), by `copilot --help`,
 * `copilot help environment` / `permissions` / `providers`, and real headless
 * runs against a local stub provider (BYOK) — the credential-free path, since a
 * run against GitHub's own routing is refused on the founder's account.
 *
 * ## The closed MCP surface (t1972, factory issue #106)
 *
 * A session gets the MCP servers its spec lists and nothing else. `--disable-builtin-mcps`
 * removes only the CLI's own pair (`github-mcp-server`, `githubiq`); everything
 * else the machine attaches by itself reached the session. MEASURED on
 * `@github/copilot@1.0.95`, 2026-12-12, macOS (`npx -y @github/copilot@1.0.95`,
 * a throwaway `COPILOT_HOME` and a loopback stub provider, the observation being
 * the `session.mcp_servers_loaded` frame of `--output-format json`; the full
 * table is `docs/research/t1972-copilot-mcp-closure-measurements.md`, and the
 * rows that decide this design were RE-RUN while implementing):
 *
 * | run                                                          | attached besides the built-in three     |
 * |--------------------------------------------------------------|-----------------------------------------|
 * | operator home (user server, trusted workdir, plugin), offline | `usersrv`, `wsserver` (workspace), `plugsrv` (plugin) |
 * | empty home, offline                                          | nothing                                 |
 * | empty home + `--additional-mcp-config @<file>`               | exactly the listed server               |
 * | trusted home + `--additional-mcp-config`                     | the listed server AND `usersrv`         |
 * | empty home + `COPILOT_ALLOW_ALL=true`                        | `wsserver`: the variable trusts the workdir |
 *
 * Candidates, and why each was kept or rejected:
 *
 * - **A fresh `COPILOT_HOME` per session — KEPT.** It removes the user file, the
 *   installed plugins (`$COPILOT_HOME/installed-plugins`) and the home's trust
 *   list (`config.json`'s `trustedFolders`, which is what lets a workspace
 *   `.mcp.json` attach). The closing mechanism is therefore an ENVIRONMENT
 *   variable and the argv of a spec with no server does not move.
 * - **`--additional-mcp-config @<abs path>` — KEPT, for the listed servers only.**
 *   It AUGMENTS, it does not close (row 4), so alone it is no fix. It takes inline
 *   JSON or `@<path>`; the path form keeps a server's `env` and `headers`
 *   (credentials) off the argv, which `ps` shows.
 * - **`--disable-mcp-server <name>` — REJECTED.** It needs the names, and
 *   `copilot mcp list --json` does not list a workspace server at all, so a
 *   per-name denylist cannot be complete.
 * - **Copying the operator's `config.json` into the home — REJECTED.** It would
 *   copy `trustedFolders` and re-open the workspace.
 * - **`COPILOT_ALLOW_ALL` — already stripped** ({@link FORBIDDEN_VARIABLES}) and
 *   stripped AGAIN by {@link withSessionHome}, after any environment builder.
 * - `trustedFolders` in `settings.json` did nothing, and a `.github/mcp.json`
 *   server never appeared on this version, trusted or not.
 *
 * **The host-policy mask.** On an account whose organization disables
 * third-party servers, EVERY session says `Third-party MCP servers are disabled
 * by your organization's Copilot policy` and names a user server `blocked by
 * policy`, even with an empty home: the policy comes from the account. Such a
 * host cannot tell closed from open. `COPILOT_OFFLINE=true` (which needs a local
 * provider) skips it, which is what the real-system test sets and why it runs a
 * bare-CLI control first and skips when the control cannot show the leak.
 *
 * **Cost of a fresh home:** about 0.4 to 1.2 MB of state per session
 * (`config.json`, `installed-plugins/`, `logs/`, `session-state/`,
 * `session-store.db*`), removed when the session ends. A login the CLI keeps in
 * a file under `~/.copilot` is NOT visible from the fresh home (an environment
 * token and BYOK are; the platform credential store is not part of the home).
 * Skills, agents and hooks were not measured, and the audit says so.
 */

import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { resolveCapabilityPin } from './capability.ts';
import { resolveCopilotPermissions } from './copilot-permission-policy.ts';
import { buildClosedEnvironment } from './environment.ts';
import {
  SessionStartError,
  composeSingleArgument,
  type McpServerConnection,
  type SessionSpec,
} from './types.ts';

/** The headless binary. Headless is a FLAG here (`-p`), not a subcommand. */
export const COPILOT_BINARY = 'copilot';

/**
 * `stdio` of the engine process: stdin on `/dev/null`, stdout and stderr piped.
 *
 * Invariant 6, exactly as for Codex: a piped stdin is a PROMPT SOURCE for this
 * CLI too. Measured: with no `-p`, piped text is the whole prompt (a 300 KB
 * payload arrived byte for byte); with `-p`, stdin is ignored.
 */
export const ENGINE_STDIO = ['ignore', 'pipe', 'pipe'] as const;

/**
 * The variable that names the model a `modelTier: 'trivial'` session runs on.
 *
 * No default beside it, for the reason `codex-command.ts` gives: nothing in
 * this repository establishes which model is the cheap one on a given
 * subscription, and a guessed identifier kills the session on an unknown model.
 * `--model auto` ("lets Copilot route") is NOT a default either: the runner
 * could no longer say which model a session ran on. Unset, the tier is recorded
 * on the job by the control plane and changes nothing here, and the test proves
 * it rather than assuming it.
 */
export const TRIVIAL_MODEL_VARIABLE = 'COPILOT_TRIVIAL_MODEL';

/** What this adapter calls itself in a capability refusal: its `engineName`. */
const COPILOT_ENGINE_NAME = 'copilot';

/**
 * The prefix of its capability variables: `COPILOT_MODEL_GENERAL`,
 * `COPILOT_MODEL_ADVANCED` (t1282). There is NO `COPILOT_EFFORT_*`: no effort
 * flag of `copilot` is known to this repository, and a variable nothing reads
 * would be an operator setting a knob that does nothing.
 */
const CAPABILITY_PREFIX = 'COPILOT';

/**
 * Combined `instructions` + `prompt` byte size past which the composition
 * leaves the argv for stdin, off Windows.
 *
 * The same 64 KiB the other two adapters take, DUPLICATED for the reason their
 * headers record, and counted in bytes (an accented character is two bytes to
 * the kernel and one unit to JavaScript). It is what the kit's C11 asks for: a
 * channel off the argv, because Linux caps one argument at 128 KiB.
 */
export const ARGV_INLINE_LIMIT_POSIX_BYTES = 64 * 1024;

/**
 * The same limit on Windows (t684): `CreateProcess` caps the WHOLE command line
 * at 32,767 UTF-16 units, so a prompt of 30–64 KiB that was inlined made the
 * spawn fail. 12 KiB leaves room for the other flags and the working directory,
 * and it is conservative on purpose: bytes are always at least the unit count.
 */
export const ARGV_INLINE_LIMIT_WIN32_BYTES = 12 * 1024;

/** The inline limit for a platform: Windows is the only one with the low ceiling. */
export function argvInlineLimitBytes(platform: NodeJS.Platform): number {
  return platform === 'win32' ? ARGV_INLINE_LIMIT_WIN32_BYTES : ARGV_INLINE_LIMIT_POSIX_BYTES;
}

/** The inline limit of the platform this process runs on. */
export const ARGV_INLINE_LIMIT_BYTES = argvInlineLimitBytes(process.platform);

/** A command ready for `spawn`, with no shell in between. */
export interface EngineCommand {
  readonly command: string;
  readonly args: string[];
  /**
   * What the adapter writes to the process's stdin, when the composition did
   * not fit in the argv. Absent means stdin stays closed (invariant 6).
   */
  readonly stdin?: string;
  /**
   * The servers the session lists, as the JSON file the CLI reads, relative to
   * the session home (t1972). The adapter writes it, 0600, before the spawn; it
   * is removed with the whole home. Absent for an empty list.
   */
  readonly mcpConfigFile?: { readonly relativePath: string; readonly content: string };
}

/** Prefix of every session home directory, under the temp root (t1972). */
export const COPILOT_SESSION_HOME_PREFIX = 'cartografo-copilot-';

/** The listed servers' file, inside the session home. */
export const MCP_CONFIG_FILE_NAME = 'session-mcp.json';

/** The flag that ADDS servers to the ones the home already holds. */
export const ADDITIONAL_MCP_CONFIG_FLAG = '--additional-mcp-config';

/**
 * Prefix of the refusal of a server list with a repeated or blank name.
 *
 * The identical literal `command.ts` exports, REDECLARED rather than imported,
 * the way `PERMISSION_REFUSAL_PREFIX` is per adapter: it is part of each
 * adapter's own contract with its callers.
 */
export const MCP_SERVERS_INVALID_PREFIX = 'mcp servers invalid: ';

/**
 * The directory one session runs the CLI's configuration in: pure, so the same
 * ref and root always name the same path.
 */
export function sessionHomePath(engineRef: string, root: string = tmpdir()): string {
  return join(root, `${COPILOT_SESSION_HOME_PREFIX}${engineRef}`);
}

/**
 * The environment with the CLI pointed at the session home, and the variable
 * that trusts a working directory removed again.
 *
 * Applied AFTER whatever builder produced the environment, so neither an
 * override, the base environment nor a custom builder can steer the CLI back at
 * an operator's home. A copy: the argument is never mutated.
 */
export function withSessionHome(environment: NodeJS.ProcessEnv, home: string): NodeJS.ProcessEnv {
  const copy: NodeJS.ProcessEnv = { ...environment, COPILOT_HOME: home };
  delete copy.COPILOT_ALLOW_ALL;
  return copy;
}

/**
 * Refuses a server list with a repeated or blank name.
 *
 * Refused, never repaired: a JSON object holding a repeated name would keep one
 * entry and drop the other without a word. The message names the offending name
 * and nothing else — no command, url, env or header value — because it reaches
 * an operator's screen.
 *
 * @throws {SessionStartError} Starting {@link MCP_SERVERS_INVALID_PREFIX}.
 */
export function assertValidMcpServerNames(servers: NonNullable<SessionSpec['mcpServers']>): void {
  const seen = new Set<string>();
  for (const { name } of servers) {
    if (name.trim() === '') {
      throw new SessionStartError(`${MCP_SERVERS_INVALID_PREFIX}a server has a blank name`);
    }
    if (seen.has(name)) {
      throw new SessionStartError(
        `${MCP_SERVERS_INVALID_PREFIX}the name ${JSON.stringify(name)} is listed more than once`,
      );
    }
    seen.add(name);
  }
}

/** One server as `copilot mcp add` writes it; empty env or headers are left out. */
function mcpEntry(connection: McpServerConnection): Record<string, unknown> {
  if (connection.transport === 'stdio') {
    return {
      type: 'local',
      command: connection.command,
      args: [...connection.args],
      ...(Object.keys(connection.env).length === 0 ? {} : { env: { ...connection.env } }),
      tools: ['*'],
    };
  }
  return {
    type: 'http',
    url: connection.url,
    ...(connection.headers === undefined || Object.keys(connection.headers).length === 0
      ? {}
      : { headers: { ...connection.headers } }),
    tools: ['*'],
  };
}

/**
 * The file's content, assembled entry by entry instead of through an object
 * literal, which would reorder a name that looks like an integer and would turn
 * `__proto__` into a prototype instead of a key. The names are already valid.
 */
function renderMcpConfig(servers: NonNullable<SessionSpec['mcpServers']>): string {
  const entries = servers.map(
    ({ name, connection }) => `${JSON.stringify(name)}:${JSON.stringify(mcpEntry(connection))}`,
  );
  return `{"mcpServers":{${entries.join(',')}}}`;
}

/**
 * Variables this adapter refuses to hand the engine, whoever set them.
 *
 * `CARTOGRAFO_TOKEN` (t684): the control plane's own credential. A worker has
 * no use for it and a model-driven session could print it; it is removed from
 * the base environment and from a node's `envOverrides` alike. The engine's own
 * credentials (`COPILOT_GITHUB_TOKEN`, `GH_TOKEN`, `GITHUB_TOKEN`) are not on
 * this list.
 *
 * `COPILOT_ALLOW_ALL` (`copilot help environment`): exactly `true` "additionally
 * trusts the working directory and loads its hooks". The adapter says "no
 * prompts" with the `--allow-all-tools` FLAG and never with this variable,
 * because the variable grants more than the adapter ever asked for: a hook in a
 * repository a node works on would then run.
 */
const FORBIDDEN_VARIABLES = ['COPILOT_ALLOW_ALL', 'CARTOGRAFO_TOKEN'] as const;

/**
 * Assembles the argv of the headless session.
 *
 * ```
 * copilot -p <composed> --output-format json --allow-all-tools --disable-builtin-mcps
 *         --no-custom-instructions --no-ask-user
 *         --log-level none -C <workingDir> --session-id <engineRef>
 *         [--model <m>] [--additional-mcp-config @<session home>/session-mcp.json]
 *         [permission flags]
 * ```
 *
 * - **`-p <text>`** — "Execute a prompt in non-interactive mode (exits after
 *   completion)". The composition is `composeSingleArgument`, the
 *   specification's own function: there is NO system-prompt flag, and the
 *   alternatives (`--agent`, `init`) write files into the repository.
 * - **`--output-format json`** — JSONL, one object per line with a `type`.
 * - **`--allow-all-tools`** — "required for non-interactive mode"; a flag and
 *   never `COPILOT_ALLOW_ALL`.
 * - **`--disable-builtin-mcps`** — otherwise `github-mcp-server` and `githubiq`
 *   load into every session.
 * - **`--no-custom-instructions`** (t684) — the CLI would otherwise load
 *   `AGENTS.md` and the related repository instructions into the session, on top
 *   of the instructions the runner injected from the database.
 * - **`--no-ask-user`** (t684) — otherwise the model is offered the `ask_user`
 *   tool, which blocks a headless session on an answer nobody can give. A
 *   question goes through the `input-request` block instead.
 * - **`--log-level none`** — logs otherwise go to `~/.copilot/logs/`; measured,
 *   the per-process log file is created empty.
 * - **`-C <dir>`** — the working directory, which the CLI's path verification
 *   then treats as the workspace.
 * - **`--session-id <uuid>`** — "set the UUID for a new session". The stream has
 *   NO start frame (the id appears only in the final `result`), so the adapter
 *   chooses the id and reports it the moment the process is up.
 *
 * Two decisions beyond the plain shape, both measured:
 *
 * - **A composition that starts with `-` is joined to the flag, `-p=<text>`.**
 *   `copilot -p "-1 apples"` answers `error: Invalid command format.` and never
 *   opens, while `-p=-1 apples` delivers the text intact. Instructions are
 *   prose somebody else wrote, so a bullet list or a `---` line starting the
 *   text is ordinary. Still ONE argv element carrying the whole composition.
 * - **Past {@link argvInlineLimitBytes} the composition goes to stdin and
 *   `-p` goes away with it**: with no `-p`, piped stdin IS the prompt, and with
 *   `-p` it would be ignored — the two halves are one move. The kit's C11
 *   certifies that some channel off the argv exists.
 *
 * - **`--additional-mcp-config @<file>`** (t1972) — only for a non-empty
 *   `spec.mcpServers`, with the file described by `EngineCommand.mcpConfigFile`.
 *   It does not close the surface by itself (see the header): the session home
 *   the adapter points `COPILOT_HOME` at does. An absent, `undefined` or empty
 *   list leaves the argv byte-identical to what it was before the field.
 *
 * The permission flags come last and are spelled by
 * `copilot-permission-policy.ts`, resolved HERE a second time on the same spec
 * the adapter already asked about, so this function's argv depends on nothing
 * having run first. A refused policy adds nothing: the session was already
 * refused before this ran.
 *
 * @param spec The session being assembled.
 * @param engineRef The UUID the adapter generated for this session.
 * @param env The adapter's own environment ({@link TRIVIAL_MODEL_VARIABLE}, and
 *   `COPILOT_MODEL_<LEVEL>` for a capability).
 * @param platform The platform whose command-line ceiling applies. Default
 *   `process.platform`.
 * @param sessionHomeRoot Where the adapter creates the session home, so the
 *   `@path` value is the one it will write to. Default `os.tmpdir()`.
 * @throws {SessionStartError} For a repeated or blank server name.
 */
export function buildCommand(
  spec: SessionSpec,
  engineRef: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  sessionHomeRoot: string = tmpdir(),
): EngineCommand {
  const model = resolveModel(spec, env);
  const servers = spec.mcpServers ?? [];
  assertValidMcpServerNames(servers);
  const { permissionArgs } = resolveCopilotPermissions(spec.permissions, servers);
  const composed = composeSingleArgument(spec);
  const inline =
    Buffer.byteLength(spec.instructions, 'utf8') + Buffer.byteLength(spec.prompt, 'utf8') <
    argvInlineLimitBytes(platform);

  const prompt = !inline ? [] : composed.startsWith('-') ? [`-p=${composed}`] : ['-p', composed];

  // ONE value, `@<absolute path>`: a server's env and headers are credentials,
  // and an argv is readable through `ps`. A list of 200 servers is as long here
  // as a list of one.
  const mcpArgs =
    servers.length === 0
      ? []
      : [
          ADDITIONAL_MCP_CONFIG_FLAG,
          `@${join(sessionHomePath(engineRef, sessionHomeRoot), MCP_CONFIG_FILE_NAME)}`,
        ];

  const args = [
    ...prompt,
    '--output-format',
    'json',
    '--allow-all-tools',
    '--disable-builtin-mcps',
    '--no-custom-instructions',
    '--no-ask-user',
    '--log-level',
    'none',
    '-C',
    spec.workingDir,
    '--session-id',
    engineRef,
    ...(model === undefined ? [] : ['--model', model]),
    ...mcpArgs,
    ...permissionArgs,
  ];

  return {
    command: COPILOT_BINARY,
    args,
    ...(inline ? {} : { stdin: composed }),
    ...(servers.length === 0
      ? {}
      : { mcpConfigFile: { relativePath: MCP_CONFIG_FILE_NAME, content: renderMcpConfig(servers) } }),
  };
}

/**
 * The model this session pins: the node's own pin, else the capability's, else
 * the tier's override.
 *
 * `spec.model` is what the GRAPH declared for the node and wins entirely — a
 * triage heuristic does not overrule it, and the capability is not consulted.
 * `spec.capability` (t1282) reads `COPILOT_MODEL_<LEVEL>`, never the tier
 * variable, and an unmapped level is REFUSED rather than defaulted. A trivial
 * tier resolves to `undefined` without {@link TRIVIAL_MODEL_VARIABLE}, and a
 * blank value is unset (an empty `--model` would kill the session on a flag
 * nobody typed). No effort is resolved: this CLI has no effort flag known here.
 *
 * @throws {SessionStartError} When the capability's level is unmapped.
 */
function resolveModel(spec: SessionSpec, env: NodeJS.ProcessEnv): string | undefined {
  if (spec.model !== undefined) return spec.model;
  if (spec.capability !== undefined) {
    return resolveCapabilityPin({
      engine: COPILOT_ENGINE_NAME,
      prefix: CAPABILITY_PREFIX,
      level: spec.capability,
      env,
      hasEffort: false,
    }).model;
  }
  if (spec.modelTier !== 'trivial') return undefined;

  const declared = env[TRIVIAL_MODEL_VARIABLE]?.trim();
  return declared ? declared : undefined;
}

/**
 * The names a copilot session gets beyond the toolchain (t2197, FR3).
 *
 * Sign-in (`COPILOT_GITHUB_TOKEN`, `GH_TOKEN`, `GITHUB_TOKEN`, in the CLI's
 * precedence — every name the preflight counts as `authenticated`), the host,
 * the BYOK provider variables, the model and the offline switch. `GH_TOKEN` and
 * `GITHUB_TOKEN` are general GitHub credentials, not Copilot-only ones, and a
 * session can read them: the documentation says so.
 *
 * `COPILOT_HOME` is not listed: {@link withSessionHome} sets it to the
 * session's own directory after any builder, whatever the base holds.
 */
export const COPILOT_SESSION_VARIABLES: readonly string[] = [
  'COPILOT_GITHUB_TOKEN',
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GH_HOST',
  'COPILOT_GH_HOST',
  'COPILOT_PROVIDER_BASE_URL',
  'COPILOT_PROVIDER_TYPE',
  'COPILOT_PROVIDER_API_KEY',
  'COPILOT_PROVIDER_BEARER_TOKEN',
  'COPILOT_MODEL',
  'COPILOT_OFFLINE',
];

/**
 * Environment of the engine process: a CLOSED list read out of the base, then
 * `envOverrides`, then the two settings a node may not change (t2197).
 *
 * It starts from an empty object and copies only the toolchain names,
 * {@link COPILOT_SESSION_VARIABLES}, the operator's `CARTOGRAFO_SESSION_ENV`
 * and the skill's `permissions.env` (`environment.ts`). Then:
 *
 * - `COPILOT_AUTO_UPDATE=false`: the CLI self-updates outside CI, and a runner
 *   must never change engine version in the middle of a wave.
 * - `COPILOT_ALLOW_ALL` and `CARTOGRAFO_TOKEN` removed (see
 *   {@link FORBIDDEN_VARIABLES}), whoever set them.
 *
 * Credential values are copied and never read, compared or logged here.
 *
 * @throws {SessionStartError} When the operator's declaration is invalid.
 */
export function buildEnvironment(
  spec: SessionSpec,
  base: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {
    ...buildClosedEnvironment({ base, platform, engineNames: COPILOT_SESSION_VARIABLES, spec }),
    COPILOT_AUTO_UPDATE: 'false',
  };
  for (const name of FORBIDDEN_VARIABLES) delete environment[name];
  return environment;
}

/** The preflight: `copilot --version` answers without network and spends no quota. */
export function buildProbeCommand(): EngineCommand {
  return { command: COPILOT_BINARY, args: ['--version'] };
}
