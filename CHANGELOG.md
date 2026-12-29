# Changelog

All notable changes to `cartografo` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/).

`cartografo@0.0.1` (2026-09-05) was a name-reserving placeholder published by
hand from a throwaway manifest, outside this file's scope — not a tracked
release.

## [Unreleased]

### Added

- A node can declare that its report replaces its earlier one. With
  `contract.replaces_earlier_report: true` beside `produces`, a key the node's
  skill declares and a new report leaves out is removed from the bucket, instead
  of keeping the value of an earlier session. `GET /v1/jobs/:id/context` and
  `GET /v1/jobs/:id/conversation` both follow it. A declaration that could not
  replace anything is a `422` at registration, and so is a later node that
  requires a key the opted-in node may leave out. Additive: no migration, and a
  graph that does not use the field behaves as before.

- A block for uncommitted work names what was dirty and what the session
  committed. The `data` of `uncommitted_work` gains `uncommitted` (up to 20
  `{status, path}` entries, tracked files first), `uncommitted_total` and
  `session_commits`, each `null` when unknown. Untracked files are now listed
  one by one, and a repository with `status.showUntrackedFiles=no` no longer has
  a tree holding only untracked files removed: it is retained. Additive: no
  migration, and events already logged stay valid.

- An answered question comes back to the graph with what its asker gave to
  identify it. Each item of `input.perguntas_respondidas` (from
  `GET /v1/jobs/:id/context`) now has five keys: `id`, `pergunta`, `resposta`
  and, new, `kind` and `context` — the request's own, the `context` returned as
  the stored string, unchanged, and `null` when none was given. Additive: no
  migration, no manifest or graph version changes, and the always-available
  input paths do not move. The `context` is visible to later nodes of the same
  job and in the prompt of any manifest that interpolates the list.

- Every block says what kind it is. `POST /v1/jobs/:id/blocks` accepts an
  optional `code` (a closed list of 26; absent is `unclassified`) and an
  optional `data` object; `job.blocked` records both, and every job read returns
  them as `block_code` and `block_data` (new migration `0041`). Every block the
  control plane and the runner raise carries its code and the data that explains
  it; `specs/events/taxonomy.md` tables them. A job blocked before the upgrade
  reads a `null` code.

- A session the runner can no longer finish normally is closed anyway: when a
  tick throws after the engine ended (an artifact upload, the decode of the
  session text, the release), the runner closes the session once as `failed`
  with the error text, instead of leaving it `open` forever. The original error
  still propagates, and the streak guard counts the closure.
  `PATCH /v1/sessions/:id/finish` accepts an optional `error` (1 to 8000
  characters), recorded only in `session.finished`'s `data.error` (`null` when
  absent; no column, no migration).
- `GET /v1/sessions/:id/events`: every event whose entity is that session,
  oldest first, project-scoped like every read. Unlike the job's timeline it
  carries `session.finished`.
- `cartografo job <id>` prints an indented `error:` line under each session
  closed with an error.
- `scripts/close-stuck-sessions.mjs`: closes sessions already left open, through
  the API only. Dry run by default; `--yes` writes. Stop the runner first.

- The lease grant bounds abandoned attempts: a job whose sessions on the current
  node keep being left `open` with no lease (a runner that throws after the
  session, before closing it) is blocked at the graph's
  `max_consecutive_failures` (default 3), with a reason naming the node, the
  count and the last session, and `POST /v1/leases` answers
  `{lease: null, reason: 'retry_cap_reached'}`. Below the cap the attempts are
  spaced with a doubling backoff, answered
  `{lease: null, reason: 'retry_backoff', retry_after}`: base
  `CARTOGRAFO_RETRY_BACKOFF_SECONDS` (default 60, `0` turns it off), capped at
  one hour. An unblock restarts the count. The runner treats both reasons as
  "try the next candidate".
- A neutral `capability` (`general` or `advanced`) on a graph and on a node: the
  graph says how capable a model it needs and names no engine, model or effort.
  The runner resolves it per engine from its own environment:
  `<PREFIX>_MODEL_<LEVEL>` (`CLAUDE_`, `CODEX_`, `COPILOT_`; `GENERAL`,
  `ADVANCED`) and, for claude-code (`--effort`) and codex
  (`-c model_reasoning_effort=...`), an optional `<PREFIX>_EFFORT_<LEVEL>`.
  Precedence is `model`, then `capability`, then the job's tier; there is no
  default model, so a level the installation has not mapped is refused before the
  session opens (`capability unmapped: <engine> <level>`) and blocks the job on
  the first occurrence. Refused on `shell` and `subgraph` nodes. The session
  records the capability it was asked for (`session.capability`, new migration
  `0039`); a graph that declares none runs exactly as before. The Claude Code
  catalogue also lists `claude-sonnet-5-5` and `claude-opus-5-5`.
- `cartografo-runner --projects <id,...>` and `--all-projects`: one runner
  process serves several projects, round-robin by project id, each session in
  its own project's repository and worktrees root, on its own project's engine,
  all read from that project's settings. `--all-projects` re-lists the projects
  before each pass, so a project created later is served with no restart. A
  project whose settings cannot be used is skipped with one line and re-read
  every 30 seconds. Both flags refuse `--project` and the four path flags; still
  one session at a time, one probe per runner (the lowest served project's
  workspace).
- `cartografo-runner prune --project <id>`: reads each job inside that project,
  so a project other than the default one can be pruned. Without it the read is
  unchanged.
- `cartografo graph propose <bundle dir>`: checks the bundle, registers its skill
  manifests (idempotently) and then proposes the new graph version, so one
  command upgrades an installed bundle. It prints a `skills` line, and an
  unchanged graph still registers a missing manifest. `--dry-run` registers
  nothing. `import` on a class that already exists now names this command.
- `{{input_file.<path>}}` in a shell skill's `command.argv` and `instructions`:
  it resolves to the absolute path of a file holding the value, so a whole JSON
  document no longer has to travel as one argument. The files live in
  `<worktrees-root>/.input-files/job-<id>/<16 hex>/`, outside the worktree, and
  are removed on every exit of the dispatch. `{{input.<path>}}` renders as before.
- A shell skill whose command line the platform cannot spawn — more than 32,000
  UTF-16 units in all on Windows, or an argument over 131,072 bytes elsewhere —
  is now refused before a worktree is cut or a process is started, and the job
  is blocked with a reason naming the `argv` element and the placeholder to
  switch to `{{input_file.<path>}}`.

### Changed

- **Behaviour change — agent sessions no longer inherit the runner's
  environment.** A claude-code, codex or copilot session (including the
  surveyor's, the intake's and the synthesizer's) now starts from an empty
  environment. It receives only a closed list: the toolchain names (`PATH`,
  `HOME`, locale, proxy, ...), the engine's own sign-in names, the names the
  operator lists in the new `CARTOGRAFO_SESSION_ENV`, and the skill's new
  optional `permissions.env`, with `envOverrides` on top. `CARTOGRAFO_TOKEN` never
  passes. **Upgrade step:** anything a session relied on inheriting must now be
  declared in `CARTOGRAFO_SESSION_ENV` or `permissions.env`, including the git
  identity variables (`GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL`,
  `GIT_COMMITTER_NAME`, `GIT_COMMITTER_EMAIL`), `SSH_AUTH_SOCK` and cloud
  credentials (`AWS_*`, Google, Azure). An invalid `CARTOGRAFO_SESSION_ENV` makes
  `cartografo-runner` exit 2 at startup. The runner probe gains
  `session_environment` (migration 0043), and the conformance kit gains C13
  (closed environment), which cannot be skipped. The closure is not an
  operating-system boundary: see `docs/formats/engine-adapter.md`, "The closed
  session environment".
- The block reason of a pending question is now English: `awaiting the answer to
  input request <id>`. A consumer that matched the old Portuguese sentence
  should read `block_code: input_request_pending` instead.

### Removed

- The screen: the `cartografo-screen` command and the `@cartografo/screen`
  package (D27).
- The `--no-screen` and `--no-browser` flags of `cartografo up`, which now
  starts the control plane and a local runner; `--no-runner` is its one flag
  (D27).
- The screen's container — the `screen` service in `compose.yml` and port
  `4318` in the `Dockerfile` — and its three environment variables,
  `CARTOGRAFO_SCREEN_HOST`, `CARTOGRAFO_SCREEN_PORT` and
  `CARTOGRAFO_SCREEN_TOKEN` (D27).
- `docs/spec/design-system.md` and the four screen specifications
  (`docs/spec/screen.md`, `screen-proposal-inbox.md`, `screen-graph-editor.md`,
  `screen-interview.md`), superseded by `docs/spec/cli.md` and
  `docs/spec/mcp-server.md` (D27).

### Fixed

- Confirming an intake draft over a class whose current version is not `checked`
  answers `409 graph_version_unchecked` or
  `409 graph_version_contracts_failed`, with the same body as `POST /v1/jobs`,
  instead of `500 internal_error`. Nothing is created and the draft stays
  `pending`.

- Intake works outside project 1. `POST /v1/intake` and the confirmation look
  the draft's class and version up in the draft's own project, not in the default
  one, and a `404 unknown_graph` now carries the `project_id` it looked in. A
  pending draft that was accepted only because project 1 had its class is refused
  until the class is registered in its own project.

- `GET /v1/intake` without `project_id` no longer lists every project's drafts:
  it lists those of project 1, and an undeclared `project_id` is a
  `404 unknown_project` instead of an empty list.

- Hooks of jobs outside the default project now fire, and are signed with that
  project's secret. The graph version and the `secret_ref` used to be read in
  project 1, so such a hook usually never fired, or was signed with project 1's
  key. Register the secret in the job's project: there is no fallback to the
  default one, and expect outbound calls that were not made before.

- A session's report is checked against the skill pinned in its own job's
  project. For a job outside the default project the report was accepted
  unchecked, or judged by the default project's skill of the same `(id,
  version)`. Such jobs now have their reports checked (`required` keys, closed
  schemas, `pending_artifacts` against `x-artifact`, a subgraph node's
  `output_schema`), so a job may be blocked for a report that passed before.
  Stored reports are not re-judged.

- `cartografo graph propose` now ends on the version id of the file it was
  given, the same id a fresh `import` of that file gets. Before, it diffed only
  `nodes` and `edges` and appended whatever it added: a change to `metadata`
  alone printed `no change to propose`, and a node inserted mid-array landed at
  the end, so an upgraded installation and a fresh one silently ran different
  documents. Three operation types join the proposal vocabulary
  (`change_graph_field`, `reorder_nodes`, `reorder_edges`; additive, no
  migration). A node can be inserted, deleted or reordered anywhere in the
  array: only an id that vanished, replaced at the same position by a new id,
  reads as a rename. A file that repeats a node id is refused locally, and
  `--dry-run` prints `resulting version:`. Lineages that already diverged
  converge on their next `graph propose`.
- Applying a proposal whose result is an earlier version of the same lineage
  now moves the pointer back to that version (`200`, one
  `graph_version.applied`, no new version row) instead of answering
  `422 version_without_effect`. The `422` remains for a result equal to the
  current version, or to a version of another lineage (now with
  `existing_graph_id`). When several applied proposals put the current version
  in force, only the most recent can be reverted; the others answer
  `409 stale_proposal` with `superseded_by_proposal_id`.
- On Windows, cartografo no longer opens console windows while its services run
  with no console: every child process is spawned with `windowsHide`. Engine and
  shell sessions are no longer `detached` on `win32`, where that flag would have
  voided `windowsHide` and left whatever they start free to open windows of its
  own; as a consequence, the direct child there also ends if the runner process
  dies. macOS and Linux are unchanged.
- A proposal in project 2 or later can now be applied, reverted and closed.
  `POST /v1/proposals/:id/apply`, `/revert` and `/outcome` read the graph, its
  versions, the skill registry and the execution metrics in the proposal's own
  project instead of project 1, so they no longer answer `stale_proposal` or
  `unknown_graph` for a graph that is current in its project, and a version
  that exists only in another project no longer counts as `version_without_effect`.
  `cartografo graph propose ... --by` and `cartografo proposals
  approve|apply|reject|revert` now send `--project` with the decision as well as
  with the creation, so `pipefactory update` can upgrade the graphs of every
  project. Closes #5.
- A `git` that could not start while reading the test bench (low memory, a
  signal kill, a Windows exit 0xC0000142 with no output) is now retried like any
  transient pre-session failure instead of blocking the job as a bench
  misconfiguration. The block reason for a bench `git` that ran and refused now
  quotes the exit code or errno. Fixes #4.
- On Windows, the claude-code and Codex adapters now take content off the
  command line past 12 KiB (64 KiB elsewhere), so a session whose composition is
  roughly 30 to 64 KiB no longer fails to start with `ENAMETOOLONG`.
