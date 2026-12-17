/**
 * The closed environment of an agent session (t2197).
 *
 * Before this module, the claude-code, codex and copilot builders spread the
 * runner's whole `process.env` under the session's overrides: every credential
 * the runner held reached the model's shell. In the factory's lab a session
 * inherited a source's credential and the module it generated preferred it
 * over the sample the agent was told to use. A runner started by hand never
 * passes through the factory's code, so the engine is the only place that
 * covers both ways of starting one.
 *
 * So every agent session starts from an EMPTY object and receives only a
 * closed list of names:
 *
 * 1. {@link TOOLCHAIN_VARIABLES} — what a CLI and the tools it runs need to
 *    work at all (search path, home, temp, locale, terminal, proxies, CA
 *    certificates, and the Windows system variables);
 * 2. the engine's own list (sign-in and configuration), exported by each
 *    command module;
 * 3. what the OPERATOR declares in {@link SESSION_ENV_VARIABLE}, read from the
 *    adapter's base environment;
 * 4. what the SKILL declares in its manifest's `permissions.env`, carried to
 *    `SessionSpec.permissions.env`.
 *
 * Then `envOverrides` on top, which still wins, and never
 * {@link CONTROL_PLANE_TOKEN_VARIABLE}.
 *
 * Names are matched exactly — never a prefix, never a pattern — and an absent
 * name contributes no key at all. On `win32`, where the system's own variable
 * names are case-insensitive, a name matches case-insensitively and the base's
 * own spelling of the key is kept.
 *
 * What this is NOT: an operating-system boundary. A session still reads files
 * under `HOME`, an engine's shell tool may source the operator's shell profile,
 * and the engine's own sign-in keys are visible to the session that uses them.
 * {@link AGENT_NOT_CLOSED} names those, and the audit carries them.
 *
 * Pure: no spawn, no file read, no clock. Values are copied, never logged; no
 * message this module builds carries a value.
 */

import { SessionStartError, type EnvironmentAudit, type SessionSpec } from './types.ts';

/**
 * The runner's own variable through which the operator declares names, as a
 * comma-separated list (`CARTOGRAFO_SESSION_ENV=GIT_AUTHOR_NAME,SSH_AUTH_SOCK`).
 *
 * Read from the adapter's base environment by the three agent engines, the
 * same way `CLAUDE_MODEL_<LEVEL>` is: it covers a runner started by hand and
 * one started by `cartografo up`. The variable itself never reaches a session.
 */
export const SESSION_ENV_VARIABLE = 'CARTOGRAFO_SESSION_ENV';

/**
 * The control plane's credential. A worker has no use for it and a
 * model-driven session could print it (t684): it can be neither inherited nor
 * declared, and it is removed from `envOverrides` too.
 */
export const CONTROL_PLANE_TOKEN_VARIABLE = 'CARTOGRAFO_TOKEN';

/** Prefix of every refusal of a session over an invalid declaration. */
export const SESSION_ENVIRONMENT_INVALID_PREFIX = 'session environment invalid: ';

/** What a declared entry has to look like: a variable name, and nothing else. */
export const VARIABLE_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * The names every agent session gets when the runner holds them, whatever the
 * engine (FR2).
 *
 * `SSH_AUTH_SOCK` and the `GIT_*` identity are deliberately NOT here: the
 * first is a credential channel, and neither was asked for. An operator who
 * relied on them declares them in {@link SESSION_ENV_VARIABLE}.
 */
export const TOOLCHAIN_VARIABLES: readonly string[] = [
  'PATH',
  'HOME',
  'TMPDIR',
  'TMP',
  'TEMP',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'LC_MESSAGES',
  'TERM',
  'TZ',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_RUNTIME_DIR',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'all_proxy',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'SystemRoot',
  'SystemDrive',
  'windir',
  'ComSpec',
  'PATHEXT',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'USERNAME',
  'APPDATA',
  'LOCALAPPDATA',
  'ProgramData',
  'ProgramFiles',
  'ProgramFiles(x86)',
  'ProgramW6432',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'OS',
];

/**
 * What the closure of an agent session does not cover, as the audit names it.
 *
 * - `files under HOME`: the spawn environment controls variables, not reads;
 *   `~/.aws/credentials` or a `.netrc` are still files a session can open.
 * - `shell profile files`: an engine's shell tool may source `.zshenv` or
 *   another profile and bring its exports back
 *   (`docs/research/session-environment-measurements.md`).
 * - `engine sign-in keys`: the engine's own credential is on its list so it
 *   can sign in, and the session that uses it can read it.
 */
export const AGENT_NOT_CLOSED: readonly string[] = [
  'files under HOME',
  'shell profile files',
  'engine sign-in keys',
];

/** How the agent engines close the environment, in words, for the audit. */
export const AGENT_MECHANISM =
  'every session starts from an empty environment and receives only the toolchain names, ' +
  `this engine's sign-in and configuration names, the names declared in ${SESSION_ENV_VARIABLE} ` +
  `and in the skill's permissions.env, with envOverrides on top; ${CONTROL_PLANE_TOKEN_VARIABLE} never`;

/**
 * An entry of {@link SESSION_ENV_VARIABLE} that is not a variable name, or that
 * names the control plane's credential.
 *
 * The message names the variable, the entry's 1-based position in the
 * comma-separated text (empty entries count, so the number points at the
 * place the operator wrote it) and, ONLY when the text before `=` is itself a
 * valid name, that name. It never carries anything after `=`, nor an entry
 * that is not a name: either could be a value pasted by mistake.
 */
export class SessionEnvDeclarationError extends Error {
  /** 1-based position of the entry in the comma-separated text. */
  public readonly position: number;
  /** The text before `=`, when it is a valid name; `null` otherwise. */
  public readonly variableName: string | null;

  constructor(position: number, variableName: string | null, why: string) {
    const named = variableName === null ? '' : ` ("${variableName}")`;
    super(`${SESSION_ENV_VARIABLE} entry ${String(position)}${named} ${why}`);
    this.name = 'SessionEnvDeclarationError';
    this.position = position;
    this.variableName = variableName;
  }
}

/** Whether `name` is the control plane's credential, in any case. */
function isControlPlaneToken(name: string): boolean {
  return name.toUpperCase() === CONTROL_PLANE_TOKEN_VARIABLE;
}

/**
 * Why `entry` cannot be declared, or `null` when it can.
 *
 * The control plane's credential is refused in any case, not only in its own
 * spelling: on Windows `cartografo_token` IS that variable, and a name that
 * differs from it only by case has no honest use anywhere.
 */
export function declarationProblem(entry: string): string | null {
  if (!VARIABLE_NAME_PATTERN.test(entry)) {
    return 'is not a variable name: an entry names a variable and never carries a value';
  }
  if (isControlPlaneToken(entry)) {
    return `cannot be declared: ${CONTROL_PLANE_TOKEN_VARIABLE} is the control plane's credential and never reaches a session`;
  }
  return null;
}

/**
 * The names an operator declared, in the order written.
 *
 * Entries are trimmed and empty ones ignored; an invalid entry is REFUSED,
 * never skipped — a declaration that silently lost a name would leave a
 * session failing with a message nobody can trace back to it.
 *
 * @param raw The value of {@link SESSION_ENV_VARIABLE}, or `undefined`.
 * @returns The declared names (duplicates kept; the builder deduplicates).
 * @throws {SessionEnvDeclarationError} On the first invalid entry.
 */
export function parseSessionEnvDeclaration(raw: string | undefined): string[] {
  if (raw === undefined) return [];
  const names: string[] = [];
  const entries = raw.split(',');
  for (const [index, rawEntry] of entries.entries()) {
    const entry = rawEntry.trim();
    if (entry === '') continue;
    const problem = declarationProblem(entry);
    if (problem !== null) {
      const head = entry.split('=')[0]?.trim() ?? '';
      throw new SessionEnvDeclarationError(index + 1, VARIABLE_NAME_PATTERN.test(head) ? head : null, problem);
    }
    names.push(entry);
  }
  return names;
}

/** The operator's declared names, out of the adapter's base environment. */
export function readDeclaredNames(base: NodeJS.ProcessEnv): string[] {
  return parseSessionEnvDeclaration(base[SESSION_ENV_VARIABLE]);
}

/**
 * The startup check of `cartografo-runner`: the one line to print, or `null`.
 *
 * @param env The runner's own environment.
 * @returns The message (no value in it), or `null` when the declaration is valid.
 */
export function sessionEnvDeclarationProblem(env: NodeJS.ProcessEnv): string | null {
  try {
    readDeclaredNames(env);
    return null;
  } catch (error) {
    if (error instanceof SessionEnvDeclarationError) return error.message;
    throw error;
  }
}

/**
 * Refuses a session whose declared names are invalid, before anything exists.
 *
 * Called first thing by the three agent adapters' `startSession`: before a
 * file is written, a home created or a process spawned. Both declarations are
 * checked — the operator's and the skill's (which the registry already
 * validated; this is the second line).
 *
 * @throws {SessionStartError} Starting {@link SESSION_ENVIRONMENT_INVALID_PREFIX}.
 */
export function assertSessionEnvironment(spec: SessionSpec, base: NodeJS.ProcessEnv): void {
  try {
    readDeclaredNames(base);
  } catch (error) {
    if (error instanceof SessionEnvDeclarationError) {
      throw new SessionStartError(`${SESSION_ENVIRONMENT_INVALID_PREFIX}${error.message}`);
    }
    throw error;
  }
  for (const [index, entry] of (spec.permissions?.env ?? []).entries()) {
    const problem = typeof entry === 'string' ? declarationProblem(entry) : 'is not a string';
    if (problem !== null) {
      const named = typeof entry === 'string' && VARIABLE_NAME_PATTERN.test(entry) ? ` ("${entry}")` : '';
      throw new SessionStartError(
        `${SESSION_ENVIRONMENT_INVALID_PREFIX}permissions.env entry ${String(index + 1)}${named} ${problem}`,
      );
    }
  }
}

/** Sorted, without duplicates: the order an audit reports names in. */
function sortedUnique(names: Iterable<string>): string[] {
  return [...new Set(names)].sort();
}

/** What the builder takes. */
export interface ClosedEnvironmentOptions {
  /** The adapter's base environment (the runner's own, by default). */
  readonly base: NodeJS.ProcessEnv;
  /** Matching is case-insensitive on `win32` only. */
  readonly platform: NodeJS.Platform;
  /** The engine's own list. */
  readonly engineNames: readonly string[];
  /** The session being assembled: `permissions.env` and `envOverrides`. */
  readonly spec: SessionSpec;
  /**
   * Values layered between the inherited part and the overrides, left exactly
   * as given: codex's listed MCP servers (`mcpServerEnvironment`).
   */
  readonly between?: Readonly<Record<string, string>>;
}

/**
 * The environment of one agent session, whole.
 *
 * @throws {SessionStartError} When the operator's declaration is invalid (the
 *   adapter checks it before this runs; the builder refuses on its own too, so
 *   it can never quietly widen or narrow).
 */
export function buildClosedEnvironment(options: ClosedEnvironmentOptions): NodeJS.ProcessEnv {
  const { base, platform, engineNames, spec } = options;
  assertSessionEnvironment(spec, base);

  const caseless = platform === 'win32';
  const fold = (name: string): string => (caseless ? name.toUpperCase() : name);

  const allowed = new Set<string>();
  for (const name of TOOLCHAIN_VARIABLES) allowed.add(fold(name));
  for (const name of engineNames) allowed.add(fold(name));
  for (const name of readDeclaredNames(base)) allowed.add(fold(name));
  for (const name of spec.permissions?.env ?? []) allowed.add(fold(name));
  allowed.delete(fold(SESSION_ENV_VARIABLE));
  allowed.delete(fold(CONTROL_PLANE_TOKEN_VARIABLE));

  // Starts EMPTY. Iterating the base and not the list is what keeps the base's
  // own spelling of a key on win32; an absent name never becomes a key.
  const environment: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) continue;
    if (isControlPlaneToken(key) && (caseless || key === CONTROL_PLANE_TOKEN_VARIABLE)) continue;
    if (allowed.has(fold(key))) environment[key] = value;
  }

  const overrides: Record<string, string> = { ...spec.envOverrides };
  for (const key of Object.keys(overrides)) {
    if (key === CONTROL_PLANE_TOKEN_VARIABLE || (caseless && isControlPlaneToken(key))) delete overrides[key];
  }

  return { ...environment, ...options.between, ...overrides };
}

/**
 * The static audit of an agent engine's closure: names only, never a value.
 *
 * `passed` is the built-in list (toolchain plus the engine's own), `declared`
 * the operator's names; both sorted and without duplicates.
 *
 * @throws {SessionStartError} When the operator's declaration is invalid: an
 *   audit that cannot say what it would pass does not claim anything.
 */
export function auditAgentEnvironment(
  engine: string,
  engineNames: readonly string[],
  base: NodeJS.ProcessEnv,
): EnvironmentAudit {
  let declared: string[];
  try {
    declared = readDeclaredNames(base);
  } catch (error) {
    if (error instanceof SessionEnvDeclarationError) {
      throw new SessionStartError(`${SESSION_ENVIRONMENT_INVALID_PREFIX}${error.message}`);
    }
    throw error;
  }
  return {
    engine,
    closed: true,
    mechanism: AGENT_MECHANISM,
    passed: sortedUnique([...TOOLCHAIN_VARIABLES, ...engineNames]),
    declared: sortedUnique(declared),
    notClosed: [...AGENT_NOT_CLOSED],
    reason: null,
  };
}
