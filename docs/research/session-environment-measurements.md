# Session environment measurements (t2197)

Measured on 2026-12-17, macOS (Darwin 27.0.0), Node v26, Claude Code CLI
**2.1.351**. Since t2197, an agent session starts from an empty environment and
receives only a closed list of variable names
(`packages/runner/src/engine/environment.ts`). These measurements answer two
questions about that closure:

1. Does an engine's shell tool load the operator's shell profile files, and
   bring the variables they export back into the session?
2. Does a real `claude-code` session still work, using the host's stored login
   and with nothing declared?

Every measurement printed variable **names** only. No profile file of the
operator's was read or edited: canary files were written to a temporary
`ZDOTDIR`, a temporary `BASH_ENV` file and a temporary `HOME`, and were deleted
afterwards.

## Method

The harness ran outside the repository and built sessions through
`ClaudeCodeAdapter` with its default builders: the real `claude` binary and the
closed `buildEnvironment`. Each canary file exported
`T2197_PROFILE_<FILE>=1`, a name that is on no list, so the closed builder could
not have passed it. The session's prompt asked the model to use its Bash tool
once to run
`env | grep -o '^T2197_PROFILE_[A-Z_]*' | sort; echo shell=$(basename "$SHELL")`
and to reply with the output. A name in the tool result therefore means the
shell tool sourced that file and the export reached the command.

The canary locations reached the session through `envOverrides`, which still win
over the closed list:

- **zsh files:** `ZDOTDIR=<tmp>`, holding `.zshenv`, `.zprofile` and `.zshrc`,
  with the operator's own `SHELL` (zsh) and real `HOME`.
- **bash files:** `HOME=<tmp>`, holding `.profile`, `.bash_profile` and
  `.bashrc`, with `SHELL=/bin/bash`.
- **`BASH_ENV`:** `SHELL=/bin/bash` and `BASH_ENV=<tmp file>`, with the real
  `HOME`.

## Results

| Engine | File | Result | Notes |
|---|---|---|---|
| claude-code 2.1.351 | `.zshenv` | **returned** | `T2197_PROFILE_ZSHENV` appeared in the Bash tool's environment (shell=zsh). zsh reads `.zshenv` for every invocation, and `HOME` is on the toolchain list, so in production the operator's real `~/.zshenv` exports come back. |
| claude-code 2.1.351 | `.zprofile` | not returned | Absent from the same run. |
| claude-code 2.1.351 | `.zshrc` | not returned | Absent from the same run. If Claude Code's shell snapshot reads `.zshrc`, its exports did not reach the command. |
| claude-code 2.1.351 | `.profile` | not measured | Needs a temporary `HOME`. With one, the CLI answered `Not logged in · Please run /login`, even with a throwaway copy of `~/.claude.json`, so no Bash tool ran. The operator's real files must not be edited. |
| claude-code 2.1.351 | `.bash_profile` | not measured | Same reason as `.profile`. |
| claude-code 2.1.351 | `.bashrc` | not measured | Same reason as `.profile`. |
| claude-code 2.1.351 | `BASH_ENV` (extra row) | not returned | With `SHELL=/bin/bash`, the tool ran bash (`shell=bash`), and the `BASH_ENV` file's export was absent. |
| codex | all six files | not measured | The `codex` CLI is not installed on this host. |
| copilot | all six files | not measured | The `copilot` CLI is not installed on this host. |

Reading the table: the closure t2197 builds is the environment the **process**
receives. A shell tool that sources a profile file can put variables back. For
claude-code on zsh, that path is `.zshenv`. That is why every agent engine's
`auditEnvironment()` lists `shell profile files` (and `files under HOME`) in
`notClosed`. Fixing profile loading is out of t2197's scope; the follow-up it
calls for is proposed below.

## A real session with nothing declared

One `claude-code` session ran through `ClaudeCodeAdapter` with
`CARTOGRAFO_SESSION_ENV` unset, no `permissions.env` and no `envOverrides`. The
prompt asked for the single word `READY`.

- Outcome: `completed`, exit 0, about 2 seconds; the result frame said `success`
  with the text `READY`.
- The `system/init` frame reported `apiKeySource: none`: the CLI signed in from
  the host's stored login (on macOS, the login keychain), and needed no variable
  beyond the toolchain list.

No name was found missing, so `CLAUDE_SESSION_VARIABLES` is unchanged from the
FR3 list.

## Not measured, and what would measure it

- **bash files under `HOME`:** a host signed in through an API key
  (`ANTHROPIC_API_KEY` is on the claude-code list) keeps working under a
  temporary `HOME`. So does a host whose login is a file under
  `CLAUDE_CONFIG_DIR`. Either would let the same harness fill the three rows.
- **codex and copilot:** the same harness, with `CodexAdapter` or
  `CopilotAdapter`, on a host where the CLI is installed and signed in.

## Proposed follow-up

Something returned: on claude-code with zsh, whatever the operator's
`~/.zshenv` exports reaches every command the model's Bash tool runs, so a
credential exported there crosses the closure. The follow-up is one ticket,
not decided here, with three parts:

1. **Stop the session's zsh from reading the operator's `.zshenv`.** The
   measurement above already shows the lever: zsh read `.zshenv` from the
   `ZDOTDIR` the session was given, not from `HOME`. The adapter could set
   `ZDOTDIR` to an empty per-session directory. Pointing `SHELL` at bash is a
   weaker alternative: its `BASH_ENV` file was not read here, but its files
   under `HOME` are unmeasured (part 2). Either is a change to what a session
   receives, so it must be measured again on the real CLI, and an operator who
   relies on `~/.zshenv` for the session's toolchain loses it: the upgrade step
   would say so. `/etc/zshenv` is a system file and stays out of reach of both levers.
2. **Fill the rows marked "not measured"**: the three bash files under a
   temporary `HOME` on a host that signs in through `ANTHROPIC_API_KEY` or
   `CLAUDE_CONFIG_DIR`, and codex and copilot on a host where their CLIs are
   installed and signed in.
3. **Until then, the documented advice holds**: keep credentials out of
   `~/.zshenv`, and keep `shell profile files` in every agent audit's
   `notClosed`. `README.md` and `SECURITY.md` say so.
