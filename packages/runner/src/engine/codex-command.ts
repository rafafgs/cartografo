/**
 * Building the command and the environment of the `codex` CLI.
 *
 * Pure on purpose, symmetric to `command.ts`: no spawn, no state, no clock. It
 * is the seam the conformance kit demands ("an adapter that does not expose that
 * seam is an adapter you cannot certify",
 * `docs/formats/engine-adapter.md:363-366`), and keeping it side-effect free is
 * what lets the argv be checked by unit test without a real CLI and without
 * authentication.
 *
 * All of the adapter's engine vocabulary lives here: the binary name, the
 * subcommand and the flags. None of it crosses the boundary upwards (boundary 1
 * of the specification).
 *
 * The one interesting difference from the first adapter is the injection of the
 * instructions, and it is a difference the specification predicted and priced:
 * `codex exec` has NO system-prompt flag (`engine-adapter.md:122, 405`). Of the
 * three paths the document lists, this module takes the one the document itself
 * exports a function for.
 *
 * **The MCP surface is closed by `--ignore-user-config` (t1971, factory issue
 * #106).** Measured on 2026-12-12 against codex-cli 0.147.0 on a host that was
 * NOT logged in, with a throwaway `CODEX_HOME` and stdio servers whose command
 * appends to a marker file (`codex exec --json --skip-git-repo-check -C <dir>
 * <flags> -- hi`, stdin on `/dev/null`). The servers are spawned BEFORE the 401
 * on the model call, so no login and no model turn is needed to see what is
 * attached:
 *
 * | # | Flags | Result |
 * |---|-------|--------|
 * | 1 | none, the user `config.toml` has one server | the server is spawned |
 * | 2 | `-c 'mcp_servers={}'` | the server is STILL spawned: an override MERGES into the table, it does not replace it (`codex mcp list --json -c 'mcp_servers={}'` still lists it; `-c mcp_servers.<name>.enabled=false` disables one named entry only) |
 * | 3 | `--ignore-user-config` | the server is NOT spawned |
 * | 4 | a project `.codex/config.toml` with a server, the project trusted by an entry in the user config | no flag: spawned. `-c 'mcp_servers={}'`: spawned. `--ignore-user-config`: NOT spawned (the trust entry goes with the user config). An untrusted project is not read at all |
 * | 5 | `--ignore-user-config -c 'mcp_servers.listed={command="node",args=[...],env_vars=["TOK"]}'`, `TOK` only in the process environment | exactly that server is attached and it saw the value of `TOK`; the value never appeared on the argv |
 * | 6 | `--ignore-user-config -c 'mcp_servers.web={url="http://127.0.0.1:<port>/mcp",env_http_headers={"X-Api"="HDR_VAL"},bearer_token_env_var="BEARER_VAL"}'` | a local HTTP server received `X-Api` with the value of `HDR_VAL` and `Authorization: Bearer <BEARER_VAL>`; the values were only in the process environment |
 * | 7 | what `--ignore-user-config` drops | with `model` and `model_provider` plus a `[model_providers.*]` pointing at a local endpoint in `config.toml`: without the flag the session used that model and hit that endpoint (20 requests); with the flag, 0 hits, the requests went to `api.openai.com/v1/responses`. The operator's custom provider and default model are NOT carried over. The product pins its model with `-m`, the effort with `-c` and the sandbox with `-s`, all CLI layers, and reads `CODEX_MODEL_*` from the adapter's own environment, so none of those depends on the file |
 * | 8 | where the flag exists | `--ignore-user-config` is an option of `codex exec` and `codex review` only; `codex mcp list` and the root command reject it, so discovery (`codex mcp list --json`) cannot run with it |
 * | 9 | NOT measured | whether account-level apps and connectors (feature `apps`, stable and on by default) and installed plugins attach on a logged-in host. The audit names them as not closed instead of claiming them. `--ignore-user-config` keeps `auth` from `CODEX_HOME` according to `codex exec --help`; that could not be exercised on a logged-out host |
 *
 * Row 2 is why the narrower flag does not exist; rows 3-4 are why this one
 * does; rows 5-6 are how a listed server is attached on top of it
 * (`codex-mcp-config.ts`), with credentials carried by environment variable
 * NAMES. Measured too (t1971, AT15): a header named `Authorization` travels
 * through `env_http_headers` like any other, with the whole value as given
 * (`Bearer <token>`), so no `bearer_token_env_var` special case exists.
 */

import { resolveCapabilityPin } from './capability.ts';
import { mcpServerEnvironment, renderMcpServers } from './codex-mcp-config.ts';
import { buildClosedEnvironment } from './environment.ts';
import { resolveCodexPermissions } from './codex-permission-policy.ts';
import { composeSingleArgument, type SessionSpec } from './types.ts';

/** The headless binary. */
export const CODEX_BINARY = 'codex';

/**
 * The headless subcommand: "Run Codex non-interactively".
 *
 * A dedicated subcommand instead of a flag is why this CLI was picked over the
 * Gemini one for the second adapter — "a smaller and more stable flag surface
 * for an adapter" (`engine-adapter.md:392-396`).
 */
export const CODEX_SUBCOMMAND = 'exec';

/**
 * `stdio` of the engine process: stdin on `/dev/null`, stdout and stderr piped.
 *
 * Invariant 6 of the specification, and this is the engine that produced it:
 * running `codex exec` with a non-TTY stdin printed `Reading additional input
 * from stdin...` before starting, and `codex exec --help` confirms that "if
 * stdin is piped and a prompt is also provided, stdin is appended as a
 * `<stdin>` block". An open pipe nobody writes to leaves the engine waiting for
 * EOF forever — "the timeout does fire, but the cost is a whole session lost to
 * a library default" (`engine-adapter.md:436-445`).
 */
export const ENGINE_STDIO = ['ignore', 'pipe', 'pipe'] as const;

/**
 * The flag that pins the model of one session.
 *
 * The short form, because it is the one `codex exec --help` documents first:
 * `-m, --model <MODEL>` — "Model the agent should use". Measured against
 * codex-cli 0.147.0, the same version the specification's feasibility review
 * cites.
 */
export const MODEL_FLAG = '-m';

/**
 * The config override that sets the reasoning effort of one session (t1282).
 *
 * `codex exec` has no effort flag of its own; the way in is its generic
 * `-c, --config <key=value>` ("Override a configuration value that would
 * otherwise be loaded from `~/.codex/config.toml`... The `value` portion is
 * parsed as TOML"), and the key is `model_reasoning_effort`. Measured against
 * codex-cli 0.147.0: `codex exec --help` documents `-c`, and the binary's own
 * config schema lists `model_reasoning_effort`. Two argv elements — `-c`, then
 * `model_reasoning_effort="<value>"` — with the value quoted so TOML reads a
 * string. Passed through untouched: the CLI refuses an effort it does not know.
 */
export const EFFORT_CONFIG_FLAG = '-c';
export const EFFORT_CONFIG_KEY = 'model_reasoning_effort';

/**
 * The flag that closes the MCP surface of a session (t1971, factory issue #106).
 *
 * `codex exec --ignore-user-config`: "do not load `$CODEX_HOME/config.toml`".
 * It goes on EVERY session, with or without servers, permissions or model: a
 * conditional would be a path where the operator's own `mcp_servers` reach a
 * session whose skill never asked for them. See the measurements in the header.
 */
export const IGNORE_USER_CONFIG_FLAG = '--ignore-user-config';

/** What this adapter calls itself in a capability refusal: its `engineName`. */
const CODEX_ENGINE_NAME = 'codex';

/** The prefix of its capability variables: `CODEX_MODEL_GENERAL`, `CODEX_EFFORT_ADVANCED`, ... */
const CAPABILITY_PREFIX = 'CODEX';

/**
 * The variable that names the model a `modelTier: 'trivial'` session runs on.
 *
 * **And there is deliberately no default beside it**, which is where this
 * adapter parts company with the first one. `command.ts` can answer "what does
 * trivial cost here" with `claude-haiku-4-5` because that is a fact about a
 * CLI somebody measured; nothing in this repository establishes which OpenAI
 * model is the cheap one, and a guessed identifier does not fail politely — it
 * reaches the CLI and kills the session on an unknown model.
 *
 * So the tier is still RECORDED on the job by the control plane, and this
 * adapter simply makes no argv change until an operator names the model here.
 * That is a gap, it is written down as one, and `codex-command.test.ts` proves
 * it rather than assuming it — the same honesty `origin: 'catalog'` carries in
 * `listModels()`, and the opposite of a no-op dressed up as success.
 */
export const TRIVIAL_MODEL_VARIABLE = 'CODEX_TRIVIAL_MODEL';

/**
 * End-of-options marker, immediately before the trailing composed positional.
 *
 * Measured against `codex-cli 0.147.0`: `codex exec "-1 apples"` answers
 * `error: unexpected argument '-1' found` and never opens; the same call with
 * `--` before the positional succeeds. The composition starts with the node's
 * instructions, which are prose somebody else wrote — a bullet list is enough.
 */
const END_OF_OPTIONS = '--';

/**
 * Combined `instructions` + `prompt` byte size past which the composition
 * leaves the argv.
 *
 * The same 64 KiB the first adapter takes, and DUPLICATED rather than shared,
 * which is this pair of modules' standing precedent (`codex-adapter.ts:12-17`):
 * with two adapters there is still no evidence of what the shared abstraction
 * should look like, and the number is a margin against an operating-system
 * ceiling, not a contract between the two files. It bites harder here than
 * there — this engine has no system-prompt flag, so the two fields travel
 * composed in ONE argv element, and that element is what meets Linux's 128 KiB
 * `MAX_ARG_STRLEN` first.
 *
 * Bytes and never `.length`, for the reason `command.ts` records: the content
 * is Portuguese, and an accented character is two bytes to the kernel and one
 * unit to JavaScript.
 */
export const ARGV_INLINE_LIMIT_POSIX_BYTES = 64 * 1024;

/**
 * The same limit on Windows (t957): `CreateProcess` caps the WHOLE command line
 * at 32,767 UTF-16 units, so a composition of 30–64 KiB that was inlined made
 * the spawn fail with `ENAMETOOLONG`. 12 KiB leaves room for the other flags
 * and the working directory, and it is conservative on purpose: bytes are
 * always at least the unit count. It bites here too — the whole composition is
 * ONE argv element.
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
   * not fit in the argv. Absent means stdin stays closed, which is invariant
   * 6's default and what every session below the limit gets.
   */
  readonly stdin?: string;
}

/**
 * Assembles the argv of the headless session.
 *
 * Three decisions worth reading before editing:
 *
 * - **`--skip-git-repo-check` goes unconditionally.** The kit's workdirs are
 *   not git repositories (`conformance-kit.ts:148-161` initializes none) and
 *   the flag is harmless against a real worktree. One code path, not two — a
 *   conditional would be a branch nothing in CI ever exercises.
 * - **`--ignore-user-config` goes unconditionally, right after
 *   `--skip-git-repo-check`** (t1971). It is the only measured way to keep the
 *   operator's `mcp_servers` (and a trusted project's) out of a session; the
 *   listed servers are then attached with `-c mcp_servers.<name>=<table>`
 *   overrides and their secrets travel in the environment, never the argv
 *   ({@link buildEnvironment}). Its price is that the operator's default
 *   `model` and custom `model_provider` are not read either: set the model with
 *   `CODEX_MODEL_*`.
 * - **The composition is `composeSingleArgument`, the specification's own
 *   function** for "engine with no native system prompt: the adapter
 *   concatenates internally" (`engine-adapter.md:129-136`). Rewriting the
 *   concatenation here would satisfy the same assertion while quietly forking
 *   the format; using the document's function makes the normative rule hold by
 *   construction. The other two paths the document lists were weighed and left:
 *   an ephemeral `AGENTS.md` risks colliding with a real one in the target
 *   repository, and `-c base_instructions=…` depends on a configuration key
 *   whose full effect was never measured against the binary.
 * - **The composed argument is the LAST positional, never stdin — while it
 *   fits.** Coherent with stdin closed, and it is what dodges the `<stdin>`
 *   block the CLI would otherwise append. `-m` (t166) therefore goes BEFORE it,
 *   like every other flag: a flag after the positional would either be read as
 *   part of the prompt or move the prompt out of last place, and one of those
 *   two is always true.
 *
 *   Past {@link argvInlineLimitBytes} (by platform) it goes to stdin instead, and the
 *   positional goes away WITH it (t203). The two halves are one move, not two:
 *   `codex exec --help` says stdin is appended as a `<stdin>` block "if stdin
 *   is piped **and a prompt is also provided**", so keeping both would deliver
 *   the content twice, one of them wrapped in a marker nobody asked for.
 *   Omitting the positional entirely was measured reading the prompt clean,
 *   with no artifact — which is exactly the shape the same help documents for
 *   `-`. The composition is still `composeSingleArgument`, byte for byte; only
 *   its destination changed.
 * - **The sandbox flags come from the declared policy, resolved HERE** (t195).
 *   The classification is `codex-permission-policy.ts`'s business and the
 *   spelling is this module's; `resolveCodexPermissions` is called a second
 *   time, on the same spec the adapter already asked about, exactly as
 *   `command.ts` does with `resolvePermissions`. Threading the decision in from
 *   the adapter would make this function's argv depend on a caller having run
 *   something first, and it is the one thing keeping it pure. A refused policy
 *   adds nothing here — the session was already refused before this ran.
 */
export function buildCommand(
  spec: SessionSpec,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): EngineCommand {
  const { model, effort } = resolveModelAndEffort(spec, env);
  const { sandboxArgs } = resolveCodexPermissions(spec.permissions, spec.mcpServers);
  const composed = composeSingleArgument(spec);
  const servers = renderMcpServers(spec.mcpServers, {
    env,
    envOverrides: spec.envOverrides,
    limitBytes: argvInlineLimitBytes(platform),
  });
  // The servers' elements ride the argv whatever happens to the composition,
  // so their bytes are part of what the platform's ceiling has to hold.
  const inline =
    Buffer.byteLength(spec.instructions, 'utf8') +
      Buffer.byteLength(spec.prompt, 'utf8') +
      servers.bytes <
    argvInlineLimitBytes(platform);

  const args = [
    CODEX_SUBCOMMAND,
    '--json',
    '--skip-git-repo-check',
    // Always, right after the flag it sits beside: nothing the operator keeps in
    // `$CODEX_HOME/config.toml` (or in a trusted project that file vouches for)
    // reaches a session the product did not configure itself.
    IGNORE_USER_CONFIG_FLAG,
    // Before `-C`: the tier and its override configure the sandbox the
    // working root will live inside, and reading the argv in that order is
    // how a person checks it against `codex exec --help`. Absent policy,
    // absent flags — the argv of a spec that declares nothing is the one it
    // had before this field was ever read.
    ...sandboxArgs,
    '-C',
    spec.workingDir,
    // Absent model and no trivial model to fall back on, absent flag: the CLI
    // resolves its own default, and the argv is what it was before either
    // field existed. Exactly one flag, whatever the two say.
    ...(model === undefined ? [] : [MODEL_FLAG, model]),
    // Only a capability brings an effort, right after the model it belongs to.
    ...(effort === undefined ? [] : [EFFORT_CONFIG_FLAG, `${EFFORT_CONFIG_KEY}="${effort}"`]),
    // The listed servers: one `-c` pair each, and `-c` takes exactly one value,
    // so nothing before `--` is swallowed.
    ...servers.args,
    // Above the limit the two go away together, and the marker goes with the
    // positional it guards: there is nothing left after it to be misread.
    ...(inline ? [END_OF_OPTIONS, composed] : []),
  ];

  return inline ? { command: CODEX_BINARY, args } : { command: CODEX_BINARY, args, stdin: composed };
}

/**
 * The model and effort this session pins, out of the node's own id, its
 * capability and the work's tier (t1282).
 *
 * Same precedence as the first adapter's, for the same reason: `spec.model` is
 * what the GRAPH declared for this node (t166) and wins entirely — no effort,
 * no refusal; then `spec.capability`, the neutral level, which reads
 * `CODEX_MODEL_<LEVEL>` and `CODEX_EFFORT_<LEVEL>` and never the tier variable;
 * then `modelTier` (t175), which a triage heuristic must not let overrule a
 * decision somebody wrote into a graph document — quite apart from two `-m`
 * flags in one argv being a broken command.
 *
 * The difference from `command.ts` on the tier is the documented gap: with no
 * `CODEX_TRIVIAL_MODEL` there is nothing honest to return, so a trivial tier
 * resolves to `undefined` and this adapter changes nothing. A capability does
 * NOT get that softness: an unmapped level is refused, before the spawn.
 *
 * @param spec The session being assembled.
 * @param env The adapter's own environment.
 * @returns The model id to pin and the effort, each `undefined` when not asked.
 * @throws {SessionStartError} When the capability's level is unmapped.
 */
function resolveModelAndEffort(
  spec: SessionSpec,
  env: NodeJS.ProcessEnv,
): { model: string | undefined; effort: string | undefined } {
  if (spec.model !== undefined) return { model: spec.model, effort: undefined };
  if (spec.capability !== undefined) {
    const pinned = resolveCapabilityPin({
      engine: CODEX_ENGINE_NAME,
      prefix: CAPABILITY_PREFIX,
      level: spec.capability,
      env,
      hasEffort: true,
    });
    return { model: pinned.model, effort: pinned.effort };
  }
  if (spec.modelTier !== 'trivial') return { model: undefined, effort: undefined };

  // Blank is unset: an empty `-m` would kill the session on a flag nobody typed.
  const declared = env[TRIVIAL_MODEL_VARIABLE]?.trim();
  return { model: declared ? declared : undefined, effort: undefined };
}

/**
 * The names a codex session gets beyond the toolchain (t2197, FR3).
 *
 * Sign-in (`CODEX_API_KEY`, `OPENAI_API_KEY`, `CODEX_ACCESS_TOKEN` — every name
 * the preflight counts as `authenticated`), `CODEX_HOME` (where a stored login
 * lives, and which `--ignore-user-config` keeps `auth` from), the endpoint and
 * account selection, and the CA certificate the CLI reads.
 */
export const CODEX_SESSION_VARIABLES: readonly string[] = [
  'CODEX_API_KEY',
  'OPENAI_API_KEY',
  'CODEX_ACCESS_TOKEN',
  'CODEX_HOME',
  'OPENAI_BASE_URL',
  'OPENAI_ORGANIZATION',
  'OPENAI_PROJECT',
  'CODEX_CA_CERTIFICATE',
];

/**
 * Environment of the engine process: a CLOSED list read out of the base, the
 * listed MCP servers' values, then `envOverrides` (t2197).
 *
 * It starts from an empty object and copies only the toolchain names,
 * {@link CODEX_SESSION_VARIABLES}, the operator's `CARTOGRAFO_SESSION_ENV` and
 * the skill's `permissions.env` (`environment.ts`). `envOverrides` is still
 * opaque and still wins; `CARTOGRAFO_TOKEN` is removed from the inherited part
 * and from the overrides.
 *
 * The listed servers' values (t1971) sit between the two, as given: a stdio key
 * is forwarded by codex under its own name, a header value is read from
 * `CARTOGRAFO_MCP_<i>_HEADER_<j>`. `buildCommand` already refused a key the
 * other layers disagree about, so the order only matters for equal values.
 *
 * @throws {SessionStartError} When the operator's declaration is invalid.
 */
export function buildEnvironment(
  spec: SessionSpec,
  base: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  return buildClosedEnvironment({
    base,
    platform,
    engineNames: CODEX_SESSION_VARIABLES,
    spec,
    between: mcpServerEnvironment(spec.mcpServers),
  });
}
