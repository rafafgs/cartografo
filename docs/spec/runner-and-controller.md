# Specification: the runner, the lease and the dispatch controller

**API version:** `v1` · **Migration:** [`packages/core/migrations/0004_runner_lease.sql`](../../packages/core/migrations/0004_runner_lease.sql)
**Founding decision:** [D5](../../DECISIONS.md) — "dispatched work carries a lease; a dead runner's lease expires and the work goes back to the queue. Writes to the API are idempotent"

A job can only have one owner at a time, and the owner can die without warning.
Those two sentences are this layer's whole problem, and the lease is the answer:
a **temporary** right over a job, which has to be renewed in order to keep
holding. Whoever stops renewing loses it — not by anybody's decision, but by a
deadline running out.

The important corollary is where the state lives. The cap on simultaneous
sessions and the leases' deadline live in the control plane, never in the runner:
only the server writes to the database ([D1](../../DECISIONS.md)), and that is
what makes "at most N sessions in this project" hold for the project — summing
every runner — and not for each process in isolation. The runner is a pure HTTP
client, exactly like the screen (D11): it declares the limits, and obeys the
answer.

---

## 1. The two entities

| Entity | What it is | Does it change? |
|---|---|---|
| `runner` | The **identity** of an INSTALLATION that executes work — a host and a directory, stable across restarts (t491). | The name, what it declares it serves (`serves`), and its liveness: `status` and `last_seen_at`. |
| `lease` | A runner's **temporary right** over a job, with a deadline of its own. | The status, the deadline and the heartbeat/end stamps. |

```sql
CREATE TABLE runner (
  id            TEXT PRIMARY KEY,
  name          TEXT,
  registered_at TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'active',  -- 'active' | 'retired' (t491)
  last_seen_at  TEXT NOT NULL DEFAULT '',
  serves        TEXT                             -- JSON, NULL if never declared (t1534)
);

CREATE TABLE lease (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  runner_id         TEXT NOT NULL REFERENCES runner(id),
  job_id            INTEGER NOT NULL, -- loose on purpose (§6)
  project_id        INTEGER NOT NULL,
  status            TEXT NOT NULL DEFAULT 'active'
                      CHECK (status IN ('active', 'released', 'expired')),
  ttl_seconds       INTEGER NOT NULL,
  granted_at        TEXT NOT NULL,
  heartbeat_at      TEXT NOT NULL,
  expires_at        TEXT NOT NULL,
  released_at       TEXT,
  expiration_reason TEXT CHECK (expiration_reason IN ('heartbeat_lost', 'ttl_elapsed'))
);

CREATE INDEX idx_lease_runner_status  ON lease (runner_id, status);
CREATE INDEX idx_lease_project_status ON lease (project_id, status);
CREATE INDEX idx_lease_job_status     ON lease (job_id, status);
```

The three indexes are the dispatch's three read paths, in the order it walks
them: does the job already have an owner? does the runner still have room? does
the project still have room?

**The runner is not scoped to a project.** Pairing is identity alone;
`projeto_id` is declared on every lease request. One physical runner can serve
different projects over time — and, since t1112, several projects at once from
one process (`--projects`, `--all-projects`, §4): it is still ONE runner row,
and each of its lease rows carries the project of its own job.

Nothing is deleted, not even a dead lease: it becomes `expirada` with the reason
recorded and stays in the table. It is the same append-only as
[D15](../../DECISIONS.md) — and it is what makes it possible to cross "runner ×
lost leases" without reconstructing anything, now that the telemetry is in
place (the `event` table, migration `0003`) and the emission is switched on:
every lease's death is in the table **and** in the log.

---

## 2. The lease's life cycle

```
                      release (the owner finished, well or badly)
   ativa ──────────────────────────────────────────────────▶ liberada
     │
     │ expires_at runs out with no heartbeat, and somebody asks for work
     ▼
  expirada  (expiration_reason: ttl_elapsed | heartbeat_lost)
```

A lease is born `ativa`, with `heartbeat_at = granted_at` and
`expires_at = granted_at + ttl_seconds`. Every heartbeat pushes `expires_at`
forward and stamps `heartbeat_at`.

There are only two exits, and neither of them comes back:

- **`liberada`** — the owner said it had finished. The capacity returns
  immediately: the next request from the same runner/project no longer counts
  this lease against the cap.
- **`expirada`** — the deadline ran out and nobody renewed.

### The vocabulary of `expiration_reason`

The two reasons describe different deaths, and the difference is operationally
useful — one points at work that never started, the other at work interrupted
half way:

| Reason | When | What it means |
|---|---|---|
| `ttl_elapsed` | `heartbeat_at == granted_at` | The lease was **never** renewed. The runner may not even have started. |
| `heartbeat_lost` | `heartbeat_at > granted_at` | It was renewed at least once and then went quiet. The runner died in the middle of the work. |

The two names are exactly those of `data.reason` in
[`lease.expired.schema.json`](../../specs/events/schemas/lease.expired.schema.json):
every lease that dies records the event with the same reason the
column keeps, with no translation — one event per lease, even when the sweep
kills several at once.

### A refusal's `reason` ≠ `expiration_reason`

They are two distinct vocabularies and it is worth not confusing them.
`expiration_reason` is a wire name **and**, since the database rename
(`motivo_expiracao`), the column's: why a lease died. `reason` is a
response field of `POST /v1/leases`: why a request **did not become** a lease
(`job_already_leased`, `runner_cap`, `project_cap`, `job_held` since t636, and
`retry_backoff` / `retry_cap_reached` since t1312). Only the two caps end the
controller's pass; every other reason sends it on to the next candidate.

---

## 3. Granting is a single step

`POST /v1/leases` does five things, and does all of them inside **one**
synchronous transaction, with no `await` in the middle:

```
claim every active lease whose deadline ran out   ← a dead runner's work returns to the queue
        ↓
does the job already have an active owner?  → 200 {lease: null, reason: "job_already_leased"}
        ↓
has the runner already hit runner_cap?      → 200 {lease: null, reason: "runner_cap"}
        ↓
has the project already hit project_cap?    → 200 {lease: null, reason: "project_cap"}
        ↓
write the lease                             → 201 {lease}
```

**Why a single transaction.** Between counting the active leases and writing the
new one there is a window; if it exists, N simultaneous requests all count the
same number, all consider themselves inside the cap, and all write. The
concurrency cap would become a suggestion. The guarantee is the same — and in the
same form, a synchronous `db.transaction()` — that `aplicarProposta` uses.

**Proved with two real runners.** Every cap test once called the
repository or the route **in process**, one caller at a time: the guarantee above
was a property of code nobody had seen happen.
[`multi-runner-fleet.e2e.test.ts`](../../packages/runner/test/controller/multi-runner-fleet.e2e.test.ts)
puts two independent `Controller`s, each with a credential of its own, competing
for the same queue over the machine's real IPv4 address — and demands all three
consequences: no job dispatched twice, neither of the two runners left out, and
the project cap never summing above what was configured, even under concurrent
requests from distinct clients. The cap is the **project's**, not the runner's:
`teto_projeto`'s count does not filter by `runner_id`, and that is why it holds
the whole fleet and not each machine separately.

**Why claiming is the first step, and not a routine of its own.** Whoever asks
for work is exactly who has an interest in discovering that a lease died. In the
same transaction, the request that finds the expired lease is the request that
replaces it — there is no instant in which the job is free and nobody noticed.
That is why there is no sweep route: a trigger that ran with nobody asking for
work is only useful once there is a concrete consumer (the screen, or a
project with every runner idle), and then it is additive.

**A refusal is not an error.** A cap that was hit and a job that has an owner
return `200` with `{lease: null, motivo}`, not `409`. From the runner's point of
view that is "not now, try the next candidate" — the common case of a healthy
pool, not the exception.

---

## 4. The controller, on the runner's side

A `tick()` is one complete pass of the dispatch loop:

```
GET /v1/jobs → filters bloqueado === false
        ↓
for each candidate, in order: POST /v1/leases
        ↓ (refused with trabalho_ja_leased: try the next one)
        ↓ (refused with teto_runner or teto_projeto: end the tick)
lease granted
        ↓
arms the periodic heartbeat  ─────────────┐
        ↓                                 │ POST /v1/leases/:id/heartbeats
   despachar(trabalhoId)                  │ every min(ttl/3, 60s)
        ↓ (resolves OR rejects)  ◀────────┘
stop the heartbeat + POST /v1/leases/:id/liberacoes
        ↓ (resolved blocked: try the next candidate, in the SAME pass)
```

Four design decisions hold that up:

**Not every refusal means the same thing.** The refusal's `motivo` is
what decides whether the loop carries on. `trabalho_ja_leased` is about the
ownership of **that** job — another runner got there first —, it says nothing
about the next candidate, and it is the common answer of a healthy pool: try the
next. `teto_runner` and `teto_projeto` are about **capacity**, and the capacity
belongs to this runner or this project, not to this job: every remaining
candidate of the same pass would come back with an identical answer. The tick
ends there. It once went on asking, and a full project cost one
`POST /v1/leases` per candidate to hear again what the first had already said.
Ending early is not giving up — the loop asks again at the next interval, and by
then some lease may have been released or expired.

**The lease is always given back.** The release is in a `finally`, not on the
happy path: a dispatch that blows up gives the lease back exactly like one that
ends well, and only then does the error go up to the caller. A lease stuck on a
job that failed is capacity occupied by nobody until the TTL runs out — worse
than both of the cases it meant to cover.

**A heartbeat that fails does not bring the dispatch down.** An isolated network
failure is transient; the consequence of several in a row is already the right
one and automatic — the lease expires on the server and the job goes back to the
queue. Aborting the session on the first failure would trade a network hiccup for
lost work. The error stays visible in `ultimoErroDeHeartbeat`.

**The default interval is the smaller of `ttl/3` and 60 s** (t1534). A third of
the TTL leaves room for two missed beats before the server gives the runner up
for dead; the 60 s cap keeps a large `--lease-ttl-seconds` from spacing the
beats wider than the 180 s window in which `GET /v1/runners` (§5) still lists a
runner, because during a session the heartbeat is all the server hears from it.
Whoever passes an explicit `intervaloHeartbeatMs` takes on the arithmetic, and
it is honoured as given: an interval longer than the TTL lets the lease itself
expire underneath the dispatch.

`despachar` is an **injected callback** and is the only seam with the
[`EngineAdapter`](../formats/engine-adapter.md): this layer opens no
session at all. Whoever closes the cycle with a real session
passes the adapter through here without touching the controller.

**One process, one session at a time — and the flag says so.** The
`tick()` asks for **one** lease per pass and waits for the whole dispatch before
the next pass exists: a runner process never holds more than one active lease.
`--declared-runner-cap` (`teto_runner` in the request, `runnerCap` in the
options) is the cap this runner **declares** to the control plane for its own
`runner_id`, and not the concurrency inside the process — the server takes the
SMALLER of it and the configured cap (`CARTOGRAFO_LEASE_CAP_RUNNER`) and is the
one that imposes the result (D1). The flag was once called `--runner-cap`
and the `--help` promised "simultaneous sessions of this runner", which was never
true. Scaling is still **horizontal**: more runner processes under the same
project, competing for the project cap through the server's transaction — the
path
[`multi-runner-fleet.e2e.test.ts`](../../packages/runner/test/controller/multi-runner-fleet.e2e.test.ts)
already proves (§3). Running N sessions inside one process was refused by the
founder, and it is still reversible by another decision if the need
turns up concrete. What one process MAY do since t1112 is serve several
projects, one session at a time (next subsection): that changes which projects
a process works for, never how many sessions it runs.

### One process, several projects (t1112)

`--projects <id,id,...>` (a fixed set) and `--all-projects` (every project
`GET /v1/projects` lists, re-read before each pass) make one runner process
serve several projects. The control plane needs no change for it: pairing was
never scoped to a project, and every lease request already declares one.

**One controller per project, behind a rotation.** The process pairs once,
heartbeats once per loop turn and deregisters once. It builds one `Controller`
per served project — each with its own `projectId`, children watcher, dispatch,
`GitWorktreeManager`, input-files root, executor-environment resolver,
skill-source resolver and main-line advancer — out of THAT project's
repository, worktrees root and engine. The controller itself is unchanged, so
each one polls and leases inside its own partition, and a lease is always asked
under the project its job belongs to. Each pass asks the project AFTER the one
served last, cyclically by project id (the cursor is an id, never an index, so a
project that appears mid-run takes its turn in id order), and stops at the first
dispatch. A project with nothing released is passed over without spending a
turn; a project whose tick rejects still spends it, so a failing project cannot
hold the rotation.

**Per-project resolution.** Each project's paths and engine come from
`GET /v1/settings?project_id=<id>`, with t404's rules: `workspace_root` and
`worktrees_root` must both be there; the engine is `--engine`, else the
project's `engine`, else the default. That is why a selection refuses
`--project` and the four path flags. A project that fails any rule — or whose
settings cannot be read — is skipped with one stderr line per distinct reason,
the others are served, and it is read again at most every 30 seconds
(`SKIPPED_PROJECT_RECHECK_MS`). A served project's settings are not read again,
as in single-project mode. Under `--all-projects`, a listing that fails at
startup is an exit 1 (for a 401/403 the line says listing projects needs the
operator credential); one that fails later is logged once and the previous set
is kept.

**Engine facts are per engine.** One adapter, one model catalog and one MCP
discovery per distinct engine name, shared by the projects on it.

**What it serves is declared** (t1534; the `serves` of §5). `all` is true only
for `--all-projects`; `project_ids` is the whole selection — under `all`, the
latest successful listing, and `[]` before the first one;
`skipped_project_ids` are the members it currently cannot serve. The value goes
on the pairing call and on every per-loop refresh, and also BEFORE a pass
whenever it differs from the last one the control plane accepted, including
before the first pass: a first session can last hours. A send that fails writes
one stderr line and is retried at the next opportunity. **Neither the skips nor
the project listing is refreshed while a session runs**, so the published value
is the one from before that pass. A single-project runner declares
`{all: false, project_ids: [N], skipped_project_ids: []}` on its pairing call
and on every refresh.

**One probe per runner.** The control plane stores one probe per runner,
latest wins. A multi-project runner reports the workspace of its lowest served
project id, says so on stderr, and serves a re-check request for that same
project. The fleet page therefore shows that one workspace — a known limit.

The probe also carries `tool_surface` (t1974), the adapter's own answer to
`auditToolSurface?()`, so a doctor can ask whether an engine would attach
anything outside the list before the first session, from `GET /v1/runners`,
with no session opened and no quota spent. Three facts a reader must keep:

- **`{supported: false}` means unknown, never closed.** It is what the runner
  reports when the adapter has no `auditToolSurface`, when the call threw or
  rejected (one stderr line names the engine and the cause), and what the
  control plane stores for a report from an older runner that sent no
  `tool_surface` at all. The three cannot be told apart from the API, and all
  three mean "not shown to be closed".
- **The audit is a static claim about the adapter's mechanism, not a
  measurement of the installed CLI.** `closed: true` says every session this
  adapter opens starts with a closed MCP list; nothing checked that the
  installed CLI honours the flag.
- **`not_closed` is part of the claim.** It lists the kinds of surface the
  mechanism does not remove (for example skills or plugins), and a reader that
  shows `closed` has to show `not_closed` next to it.

The probe also carries `session_environment` (t2197), the adapter's answer to
`auditEnvironment?()`: whether every agent session starts from an empty
environment and a closed list of names. The same three rules hold. `{supported:
false}` means unknown, never closed: no method, a throw or a rejection, the last
two with one stderr line `cartografo-runner: environment audit of "<engine>"
failed — <cause>`, or an older runner. The audit is a static claim about the
adapter's builder. `not_closed` (files under `HOME`, shell profile files, engine
sign-in keys) is part of it. The payload is **names only**: `passed` is the
engine's built-in list, `declared` the runner's `CARTOGRAFO_SESSION_ENV`, sorted
and deduplicated; a per-skill `permissions.env` is not in the probe. No variable
value is ever reported or stored. The conformance kit's C13 (closed environment,
which cannot be skipped) holds the same audit against a fake-engine session
with two canaries planted in the runner's environment
([`engine-adapter.md`](../formats/engine-adapter.md), "The closed session
environment"). A runner whose `CARTOGRAFO_SESSION_ENV` holds an entry that is not
a variable name, or is `CARTOGRAFO_TOKEN`, exits 2 at startup, before pairing.

**Two caps, both the server's.** `--declared-runner-cap` is one number for the
whole process, sent as `runner_cap` on every lease request of every project;
`--project-cap` is sent as `project_cap` on every request, so it applies to each
project. A `runner_cap` refusal ends only that project's pass (the controller's
own rule), so a full runner costs at most one lease request per served project
per pass.

**Horizontal scaling is unchanged.** More throughput is still more runner
processes; one process serving several projects is about not starting one
process per project, not about running more at once.

### A failure before the session blocks, it does not retry forever

A dispatch makes six reads **before** taking a worktree and opening a session:
the job, the graph version, the engine's route, the executor environment, the
external inputs the node declared and the skill it pinned. **Nine** failures on
the path to the session reproduce **identically** on every retry:

| Cause | Where it comes from |
|---|---|
| a dangling `graph_version_id` | `GET /v1/graph-versions/:id` answers 404 |
| an engine with no route on this runner | the dispatch's `engines` table does not have the name |
| a skill outside the registry | `GET /v1/skills/:id?version=` answers 404 |
| a pin that stopped matching | the registered hash ≠ the hash the node declares (D4) |
| a placeholder that does not resolve | `{{input.<path>}}` with no value in the node's input |
| an unreadable test bench | `git` refused at the configured path |
| a permission policy the engine cannot apply | `startSession` throws `SessionStartError` with the prefix `permission policy unsupported: `, before the spawn |
| a capability the engine has no model for | `startSession` throws `SessionStartError` with the prefix `capability unmapped: `, before the spawn |
| an external input no MCP server would hand over | `ExternalInputResolutionError`, in one of its five reasons ([mcp-client.md](mcp-client.md) §5) |

The sixth arrived later, along with the read that produces it — the
executor environment of the section just below.

The eighth arrived with t370 and is the only one that reaches off this machine:
a node declares `external.inputs`, the runner calls the named MCP server before
anything opens, and the five ways that call can fail — a server this machine's
engine does not name, a connection nobody can read, an argument the input does
not carry, a tool the server does not publish, a server that went quiet — each
answer identically on the next tick. The block reason names the node, the entry,
the server, the tool and the reason, because those point at five different
places to go and fix it. No `input_request` is created on this path and none
could be: an escalation is raised by a **session**, and no session ever opened.

The seventh is the only one that happens **after** the worktree, inside
`startSession` — and it is the one a real run caught live: the
`testar-alpha` node declared `rede` by domain, the `claude-code` adapter has no
way of expressing that, and the dispatch blew through **38 leases in two
minutes** without opening a single session
([note](../../notes/2026-08-17-t109-game-feature.md), gap 2). Deterministic in
the strong sense: the same skill, at the same hash, asks for the same policy and
gets the same refusal on every tick. The blocking reason cites the adapter's
message **literally**, because the field to fix is the one
`engine/permission-policy.ts` names.

The capability refusal (t1282) is the same kind, one field over: a node asked for
`general` or `advanced`, and this runner's environment has no model mapped for
that level on that engine (`<PREFIX>_MODEL_<LEVEL>` unset or blank). There is no
default model, so the adapter refuses in `buildCommand`, before the spawn, and
the permission refusal — which is checked first — wins when both apply. It blocks
on the first occurrence, with no retry count, because nothing changes until
somebody maps the level; the reason names the node, the engine, the level and the
variable to set. Map it, restart the runner, and unblock. A node that pins its own
`model` is never asked about its capability, so it is never refused for one.

The other three causes of `SessionStartError` are **not** on that list: the two
shapes of spawn failure carry nothing that tells a binary that does not exist
from a momentary `EMFILE`, and codex's resume refusal is unreachable today. They
fall under the ceiling of the subsection below, which is a strictly weaker
statement — and a safer one.

The first five once **blew up**, and so did the seventh. The error
went up from the dispatch, up from the `tick()`, and the `cartografo-runner run`
loop did the only thing it knows how to do with a failed tick: it wrote a line to
stderr and asked again at the next interval (`--interval-ms`, two seconds by
default). Since nothing had marked the job, `GET /v1/jobs` returned the **same**
job at the head of the queue, the lease was granted again, and the dispatch fell
into the same error — forever, with no row in `pergunta`, no `bloqueado`, and
nothing in anybody's inbox. And, because the `tick()` ends at the pass's first
lease, no other job of the project was attempted while that one was in front.

Now those eight **block the job** with a reason that names the cause —
`POST /v1/jobs/:id/blocks`, actor `sistema/runner`, the same mechanism as the two
blocks the dispatch already did on its own account. Nothing new is invented:
since `GET /v1/jobs` filters `bloqueado === false`, a blocked job simply stops
being a candidate, and it is that filter — with no extra write — that turns
"forever" into "once". Whoever unblocks it is a person, through the usual
`POST /v1/jobs/:id/unblocks`, after fixing what the reason points at.

Three limits that are part of the decision:

**Only those eight.** Any other error of the same window — a 500, a 502, a 503, a
network timeout, the 404 of reading the **job itself** — still blows up, and is
still retried at the next interval (with a ceiling: see the
subsection below). A control plane that is down passes on its own; blocking a job
over it the first time would be asking a person to undo a hiccup by hand. That is
why the classification is a pure, closed module
(`packages/runner/src/dispatch/pre-session-failure.ts`): the boundary is the
file's contents, and a new cause is another ticket's decision — which is exactly
how the sixth came in: a new pre-session read appeared, its refusal
reproduces on every retry, and a cause nobody classifies is a loop nobody sees.

**The `tick()` carries on in the same pass.** A block is neither refused capacity
nor work done: the lease has already come back through the usual `finally`, and
the next candidate is attempted immediately, without waiting for the next
interval. If every candidate blocks, the pass returns `null`, exactly like a pass
that won no lease at all.

**Nothing opens.** The block of the six pre-worktree causes — the eighth among
them — happens before
`worktrees.acquire`, so there is no tree to give back, no `POST /v1/sessions`, no
engine process and no token spent. The seventh happens with the tree already in
hand: it is given back (retained, as on every error exit) before the block is
posted, and even so no session exists for the control plane. A failure **after**
the session came up is another matter — the next section's.

#### And what nobody knows how to classify has a ceiling

The limit above is honest and, on its own, insufficient: everything the
classifier answers `null` for went on retrying **forever**. A stubborn 5xx, a
`git worktree add` that fails because the disk filled up, a `SessionStartError`
from a spawn — none of them proves itself permanent, and none of them had an end.

Now the three windows that can fail before a session exists go through a single
decision (`packages/runner/src/dispatch/pre-session-retry.ts`): the pre-worktree
read, the `worktrees.acquire` — which until this ticket was under no `catch` at
all — and `startSession`'s `SessionStartError`. The rule is the same in all
three:

1. classified (the seven above)? block on the **first**, as ever;
2. not classified and the sequence is **below** the ceiling? throw, and the next
   tick tries again — behaviour identical to before;
3. not classified and it **reached** the ceiling? block with a reason that names
   the node, the count and the error's message, which is the only evidence there
   is.

The ceiling is `maxConsecutivePreSessionFailures` in the dispatch's options,
**5** by default; a value that is not a positive integer falls back to the
default, the same posture as the time budgets. A session that opened
(`POST /v1/sessions` answered) zeroes the job's count: reaching a session is the
signal that it came unstuck.

**The count belongs to the runner's process, and that is a decision with a
cost.** It lives in an in-memory `Map`, inside the closure
`createClaudeCodeDispatch` returns, and it is **not** the same fact as
`job.blocked`'s `consecutive_failures`: that one counts **sessions** of the
`(job, node)` pair that ended `failed` or `timed_out`, and lives in the control
plane precisely because it crosses leases and processes (the section below). A pre-session failure
creates no row in `sessao` at all — there is nothing for that query to see —, and
inventing one would make the table lie about what ran. Building a parallel
counter in the core would cost a new column, a new event and a new route for a
fact the reported incident does not need: the measured loop happened inside
**one** runner process, in two minutes.

What is given up is written down, not swept under the carpet: the sequence
**does not survive a restart** of the runner, and two runners each count their
own. Both err on the same side — the job retries *more* than the ceiling, never
less —, which is the safe direction to err in.

### The executor environment: what only the machine knows

A dispatch assembles the node's input from **two** sources, and the split between
them is this section's whole subject: who answers for each key.

| Key | Who supplies it | Why |
|---|---|---|
| `input.job`, `input.project`, the `produces` buckets, `input.perguntas_respondidas`, `input.traversal` | the **control plane**, through `GET /v1/jobs/:id/context` | All of it is a projection of tables only the single writer writes (D1). |
| `input.project.aplicacao`, `input.project.arquivos_de_registro` | the graph's **`project`** | The class's **static** configuration: versioned with the document, proposable and reversible like any other part of it ([graph.md](graph.md)). |
| `input.banco_de_testes.*`, `input.referencia.*` | the **runner**, through [`resolve-executor-environment.ts`](../../packages/runner/src/dispatch/resolve-executor-environment.ts) | A file-system path and a live commit. Neither of the two is graph data, and neither survives being stored. |
| `input.environment.*` | the **runner**, through the same module | What this machine can reach, and what this installation already knows. Same argument one step further (t360). |

The third row arrived last. `banco_de_testes.caminho` names a
directory on **one** machine — written into a graph version, it would be wrong
for every runner but one — and `referencia.commit` is a live pointer, stale the
instant anything keeps it. So both come from the process that is about to open
the session, through a seam beside `resolveInput`
(`ClaudeCodeDispatchOptions.executorEnvironment`), and they are merged into the
resolved input just before the manifest renders:

```
input = { ...projetado_pelo_control_plane, ...ambiente_do_executor }
```

**The executor wins the collision**, and that is not a tie-break of convenience:
it is local truth about a file system and a `HEAD` the projection does not have,
and a projection carrying the same key would be carrying a stale copy of it.
Absent, it contributes `{}` and changes nothing — which is the common case: a
bets runner has no test bench, and neither has any deployment that has not built
one yet.

The two modes of `referencia.modo` are the manifest's vocabulary
(`implantar-release.json`), not the runner's invention, and each is read
differently:

- **`instalacao_em_uso`** — `git rev-parse HEAD`, **once**, memoized for the
  life of the process. It is a statement about THIS process, and rereading later
  would state something about a process that no longer exists. `lido_em` is
  memoized with it: the field says when the reference was read, and re-stamping
  it would claim a freshness the value does not have.
- **`ponta_do_principal`** (the default) — `git rev-parse <--main-branch>`, **on
  every call**. It is a fact about the repository, and it moves with every
  integration.

Four flags configure all of that, none of them mandatory: `--test-bench-path`
(default: the same `--working-dir`), `--reference-mode` (default
`ponta_do_principal`), `--reference-repo` (default: the bench) and
`--main-branch` (default `main`).

**`input.environment` arrived last, with t360**, and it is the same argument
applied to two values the [interview](interview.md) reads. Neither is
configured by a flag: both are discovered by the runner itself.

- **`environment.mcp_servers`** — the MCP servers this engine names (RF-20), so
  that the interview can ask *which* server a step reaches outside through
  instead of asking the person to remember. A `string[]`, or **`null`**. The
  `null` is load-bearing and is not "empty": it means this engine's adapter
  implements no discovery at all, which a session has to be able to tell apart
  from an engine that looked and found none — the same distinction
  [`engine/types.ts`](../../packages/runner/src/engine/types.ts) draws for
  `discoverMcpServers?()` itself. It is discovered **once per runner process**,
  by the very call `buildProbeReport` already makes for the operator page
  ([`cli/run.ts`](../../packages/runner/src/cli/run.ts)): one CLI spawn, one
  answer, and no way for the page and the session to describe the same machine
  differently.
- **`environment.similar_classes`** — the registered classes whose current
  version's `metadata.name` + `metadata.description` read like THIS job's title
  and body, best first, scored with
  [`synthesizer/similarity.ts`](../../packages/runner/src/synthesizer/similarity.ts).
  It is the one value of this seam computed **per dispatch** and not per
  process, for the obvious reason: it is a fact about the job, not about the
  machine. It is a suggestion and never a decision — [D8](../../DECISIONS.md)
  puts the class name in the user's hands, and the interview offers the
  precedent as its `recommendation`.

  Nothing here refuses: a class with no current version, a version that will not
  read, a `GET /v1/classes` that answers 500 — each is skipped, and a listing
  that fails entirely is an empty list. An interview that could not open because
  a suggestion could not be computed would have broken the thing the suggestion
  was meant to help.

**Reading, and only reading — from this layer.** Nothing in
`resolve-executor-environment.ts` writes to the test bench, advances a branch or
prepares a checkout: `git rev-parse` and nothing else. It assumes a path and a
commit that already exist and merely reads them. A `git` that refuses here blocks
the job with a reason (the sixth cause of the table above) instead of resolving a
plausible value: a session that checked containment against a commit nobody chose
is worse than one that did not open. Whoever keeps that bench **true** — whoever
advances the main line into it and whoever prepares it — is the
section just below: before it, that read watched a directory nobody ever moved.

### Advancing the main line into the bench

`integrate-branch`'s manifest has always promised this — "you never perform the
final merge; ... it is IT that advances the main line onto the result" — and
nobody kept the promise at first. A real game run is the evidence: the session reported
`merge_commit ae41796` with every gate green, the bench's `main` stayed on the
commit before it, and a person typed `git merge --ff-only ticket-1` by hand
before `testar` could open
([note](../../notes/2026-08-17-t109-game-feature.md), gap 3).

**What triggers it is the shape of the report, never a node id.** Any node whose
ACCEPTED report carries a non-empty `merge_commit` advances the bench — the field
is the contract (D9), so a second graph whose integration node declares the same
output is covered with no runner change at all. The gate is the same one the
transition already runs under: a resolved node, a session that completed, no
question pending, no retained worktree, and a report the control plane took.

**The bench moves before the work does**, and the two live in one function
([`report.ts`](../../packages/runner/src/dispatch/report.ts)'s `advance`) so that
the order is structural rather than remembered: there is no way to transition a
job whose bench did not move. The step itself is
[`advance-main-line.ts`](../../packages/runner/src/dispatch/advance-main-line.ts),
and it is exactly three commands, in this order:

| # | Command | When |
|---|---|---|
| 1 | `git -C <banco> rev-parse --abbrev-ref HEAD` | always — it has to be on the main branch, and a detached `HEAD` is refused by the same comparison |
| 2 | `git -C <banco> fetch <--working-dir> <merge_commit>` | only when the bench is not the working directory itself: the commit lives in the object store of the repository the session's worktree was cut from |
| 3 | `git -C <banco> merge --ff-only <merge_commit>` | always |

Then, and only then, one optional shell command in the advanced bench —
`--bench-install-command`. Absent it contributes nothing, the same posture
`comandos_de_dados` already has; the class declares its own spelling of it in the
graph's `project.comando_instalacao` (`npm ci` for this repository), and the flag
is where an operator points the runner at it. It comes from the command line and
never from a graph document: it runs with the runner's own privileges.

**Fast-forward or nothing.** A bench on another branch, a history that diverged
and an install command that exits non-zero all fail closed, and none of them is
worked around: no rebase, no `--force`, no picking a side, and — a project-wide
rule that applies doubly to a directory every integration touches — never a
`git stash`. Reconciling two histories is `integrar`'s job, in a worktree of its
own, with a session behind it.

**A refusal stops the work; it does not throw.** The same reading
wrote down: a `git` that refuses here refuses identically on every retry, so a
throw would buy the same answer every couple of seconds forever with nothing in
anybody's inbox. The runner posts `POST /v1/jobs/:id/blocks` with the command and
what it printed (`blockForMainLineAdvanceFailure`, the sixth block of
[`blocks.ts`](../../packages/runner/src/dispatch/blocks.ts)), the job stays on
its node, and the dispatch resolves `{blocked: true, reason}`.

### A failure after the session came up also stops

A real thesis went to the bets graph's `triage` node and collected **four
refused sessions in a row** before the fifth worked: `stop_reason: "refusal"`,
`stop_details.category: "reasoning_extraction"`, exit 1, zero output tokens and
~23k cache tokens burned on each one
([note](../../notes/2026-08-17-first-bets-run.md)). Nothing in the system
counted anything: the job went back to the queue, got a lease again and opened
the next session. What stopped the loop was the operator watching the log.

There are **two** holes, and they close from different sides of the API.

**The refusal is recognized, and it stops on the first.** The adapter started
reading `stop_reason`/`stop_details.category` from the terminal `result` frame
and reporting `failureKind: 'engine_refusal'` + `refusalCategory` in the
`SessionFinishDetail` — fields beside the status, and not a seventh
`SessionStatus`: the interface is frozen at v1 and the shape already existed
(`timed_out` + `timeout_reason`). The dispatch, seeing that `failureKind`, calls
`blockForEngineRefusal` (`packages/runner/src/dispatch/blocks.ts`) and returns
`{blocked: true, reason}` instead of throwing a `DispatchError`. It is the
**runner's** decision, taken with no read at all, because `onFinished` already
delivered the fact — the same posture as the five pre-session failures above. A
refusal is deterministic: retrying buys the same answer again.

**The ordinary failure has a ceiling, and the one that counts is the control
plane.** A session that died, or ran out of time, carries no signal telling it
apart from one that would do the same again, so it still throws and is still
retried — what changed is that the **sequence** now has an end. Three closures
ask for the count (t1541, t1580):

- `failed` with no `failure_kind`;
- `failed` with `failure_kind: "invalid_report"` — a report that is not valid
  JSON, counted exactly like the one above (§"A report that is not valid JSON
  runs the node again");
- `timed_out` with any `failure_kind` but `engine_refusal` — none, or `quota`.

On such a closure, `PATCH /v1/sessions/:id/finish` counts, inside its own
transaction, the final sessions of the `(job, node)` pair from the most recent
backwards: `failed` and `timed_out` extend the run, and any other status
(`completed`, `stuck`, `quota_paused`, `resume_failed`, still `open`) ends it.
Once the ceiling is reached, the job is blocked with a reason, and the
`job.blocked` event carries `consecutive_failures`, the whole run length. There
is no job state of its own for this: it is the ordinary block. That lives in the
control plane (`repositories/job.ts`) and not in the runner because the sequence
**crosses leases and processes** — the runner dispatching the fourth attempt may
never have seen the first three (D1).

Until t1541 only `failed` counted. A node whose sessions ended `timed_out` was
dispatched again without end, holding the runner, and each timeout also reset a
run of failures.

The ceiling belongs to the graph document: `max_consecutive_failures` at the
root, absent meaning **3** (`docs/spec/graph.md` §1). The details that are part
of the decision:

- **A session that worked zeroes the sequence.** The count is a tail count:
  failed, failed, worked, failed is *one* failure behind it, not three.
- **A refusal does not enter the count.** The runner blocks it on its first
  occurrence, whatever the session's status, and counting it here too would put
  two owners on the same flag — which is how a job ends up blocked with nothing
  pending.
- **A quota is counted only on `timed_out`.** The runner's cooldown handles a
  `failed` session flagged `quota`, so that closure asks for no count. It does
  not handle a timed-out one, so without the cap nothing would limit it.
  `failure_kind` is not stored on the session row: a quota-throttled `failed`
  session already in the trailing run is counted when a later countable closure
  arrives.
- **A job already blocked is not blocked again.** The reason the person is
  reading is the first one; overwriting it would hide the cause behind a
  symptom.
- **An unblock does not reset the count.** The sessions before it stay in the
  trailing run, so one more countable closure blocks again.

**The reason** names the node and the count. A run with no timeout reads
``Node `<node>` failed <n> sessions in a row, …``. A run with timeouts says
``timed out <n> sessions in a row``, or ``failed or timed out <n> sessions in a
row (<t> timed out, <f> failed)``, and then lists the timed-out sessions, oldest
first: ``Timed out: session <id> ran <duration> (<timeout_reason>); …``. The
duration is `finished_at − opened_at` in whole seconds (`6m 12s`), and the
parenthesis names the watchdog, `wall_clock` or `silence`, when one was
reported. When the closure that reaches the cap is an invalid report (t1580),
the same head (and `Timed out:` list) is followed by ``The report of the last
one, session <id>, was not valid JSON, so nothing was recorded. Parse error:
<error>. Running the node again is the remedy: unblock the job.`` — the parse
sentence only when the closure carried an `error`. Only the closing session
decides this wording; an earlier invalid report in the run does not. The text is
built by `domain/failure-streak.ts`.

**A timed-out session leaves no clean worktree behind.** The runner releases the
tree of a `timed_out` session asking for it to be removed, as it does for a
`completed` one. The manager's dirty check still applies: a tree with
uncommitted or untracked files is retained, with no block and no question of its
own. The `ticket-<id>` branch is not touched. The trees of `failed` and
`cancelled` sessions are kept, as before.

What is still open, and is recorded as out of scope: if the runner dies between
the `PATCH /finish` and the refusal's `POST /blocks`, the job stays leasable for
one more session — which, being refused too, blocks on **its own** first
occurrence. The cost is one extra session, not the infinite loop.

### An attempt nobody closed also stops (t1312)

The t265 ceiling counts sessions **closed** `failed`, and it runs only when one
is closed. A runner that throws after the agent finished — in the incident, the
artifact upload refused the reply and the dispatch never reached
`finishSession` — closes nothing: the session row stays `open`, the job stays
released on the same node, and the next tick leases and dispatches it again.
Job 2 of the incident spent fourteen paid sessions in about two hours that way,
and the t265 count never saw one of them.

So the lease grant counts them, because it is the one point every redispatch
passes. An **abandoned attempt** is a session of the job's current node with
`status = 'open'` while the job holds **no** active lease. In
`POST /v1/leases`, for a job that exists in the claim's project, the checks run
in this order:

1. the `cross_project_reference` refusal and the `job_held` hold (t412, t636);
2. in one transaction: reconcile expired leases (`claimExpired`), then — only
   if the job holds no active lease — count the **trailing** run of abandoned
   attempts, newest first, stopping at the first session that is not `open`.
   Sessions opened at or before the job's latest `job.unblocked` are ignored,
   so a person's unblock starts the count at zero;
3. **the cap**: at a run of `max_consecutive_failures` or more (default 3, the
   same field t265 reads) the job is blocked in that same transaction — flag,
   one `job.blocked` with `consecutive_failures`, and the `node_blocked` hook —
   and the answer is `200 {lease: null, reason: 'retry_cap_reached'}`. The
   reason names the node, the count and the last session's id and status, and
   sends whoever reads it to the runner log, because the exception that left
   the session open never reached the control plane. A job already blocked keeps
   its reason and gets no second event;
4. **the backoff**: with a run k, 1 ≤ k < N, the answer is
   `200 {lease: null, reason: 'retry_backoff', retry_after}` while
   `now < anchor + base · 2^(k−1)` seconds, the wait capped at 3600 s. The
   anchor is the job's most recent lease: its `released_at`, or its
   `expires_at` when it expired. `base` is `CARTOGRAFO_RETRY_BACKOFF_SECONDS`
   (default 60, `0` turns the backoff off, anything that is not a non-negative
   integer falls back to 60). Sessions opened with no lease at all have no
   anchor and are bounded by the cap alone;
5. `grantLease`, exactly as before. A job that holds an active lease reaches it
   untouched and is answered `job_already_leased`: a live dispatch is never
   counted.

The block is raised at the **next grant** after the N-th abandoned attempt, not
when that attempt dies. It costs at most one tick and needs no second write path
in the release route. The controller needs nothing new: `retry_backoff` and
`retry_cap_reached` are neither cap, so it moves on to the next candidate, and
the blocked job leaves the candidate list (`blocked === true`).

The known gap, left alone on purpose: a run that **mixes** closed sessions
(`failed` or `timed_out`) and abandoned ones (failed, abandoned, timed out) is
counted by neither rule. Counting `failed` here would also count
quota-throttled sessions (t296), which must keep retrying. Closing the
abandoned session as `failed` when a tick throws is a separate ticket; this
count keeps working once it lands, because a closed session simply stops being
an abandoned one.

### A file the store refused is retried alone (t1340)

The upload of a declared `x-artifact` file runs between the engine's end and
the closure, and the completed session's worktree is released — and discarded
— right after it. Until t1340 a store that refused the file threw there, the
session was closed `failed` (t1313) and the node ran again: a whole paid
session to rebuild a file that already existed. In the t1311 incident one job
stored the same package as artifacts 2 to 14.

Now the dispatch uploads with `deferFailures` (`upload-artifacts.ts`). A key
the store refused (non-2xx, timeout, socket error, a 2xx with no usable id) is
reported back as **pending** instead of thrown, and every other declared key is
still attempted. Then, in order:

1. **Hold, before the release** (`pending-uploads.ts`). Each pending file is
   copied into the runner's **spool**, `<root>/job-<J>/session-<S>/`, with
   `files/<hex of the name>`, `output.txt` (the decoded session text the advance
   reads) and `state.json` (`{version: 1, job_id, project_id, session_id,
   node_id, names, attempts, next_attempt_at}`), written last through a rename.
   Then the original is removed from the tree. A spool that cannot be written
   is an ordinary dispatch failure: the tree is kept with the file in it and
   t1313's `failed` closure applies. `cartografo-runner` puts the root at
   `<worktreesRoot>/.artifact-spool`, beside `.input-files`, and `prune` leaves
   it alone.
2. **Closure.** `PATCH /v1/sessions/:id/finish` is the ordinary `completed`
   one, with the transcript and the report **as reported** (the pending key
   still carries the session's local path), plus `pending_artifacts: [names]`
   (t1339). The core omits a pending name from the next node's input until it
   is settled.
3. **No advance.** The dispatch posts no transition and no block, and returns
   `{blocked: true, reason}`. The job stays unblocked and on its node, and the
   tree is released with `keep = false`, because the file is no longer in it.

Two exceptions keep their old meaning. A session that **also asked a question**
holds nothing: the pending keys are removed from the report, the question is
posted as always, and the node reruns after the answer. A report the core
**refused** (`output_accepted: false`) discards the spool entry and gets the
schema-refusal block. A refused declaration (a path that escapes, a file nobody
wrote) is still refused whole and is never retried.

**The resume.** Every dispatch, right after the t371 settle check and before
anything is resolved, cut or opened, looks for a spool entry of its job:

1. none: dispatch as usual;
2. an entry for another node than the job's current one is stale: discarded;
3. before `next_attempt_at`: `{blocked: true, reason}`, with no HTTP call;
4. `GET /v1/sessions/:id/artifact-settlements` — **the server is the authority
   on what is pending**, the spool only holds bytes. A `404`, or a session with
   nothing declared at all (the closure never landed), makes the entry stale:
   discarded, and the dispatch proceeds as usual;
5. for each name still pending on the server: the upload (idempotent per
   session, name and sha256 since t1338), then
   `POST /v1/sessions/:id/artifact-settlements` with `{name, artifact_id}` (an
   exact repeat answers `200`). A name already settled is not uploaded again;
6. any failure counts one attempt and waits the next rung;
7. nothing pending: the same `advance()` a normal dispatch ends with, from the
   spooled text, then the entry is discarded. A throw from the advance leaves
   the entry, and the next dispatch finds the server settled and goes straight
   back to the advance — or, if the transition landed and only its answer was
   lost, finds the job moved and discards the entry at step 2.

No agent session is opened while an entry is resumable.

**Cap and backoff are the runner's own.** The t1312 cap above counts `open`
sessions, and this one is `completed`, so the count lives in the marker, which
survives a restart. `maxArtifactUploadAttempts` defaults to 5 (the in-session
attempt included) and `artifactUploadBackoffMs` to `[60, 120, 240, 480]` seconds,
the last rung repeating and no wait over 3600 s. The core's
`CARTOGRAFO_RETRY_BACKOFF_SECONDS` is deliberately not read: it lives in the
control plane's process, which a runner on another machine cannot see. An
unusable override (empty, zero, negative, `NaN`) means the default, never "no
wait" or "no cap". At the cap, one block is posted naming the node, the
session, the names, the count and the last error. The marker is reset to
`attempts: 0` and the files stay in the spool, so an unblock starts a fresh
round with the bytes still there.

**The known limit.** The spool belongs to the machine that wrote it. A
different runner that picks the job up finds no entry and redispatches the node
as before, and the earlier session's pending name stays unsettled in the
append-only log. Shipping spool bytes between machines is out of scope.

### A report the control plane refused holds the job at the node

The third way a dispatch stops a job on its own account, and the first whose fact
**comes from a read**: the other two the runner decides alone, with what it
already has in hand.

The `PATCH /v1/sessions/:id/finish` checks the reported `output`
against the `output` schema of the skill the node pins — resolving `no_id` plus
the job's `graph_version_id` down to the registry's `(id, version)` row — and,
when it refuses, writes `null` into the column and the list of reasons into
`output_schema_error` in the event. Closing the session is never prevented by
that: the self-report of a work node was never evidence, and losing the session's
**end** over it would leave the session open forever.

What nobody did was **read that verdict**. The runner discarded the `/finish`
response — only a write failure survived — and decided the route by reparsing, on
its own account, the same `` ```resultado `` block the control plane had just
judged. Two readings of the same report, never compared: a refused report moved
the job down the edge all the same, and the next node received an `input`
projection with nothing inside — gap 2 of the
[second bets crossing](../../notes/2026-08-17-second-bets-run.md).

**The verdict started travelling in the answer.** `PATCH /finish` answers with
the session's projection plus `output_accepted` (always) and
`output_schema_error` (only on a refusal). Only that answer:
`GET`/`POST /v1/sessions*` still return what `toWireSession` assembles, because
*why* a report was refused is telemetry of the log and not part of the session —
what changed is the one question somebody needs answered **synchronously**, at
the instant they decide whether the job moves. There is no new column and no
migration: the verdict is computed where the check already happened and delivered
to whoever needs it.

**And the dispatch obeys.** With `output_accepted: false`, it calls
`blockForOutputSchemaRefusal` (`packages/runner/src/dispatch/blocks.ts`) and does
not call `advance` — it holds just the same for a single-exit node and for a
gate, because what is barred is the whole call and not the choice of an edge
inside it. The blocking reason names the node, the session and **all** the
schema's problems, for the same reason `output_schema_error` carries the whole
list: whoever unblocks has to fix the report, and a truncated list is a second
round of the same conversation.

**It stops on the first refusal**, like the engine refusal above. What was
refused is the report's **shape**, and a second session receiving exactly the
same prompt is being invited to produce the same shape again. Retrying with the
problems attached to the prompt is a real alternative and is another owner's
ticket: it asks for an attempt count crossing dispatches and a second decision
about how many are enough.

**One owner per flag, and an order between the two blocks.** Neither of the two
fires on a job a question has already stopped — ordinary escalation is already a
block, posted by the control plane in the same transaction as
`input_request.created`. And between them the refusal comes first: a refused
report is a more fundamental fact than a dirty tree — there is no result to
commit anything about —, and the same rule that forbids a second owner forbids
posting both.

What is left open, and is recorded as out of scope: the routing label
(`resultado`) and the vocabulary of the skill's `output` schema (`outcome`,
`evidencia`) are still two words for one concept; and
`announceFinishedExecution` still announces a finished round from
`current_node_id` against `final_nodes` alone, without looking at the verdict.

### A report that is not valid JSON runs the node again

The refusal above is about a report's **shape**. A report whose **syntax** is
broken is a different fact: the session printed the whole entry and lost it to a
missing comma (data-engineering-factory#66, 1 run in 80). Until t1580 the parser
read that as "no block", `/finish` carried no `output`, the control plane
refused the empty object, and the job blocked on the first occurrence with a
reason that sent the operator to the node's contract — which was not at fault.

Now the dispatch reclassifies the session (`packages/runner/src/dispatch/invalid-report.ts`)
when all of these hold: the engine reported `completed`; the job has a resolved
node whose `contract.output_schema` is a non-empty object (the prompt asked for
the block); no usable `` ```resultado `` block was found; the **last** object
block of that fence does not parse (`describeUnparseableReport`); and the
session raised no question. That happens before the artifact upload and the
worktree release.

The session is closed `failed`, with `failure_kind: "invalid_report"` and the
parse failure in `error`, and no `output`. Nothing is uploaded, no transition,
block or question is posted, the tree is released with `keep: true`, and the
dispatch rejects with a `DispatchError` — so the job stays on its node, unblocked,
and the next tick runs it again. The cap is the ordinary one above: the closure
counts toward `max_consecutive_failures`, sharing the budget with failures and
timeouts, and the reason that stops the job says the report was not valid JSON
and that running the node again is the remedy. The retry gets no feedback about
the parse error.

Unchanged: valid JSON that fails the schema is still refused on the first
occurrence; a session with no block at all, a valid block followed by garbage,
and a block that parses but carries an unusable `resultado` all behave as
before. A gate with two exits whose block does not parse is now retried instead
of raising a routing question.

### ...and what an accepted report earns, in order

That gate is also what a node's **declared outputs** ride inside of (t371).
`advance()` does three things, in this order and inside one function on purpose:

1. **the shared bench** advances onto the commit an integration report named
   (t273, above);
2. **the declared outputs** are delivered — every entry of the node's
   `external.outputs`, to the tool on the server the map names
   ([mcp-client.md](mcp-client.md) §8);
3. **the transition** is published.

The order is the guarantee, and doing it beside the call site rather than inside
it would make it a convention. Above step 2 is a report the control plane
**already accepted**, which is what makes a delivery reviewable at all (RF-33);
below it is the move, which may not be published while a declared output is still
unwritten — a job moved off this node is a job whose delivery the log claims was
made. And a report the control plane refused never reaches `advance()` at all, by
the five conditions above, so "nothing leaves this machine on the back of a
refused report" holds structurally rather than carefully.

A delivery that could not be made stops the job exactly as a stale bench does:
the eighth block (`blockForExternalOutputFailure`), a reason naming the node, the
output, the server, the tool and the last error, and `{blocked: true, reason}`
back to the controller. A delivery on a node the map marked `unsafe_to_retry`
does something no other failure in this file does — it calls a **person** instead
of retrying, and the answer to that question can settle the job with **no session
at all**, which is this callback's third ending
([human-escalation.md](human-escalation.md) §7).

### Every call has a deadline

A control plane that is down answers, and every method of the client already
knows what to do with the answer. The case that was missing is another: a control
plane that **accepts the connection and writes nothing** — a stuck process, a
proxy that held the request. With no deadline the call waits forever, and with it
the `tick()` that made it, the loop that waits for the tick and the shutdown that
waits for the loop.

There is a single HTTP mechanism for every client of the runner
([`http-client.ts`](../../packages/runner/src/controller/http-client.ts)), and it
does three things: it puts a deadline on every request, it reads the **status
before** decoding the body (a discipline with a single owner —
whoever answers an error is not always the control plane, and a 502 in HTML
cannot become a raw `SyntaxError`) and it returns the error **the caller**
built.

| Deadline | Default | Who configures it |
|---|---|---|
| Any call to the control plane | 30 s | `--request-timeout-ms` |
| A heartbeat beat | the heartbeat's own interval (the smaller of `ttl/3` and 60 s) | derived, not configurable |

The heartbeat has a shorter deadline because it has a natural window: whoever
arms it knows how often the next beat falls due, and a beat still in the air when
the next one falls due renews nothing any more. For the same reason, **a beat
that did not come back is skipped, never overlapped** — otherwise a stuck control
plane would pile up one open request per interval, for the whole session.
Skipping costs one beat, and the TTL already tolerates two.

A call that runs past its deadline rejects with `AbortSignal.timeout`'s
`TimeoutError`, with no new type for anybody to catch. Nothing is retried here:
the failed tick is recorded and the loop asks again at the next interval, which
is the retry mechanism that already existed.

### Stopping always ends, and leaves no orphan session

Stopping a runner is a request, and it has three stages:

1. **The first SIGINT/SIGTERM.** The loop stops **scheduling**: no new tick is
   born. The dispatch in flight carries on — killing a live session from outside
   would leave a process writing into the worktree with nobody to report what it
   did.
2. **The grace period.** `--shutdown-grace-seconds` (default **120 s**) is how
   long that dispatch has to finish on its own. Once it is spent, the live
   session is cancelled.
3. **The second SIGINT/SIGTERM.** It waits for nothing: it cancels right there.

Cancelling reuses the path the dispatch already had for an end conducted by the
adapter — `cancelled` becomes `travada` in the taxonomy, the **worktree is
preserved** (a cancelled session did not conclude), the lease comes back through
the controller's `finally` and the final error is the `DispatchError` the loop
already records. Nothing new is written about "how a cancelled session is
closed": there is simply one more caller of what already existed.

Below that, every adapter registers a `process.on('exit')` while it has a live
session and signals SIGTERM to the process group on the way out. It is the safety
net for the exits the three stages above do not cover — an uncaught exception
somewhere else, a bare `process.exit()`. It is SIGTERM and nothing else:
`'exit'` is the process's last synchronous turn, and there is no event loop left
to escalate to SIGKILL five seconds later.

**The honest limit is still a limit:** a `SIGKILL` on the runner itself runs no
JavaScript at all, `'exit'` does not fire, and nothing inside this process
prevents that orphan. What stands against it is the lease expiring on the server
and the job going back to the queue (D5).

### A subgraph node opens no session (t638)

A job standing on a `node_type: "subgraph"` node never reaches an engine. The
dispatch reads the job's graph version once, right after the settle-without-a-
session step of t371; when the node is a subgraph node it hands the job to
[`subgraph-run.ts`](../../packages/runner/src/dispatch/subgraph-run.ts) and
returns its outcome — no worktree is cut, no adapter is called, no token is
spent. Every other node goes on to `resolveSessionPlan`, which is handed the node
already resolved so the version is read once.

The dispatch **reconciles**, keeping no state between ticks: the children of
this node (`parent_node_id` equal to it, in `sibling_position` order) against
the count the node expects. Fewer: it opens the missing ones, in element order,
sequentially, each `POST /v1/jobs` carrying the parent pair, the parent's
`execution_id`, the called class's current version and initial node, and — for
an ordered fan-out — `depends_on` naming the previous child. Equal, some not
arrived: it writes nothing. Equal, all arrived: it records the node's output as
one `completed` session on the pseudo-engine `subgraph` and takes the node's
single edge (none, for a final node). More: it blocks. A crash between the finish
and the transition is repaired by the next dispatch, which finds the stored
report and only transitions. The placeholder grammar is
[`subgraph-map.ts`](../../packages/runner/src/dispatch/subgraph-map.ts)'s, pure.

The refusals that reproduce on every retry — an unregistered class, a
placeholder that does not resolve, a `fan_out.over` that is not a list, a 4xx
from the control plane, too many children, a node reached a second time — block
the job with a reason naming the node. A 5xx or a network error throws into the
same bounded pre-session decision as every other read before a session
(`pre-session-retry.ts`), and a dispatch that completed resets that streak.

**The wait.** Once its children exist the parent reads `dispatch_hold:
"children"`. `ControlPlaneClient.listReleasedJobs` drops every held job — so a
waiting parent costs no `POST /v1/leases` per tick — and the core's `job_held`
refusal stays the backstop. When the last child arrives the hold clears, the
parent is leased like any job, and the dispatch above resumes it.

**The children watcher.** A child that is blocked or cancelled never arrives, so
the hold would never clear and nothing would ever look at the parent again.
[`watch-children.ts`](../../packages/runner/src/controller/watch-children.ts) is
the one place that does: the `Controller` awaits it at the start of every tick
(an error lands in `lastWatchError` and never stops the tick), and one pass
reads the project's board, takes every job that is not blocked or cancelled, is
held by its children and has a child that is blocked or cancelled, checks — on
its graph version, read once per version — that the node it stands on is a
subgraph node, and blocks it naming the node, the first problem child in
position order, its position and its cause. A blocked parent is skipped, so a
pass is idempotent. It never advances, unblocks or cancels anything: a person
unblocks the parent once the child is resolved, and cancelling the parent
cascades to the open children through the core. `cli/run.ts` wires it.

### Zero database access

Nothing in `packages/runner` imports a SQLite driver or any module of
`packages/core/src/db`. The rule is checked statically by
[`scripts/check-single-writer.mjs`](../../scripts/check-single-writer.mjs), which
runs in the lint over the whole repository, and it is exercised in the end-to-end
test: the control plane comes up as a **separate process**, and the only surface
between the two is the HTTP port.

And on another **machine**:
[`cross-machine-dispatch.e2e.test.ts`](../../packages/runner/test/controller/cross-machine-dispatch.e2e.test.ts)
brings the binary up with `CARTOGRAFO_HOST=0.0.0.0`, reaches it over the
interface's real IPv4 address (not `127.0.0.1`) and runs the whole cycle —
granting, heartbeat, release — presenting **only** the credential pairing issued.
It is what turns the configurable `CARTOGRAFO_HOST` into a proven path, and
not an option nobody ever exercised. Where the machine has no external IPv4
interface, the test skips instead of failing: what it would report there is the
absence of a network, not a regression.

---

## 5. Endpoints

All under `/v1`, all demanding
`Authorization: Bearer <token>` — the runner presents a credential on every call,
like any other client of the API. Granting records `lease.granted`
and every lease the sweep kills records a `lease.expired`, both in the
transaction that writes the row. What is still without a trace is the ordinary
**release**, and for want of a type in the taxonomy — the item left over in §7.

The runner's credential is **its own**, issued at pairing, and the
"who calls" column below is contract, not convention: whoever pairs, revokes and
sees the whole fleet is the operator (a `usuario` credential), and the runner
only reaches the four routes of its own dispatch, `GET /v1/jobs`, the three
through which it reports what its own machine is — the model catalogue
(`POST /v1/engines/:name/models`, t166) and the probe pair
(`POST /v1/runners/:id/probes` and `GET /v1/runners/:id/rechecks`, t401) — the
one on which it records a call to an external MCP server
(`POST /v1/jobs/:id/external-calls`, t370) and the one on which it uploads the
file a session's contract declared as its output
(`POST /v1/sessions/:id/artifacts`, t423): ten routes in all. The
runner's route list is literal
([`auth.ts`](../../packages/core/src/auth.ts)): a new route is born outside it,
and that is how `GET /v1/runners` is the operator's without anything having been
written to refuse it — through the same door `GET /v1/executions` and
`GET /v1/sessions` already stay outside.

The dispatch's session writes are **not** among those ten. `POST /v1/sessions`,
`PATCH /v1/sessions/:id/finish` and the settlement pair of t1339
(`GET`/`POST /v1/sessions/:id/artifact-settlements`) are called with the
operator token the dispatch is wired with (`options.ts`), and the runner
credential does not reach them (t1340 left `RUNNER_SURFACE` untouched).

| Method | Route | Who calls | What it does |
|---|---|---|---|
| `POST` | `/v1/runners` | operator | Pairs a runner. `201` the first time — with `token`, the runner's credential, returned exactly once —, `200` (idempotent) with `token: null` if the `id` already exists. Body `{id, name?, serves?}`, where `serves` is `{all, project_ids, skipped_project_ids}` — a boolean and two lists of positive integers, all three keys required, stored sorted and de-duplicated, ids not checked for existence (t1534). A `serves` that is absent or `null` keeps the stored value; any other replaces it. Anything malformed is `400 invalid_serves` and nothing is written. Every runner row the API returns carries `serves`, `null` for a runner that never declared it. |
| `GET` | `/v1/runners` | operator | Lists the fleet with each runner's health: `active_leases`, `last_heartbeat` (the largest `heartbeat_at` of **any** lease it ever had) and `last_expiration` (`{job_id, expires_at, expiration_reason}` of the last one that ran out, or `null`). All derived from the `lease` table. Since t401 each row also carries `probe`: the machine's latest self-report, or `null` if it never sent one. Since t1974 `probe.tool_surface` sits beside `probe.mcp`: `{supported: false}` (unknown, never closed) or `{supported: true, closed, mechanism, closed_by, outside: [{name}], not_closed, reason}`, with the reading rules under "One probe per runner". Since t2197 `probe.session_environment` sits beside it: `{supported: false}` or `{supported: true, closed, mechanism, passed, declared, not_closed, reason}`, names only. Since t491 it lists the PRESENT fleet and not every row ever paired — `status = 'active'` and `last_seen_at` within 180 seconds, computed in the query and never by a sweep. The runner refreshes `last_seen_at` by re-calling `POST /v1/runners` once per loop iteration; since t1534 a granted lease and an accepted heartbeat refresh it too, in the lease's own transaction, so a runner holding a session stays listed while its beats arrive. That refresh never moves the stamp backwards and never changes `status`; a release, a refused grant and an expiry do not refresh it. Each row also carries `serves` (t1534), and the rule for reading it is: **a runner serves project P when `serves` is not null, P is not in `skipped_project_ids`, and (`all` is true or P is in `project_ids`).** `GET /v1/runners/:id`-shaped reads (`/probes`, `/rechecks`, pairing) are deliberately NOT filtered, so a machine that went quiet is revived by its next call instead of meeting a false `404`. |
| `POST` | `/v1/runners/:id/revocations` | operator | Revokes every live credential of that runner. `200 {revoked: <how many>}`, including `0`: calling again is not an error. |
| `POST` | `/v1/runners/:id/retirements` | runner or operator | Says that this machine is stopping: `status = 'retired'`, so it leaves `GET /v1/runners` at once instead of after the liveness deadline. `200 {runner}`, and `200` again on the second call — a stop reported twice is not an error. `404 unknown_runner` for an id nobody paired. Scoped in the handler like `/probes`: another runner's `:id` is `403 out_of_scope_credential`. It retires an identity and revokes no credential; nothing is ever deleted. |
| `POST` | `/v1/leases` | runner or operator | Claims the expired ones and tries to grant. `201` with the lease, or `200` with `{lease: null, reason}`. A grant also refreshes the owning runner's `last_seen_at` (t1534). |
| `POST` | `/v1/leases/:id/heartbeats` | runner or operator | Renews the deadline. Optional body `{ttl_seconds}`; without it, the lease's TTL is kept. Also refreshes the owning runner's `last_seen_at` (t1534). |
| `POST` | `/v1/leases/:id/releases` | runner or operator | Closes the lease and gives the slot back immediately. |
| `GET` | `/v1/leases` | runner or operator | Lists, with `project_id`, `runner_id` and `status` filters. No pagination at this stage. |
| `POST` | `/v1/runners/:id/probes` | runner or operator | Reports what that machine is: `{cli: {available, version, authenticated}, mcp: {supported: false} \| {supported: true, servers: [{name}], origin, resolved_at}, tool_surface: {supported: false} \| {supported: true, closed, mechanism, closed_by: [string], outside: [{name}], not_closed: [string], reason: string \| null}, session_environment: {supported: false} \| {supported: true, closed, mechanism, passed: [string], declared: [string], not_closed: [string], reason: string \| null}, workspace: {working_dir, working_dir_resolved, is_git_repo, worktrees_root, worktrees_root_resolved, worktrees_root_exists, worktrees_root_writable}}`. Since t1974 `tool_surface` is the adapter's static tool-surface audit: an omitted key (an older runner) is stored as `{supported: false}`, which means unknown and never closed; a malformed one is `400 invalid_body` naming the dotted field (`tool_surface.closed`, ...) and writes nothing, so a pending re-check stays pending; extra keys on `{supported: false}` are ignored. Since t2197 `session_environment` follows the same rules (omitted is `{supported: false}`; malformed is `400 invalid_body` naming `session_environment.<field>`, and writes nothing). Latest wins: one probe per runner, replaced whole, so a supported audit followed by an unsupported one leaves nothing of the first. Storing it also stamps `served_at` on whatever re-check was pending for that runner, in the same transaction — which is why there is no route acknowledging one. |
| `POST` | `/v1/runners/:id/rechecks` | operator | Asks that runner to report again on its next loop iteration. `201` the first time; `200` with the SAME row while it is still pending, so an operator asking twice never queues two. Operator-only by omission, on the reasoning `GET /v1/runners` above already states. |
| `GET` | `/v1/runners/:id/rechecks` | runner or operator | `{recheck: null}`, or the pending `{id, runner_id, requested_at, served_at: null}`. The runner polls it on its own loop, at the dispatch interval: there is no second interval knob and no push channel. |
| `POST` | `/v1/jobs/:id/external-calls` | runner or operator | Records one call to an external MCP server (t370, RF-37). ONE route for both phases, told apart by the body: no `call_id` opens the intent (`201`, with `finished_at`/`outcome`/`result_summary` all `null`), a `call_id` closes that row (`200`). `404 not_found` for a `call_id` that is unknown or belongs to another job, `409 external_call_already_completed` for one that already has an outcome. Both summaries are truncated to 1 KiB **by the server**. |
| `GET` | `/v1/jobs/:id/external-calls` | operator | Lists what was called for one job, oldest first. Operator-only by omission, on the reasoning `GET /v1/runners` above already states: this dispatch never reads its own call history back. A row still carrying `outcome: null` well after `started_at` is a call nobody closed — "unknown" is the reader's conclusion and never a stored value. |

### The scope of the runner credential

The credential is born at `POST /v1/runners` (`201`), in the bootstrap token's
format: 32 random bytes in hex, returned once, kept only as a SHA-256 digest. It
is refused with `403 out_of_scope_credential` in two situations, and the
difference between them matters:

- **Outside the route list** — the list is literal, in
  [`auth.ts`](../../packages/core/src/auth.ts), and it holds for all the rest of
  `/v1`: proposals, skill import, graph mutation, the event stream. A new route
  does not come in by prefix; it comes in because somebody wrote it there.
- **Outside its own identity** — inside those routes, the credential holds for
  **one** `runner_id`. Asking for a lease for another runner, beating a heartbeat
  or releasing another's lease, listing another's leases, reporting another's
  probe or reading another's pending re-check, are all `403`.
  `GET /v1/leases` with no filter is filled in silently with the credential's
  runner; with the filter pointing at another, it is refused.

Revoking (`POST /v1/runners/:id/revocations`) stamps `revogada_em` and nothing
else: the dead token falls into `401 invalid_credential` on the very next
request, along with the tokens that never existed. There is no reissue under the
same `id` — recovering a revoked runner's access means pairing it with a new
`id`.

The body of `POST /v1/leases`:

```json
{
  "runner_id": "runner-a",
  "project_id": 3,
  "job_id": 42,
  "runner_cap": 2,
  "project_cap": 4,
  "ttl_seconds": 30
}
```

Both caps arrive **as a parameter on every request**, not as persisted
configuration: no ticket on the board creates a project configuration table yet,
and inventing one here would be scope nobody asked for. The day one exists, the
default starts coming from it and the parameter becomes an override.

Error codes:

| Situation | Code | `error` |
|---|---|---|
| A runner `id` that is absent or empty | `400` | `id_required` |
| A request field absent or of the wrong type | `400` | `invalid_body` (with `field`) |
| A malformed `serves` on `POST /v1/runners` | `400` | `invalid_serves` (with `field`: `serves`, `serves.all`, `serves.project_ids` or `serves.skipped_project_ids`) |
| An invalid listing filter | `400` | `invalid_filter` (with `field`) |
| A `runner_id` that is not paired (a lease request or a revocation) | `404` | `unknown_runner` |
| A lease that does not exist | `404` | `unknown_lease` |
| A runner credential outside its routes, or acting for another runner | `403` | `out_of_scope_credential` |
| A heartbeat or a release over a lease that is not `ativa` | `409` | `lease_not_active` (with `status`) |

A refusal by a cap or by a job already leased does **not** appear in this table:
it is a `200` with a `motivo`, for §3's reasons.

Implementation: [`routes/runners.ts`](../../packages/core/src/routes/runners.ts),
[`routes/leases.ts`](../../packages/core/src/routes/leases.ts),
[`auth.ts`](../../packages/core/src/auth.ts),
[`repositories/runners.ts`](../../packages/core/src/repositories/runners.ts),
[`repositories/leases.ts`](../../packages/core/src/repositories/leases.ts),
[`repositories/credentials.ts`](../../packages/core/src/repositories/credentials.ts),
[`controller/`](../../packages/runner/src/controller). Only `src/db/` touches the
SQLite driver (D1); repositories and routes are handed the database already open.

---

## 6. `job_id` is an opaque integer

`POST /v1/leases` **does not read the `job` table** and has no FK to it. The
original reason was build order (the table came first, and has since
landed in migration `0003`), but the cut stays for the design reason — the same
choice made for `graph_version_id`. Tightening the FK later is additive,
and it belongs to the ticket that wires the two sides together.

The division of responsibility that produces is, in fact, the correct one:

- **eligibility** (is the job blocked? which node is it on?) is decided by
  `GET /v1/jobs`, consulted by the controller **before** asking for the lease;
- **exclusivity and capacity** are decided by `POST /v1/leases`.

---

## 7. What this layer does not do yet

Every item here is another ticket's declared scope, not an oversight:

- **No event for the release.** The emission of
  [`lease.granted`](../../specs/events/schemas/lease.granted.schema.json)
  and [`lease.expired`](../../specs/events/schemas/lease.expired.schema.json)
  is switched on — the columns already carried everything the
  two events ask for (`runner_id`, `job_id`, `expires_at`,
  `expiration_reason`), and it was a direct mapping. **What is left over is the
  bigger gap:** the taxonomy does not declare `lease.released`, and the
  reference reducer
  ([`reconstruct-state.mjs`](../../specs/events/reducers/reconstruct-state.mjs))
  projects `leases` with `active`/`expired` alone. The table has three states, so
  either the taxonomy gains a `lease.released`, or the event projection stays
  blind to the ordinary close — which is the most common case of all. Growing the
  taxonomy is a separate decision; the two types that are switched on
  already had a contract and did not touch it.
- **Really opening a session** through the `EngineAdapter` — `despachar` is an
  injected callback. **Built:**
  [`createClaudeCodeDispatch`](../../packages/runner/src/dispatch/dispatch.ts) is
  an implementation of that callback — it opens the session, records
  `session.opened` and `session.finished`, and turns an escalation request into a
  question through the API ([human-escalation.md](human-escalation.md)). The
  controller still does not know an engine exists: nothing in this file changed
  for that to happen, which was the point of the seam. **Closed:** the
  node's instruction comes from the registered graph, no longer from a literal —
  [`resolve-node.ts`](../../packages/runner/src/dispatch/resolve-node.ts) reads
  the snapshot once per dispatch and
  [`render-skill-instructions.ts`](../../packages/runner/src/dispatch/render-skill-instructions.ts)
  fetches the pinned skill, checks the hash (a pin that does not match does not
  dispatch, D4) and renders the instructions, the node's contract, the checks and
  the permissions into the session. The **permissions** the manifest declares
  started holding in the same movement. **Closed:** the two holes left
  in that same seam — `resolveInput`, which resolved `{}` and made every
  placeholder fail closed, now reads the real projection
  ([`GET /v1/jobs/:id/context`](../../packages/core/src/domain/context.ts),
  through
  [`resolve-input.ts`](../../packages/runner/src/dispatch/resolve-input.ts)), and
  the work node, which received an `output_schema` in the prompt and was never
  taught to return anything in it, now closes the turn with a `resultado` block
  ([`result-protocol.ts`](../../packages/runner/src/dispatch/result-protocol.ts))
  that the dispatch sends to `/finish` as `output` — which is exactly what the
  next node's projection reads. **Corrected:** what a session receives
  today is four things, each with its own label — the manifest's body already
  interpolated, the **values** the skill's `input` names (the
  `### Valores de entrada` block, cut at 64 KB with a marker and a pointer to
  `GET /v1/jobs/:id/context`,
  [`render-input-values.ts`](../../packages/runner/src/dispatch/render-input-values.ts)),
  the node's `contrato` labelled as documentation, and the pinned skill's
  `output` labelled as what `/finish` checks (D9). Before that the session saw
  only the placeholders the manifest had remembered to cite, and was introduced
  to the node's `saida_schema` as though it were the validator — which it is not
  ([graph.md](graph.md)). What is still pending through the same hole is the
  **budget the skill declares**: the session has two watchdogs (a wall
  clock and silence), with the manifest declaring `orcamentos` and the runner
  resolving by the smaller of the two
  ([`resolveBudget`](../../packages/runner/src/engine/resolve-budget.ts)), but
  whoever dispatches still uses the runner's ceiling — the field exists in the
  manifest and nobody reads it into the dispatch. It is one line in the same seam
  that opened, and it belongs to whoever feels the pain.
- **Advancing a node and the end of a traversal** — also closed, and
  cited here because both were gaps of this layer. A session that ends clean and
  does not escalate makes the transition POST itself, down the edge the graph
  dictates: a single exit goes straight through, a gate with two or more exits
  reads the fenced `resultado` block the session emitted, and a result that
  matches no edge becomes a question for a person (`ator.tipo: "sistema"`)
  instead of a failure. And `listarTrabalhosLiberados` started filtering by
  `concluido` as well as `bloqueado`: the field comes out of `GET /v1/jobs` since
  derived from `current_node_id` against the version's `final_nodes`, and
  without reading it a job that landed on the final node stayed a candidate
  forever — the controller redispatched it to the same node on every tick.
- **The runner's life-cycle hygiene** — **closed**, and cited here
  because all three halves were gaps of this layer. (1) Every `EngineAdapter`
  drops the session's heavy state as soon as it ends — the `ChildProcess`, the
  caller's listener, the buffers and the timers — keeping only the terminal
  `SessionStatus` per id, which is what invariant 3 of the frozen contract
  (`getStatus` answers after `onFinished`) actually demands; a long-lived runner
  stopped growing with every dispatched job. (2) `GitWorktreeManager.release()`
  runs `git status --porcelain` before removing: a session that ends **finished
  but with a dirty tree** has its tree **retained** and the job **blocked** by
  [`POST /v1/jobs/:id/blocks`](../../packages/runner/src/dispatch/dispatch.ts)
  with the tree's path in the reason, and does not advance — the old premise
  ("what was committed already lives in the branch's history") only held while
  the session committed, and nothing obliges it to commit. No new field in
  `/finish`: that route's vocabulary is the glossary's (D20). (3)
  [`cartografo-runner prune`](../../packages/runner/src/cli/prune.ts) collects
  what is left over — `ticket-<id>-<hex>` directories that `git worktree list`
  recognizes and `ticket-<id>` branches —, asking the control plane, job by job,
  whether it is `concluido` (D1: the runner asks, it never guesses). `bloqueado`
  is **not** a signal of an ending: an unblocked job carries on from the same
  node, with a fresh tree. A branch goes with `git branch -d` and never `-D` —
  `concluido` says the traversal reached a final node, and says nothing about the
  commits having been merged —, and a refusal for "not merged" is an ordinary
  result, reported and with no effect on the exit code. **What is still out:** a
  TTL/expiry for the adapters' map of terminal statuses, reconciling a dirty
  session on its own (committing or discarding on somebody's behalf), a `--json`
  output for `prune` and scheduling built into it — whoever operates arms the
  cron outside, the same posture as the rest of this CLI. And `git worktree
  prune`, git's own, is still another command: it reconciles an orphaned record
  of a directory deleted by hand, which this one does not do.
- **Local mode** (evaluating a directory with no control plane): it has no schema
  and no acceptance criterion written anywhere in the repository. Revisit when
  there is a concrete use case.
- **A cap configuration table** per runner or per project (§5).
- **A sweep of the expired ones decoupled from the dispatch** (§3). What is
  closed here is not the trigger but the **visibility**: `GET /v1/runners` (§5)
  and the screen's `/runners` page show, per runner, how many leases it holds,
  when it was last heard from and which job it lost to the TTL — and
  [`multi-runner-fleet.e2e.test.ts`](../../packages/runner/test/controller/multi-runner-fleet.e2e.test.ts)
  demands the whole cycle with a runner that stops beating. A routine that sweeps
  with nobody asking for work is still another ticket's scope.
- **A liveness signal independent of the lease.** `ultimo_heartbeat` and
  `ultima_expiracao` come out of the `lease` table alone: a paired runner that
  never picked up work is, to this control plane, indistinguishable from one that
  is down. A runner ping is additive, and it belongs to the ticket that feels the
  pain.
- **A WIP limit per stage of the graph** — here there is only the blunt cap on
  concurrent sessions.
- **Reissuing a credential for an already paired `id`.** Pairing closed the
  issuing at pairing and the revocation (§5), but only the `201` path issues: a
  runner that was revoked or lost its token comes back by pairing a new `id`. A
  rotation route is additive, and it belongs to the ticket that feels the pain in
  practice.
- **A scope per project or per graph node.** The runner credential's scope stops
  at "this family of routes, as this runner". A paired runner can still compete
  for work of any `projeto_id` it declares.
- **A limit on attempts** (rate limiting, blocking after N invalid or
  out-of-scope credentials). Nothing in this layer counts attempts.
