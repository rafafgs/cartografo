# cartografo

> Draw, execute and evolve a work graph per problem class. You declare the
> problem; the system draws the map.

cartografo is a self-hosted orchestrator for agent work. A problem class — a
kind of job you do over and over — becomes a **graph**: work nodes that produce
something, gate nodes that check it, edges that route on the outcome. Jobs
travel that graph, agent sessions do the work at each node, and everything the
traversal did is recorded. Between rounds an evaluator reads that record and
**proposes changes to the graph itself**, which a human approves or rejects.

The unit of reuse is the process, not the prompt.

## The idea

Two ways of doing graph engineering are common today: drawing the topology by
hand for each case (LangGraph and the like), or fixing one graph per domain and
living with it. The middle is missing — a system that **generates and evolves**
a graph per problem class while keeping the governance a fixed graph gives you.

That middle is what this is. A person declares the problem. The system queries a
registry of capabilities — skills that each declare a contract — synthesizes a
graph of steps, validates that graph at a gate, and executes it with the path
**frozen**: the only decisions in flight are the gates' (passed, failed, escalate
to a human). Afterwards an evaluator reads the log — where a queue formed, where
a human was pulled in, where work went round in circles — and proposes a new
version of the graph. The human works the exceptions and decides the mutations.

## How it works

**The graph is data, not code.** One JSON document declares the nodes, the edges,
the entry and the exits, and every node's contract: what it takes, what it
produces, and how what it produced is verified.
([`docs/spec/graph.md`](docs/spec/graph.md))

**Frozen during a traversal, versioned between them.** A node does not pick its
own path at run time — that is a loop with decorations, with neither
reproducibility nor an audit trail. Synthesize, freeze, traverse, learn from the
log, mutate the next version. Each version is identified by the canonical hash
of its document, so the same graph imported into two control planes gets the
same id.

**A contract per capability, not a prompt.** Every skill declares its input, its
output and the checks that verify what it produced — deterministic (a command
that must exit clean) or agentic (a judgement with required evidence). With no
contract a synthesizer composes by hallucination; with one, composing a graph is
matching contracts.

**Explicit state, never a shared window.** What is shared is the board and the
event log. Each node receives a projection of the state, not a conversation
history. A common context window recreates the degradation of a long session.

**Proposals are a human gate.** The evaluators — one reading flow, one reading
cost — deposit proposals. Nothing applies itself. A model approving the proposal
its own evaluator wrote would close the learning loop with no judge outside it,
which is the one thing the loop is for.

The pieces that follow from that: a **capability registry** (skills with
contracts), a **synthesizer** (declared problem to proposed graph), a **graph
validation gate**, an **executor** (traversal, queues, escalation), an
**evaluator**, and **process memory** (graphs versioned per problem class).

**An honest limit.** This adapts to any problem where each step's contract can be
written down. Where no intermediate verification is possible there is no gate,
and with no gate the graph is decorative. The ceiling is verification density,
not intelligence.

## How to run it

Two things to know before the first command. Both follow from what this is — a
local orchestrator that hands a model a terminal — and not from a defect in it.

**The agent gets only the environment it was given, by a closed list.** An
agent session starts from an empty environment
([`packages/runner/src/engine/environment.ts`](packages/runner/src/engine/environment.ts)).
It receives the toolchain names (`PATH`, `HOME`, locale, proxy, ...), the
engine's own sign-in names (for claude-code, `CLAUDE_SESSION_VARIABLES` in
[`packages/runner/src/engine/command.ts`](packages/runner/src/engine/command.ts)),
and the names you declare: for every session of a runner in
`CARTOGRAFO_SESSION_ENV`, as a comma list such as
`CARTOGRAFO_SESSION_ENV=GIT_AUTHOR_NAME,GIT_AUTHOR_EMAIL,SSH_AUTH_SOCK`, or for one
skill in its manifest's `permissions.env`. **Upgrade step:** anything a session
relied on inheriting, including the git identity variables, `SSH_AUTH_SOCK` and
cloud credentials, is no longer passed and has to be declared in one of the two.
What this closure is not:

- **Not an operating-system boundary.** The session runs as your user and can
  read files under your `HOME`: credential files, `~/.ssh`, `~/.aws`, the
  engines' own config.
- **The engine's sign-in keys are visible** to the session and to every command
  its tools run; for copilot that includes `GH_TOKEN` and `GITHUB_TOKEN`, which
  are general GitHub tokens.
- **A proxy URL may carry a password** (`https://user:pass@proxy`), and the
  proxy variables are on the toolchain list.
- **A shell profile can bring variables back.** Measured on claude-code: its
  Bash tool's zsh reads `~/.zshenv`, and what that file exports reaches the
  command; `.zprofile`, `.zshrc` and `BASH_ENV` did not
  ([`docs/research/session-environment-measurements.md`](docs/research/session-environment-measurements.md)).
  Keep credentials out of `~/.zshenv`.
- **Stdio MCP servers no longer inherit anything** beyond the closed set and
  the env each server declares.

Keep starting the runner from a shell scoped to what the work needs. The full
statement is in [`docs/formats/engine-adapter.md`](docs/formats/engine-adapter.md),
"The closed session environment".

**Session transcripts are stored as the agent printed them.** The `transcript`
column ([`packages/core/src/repositories/session.ts`](packages/core/src/repositories/session.ts))
keeps the output whole, under a byte ceiling, and nothing redacts, scrubs or
masks it on the way in: if a command echoed a credential, that credential is at
rest in `.cartografo/cartografo.db`. Treat that file the way you treat a shell
history or a CI log. The same goes for a file a session uploads: an artifact is
stored exactly as it was received, under no redaction of any kind
([`docs/spec/artifacts.md`](docs/spec/artifacts.md)), and nothing ever deletes
one.

Neither is closed by a list of allowed tool names.
[`packages/runner/src/engine/permission-policy.ts`](packages/runner/src/engine/permission-policy.ts)
says in its own header where its enforcement stops, and
[`docs/formats/engine-adapter.md`](docs/formats/engine-adapter.md) writes the
residual gap down under "The session's permissions". Both are worth reading
before you decide what to point this at.

What *is* closed: the control plane listens on `127.0.0.1` by default and opening
the port is a decision you take; every `/v1/*` route sits behind one credential
gate; and the database keeps only the hash of that credential, never the
credential.

### Quick start

From a clean checkout to a registered graph, in three commands:

```bash
npm install                                                   # 1
npx cartografo up                                             # 2 (leave it running)
CARTOGRAFO_TOKEN=<the token from step 2> \
  npx cartografo import factory-graphs/software-development   # 3 (another terminal)
```

Step 2 is the product, not just the server. It creates
`.cartografo/cartografo.db`, applies the migrations, serves HTTP on
`127.0.0.1:4317` and prints `cartografo.ready` — and then starts one local
runner as a child process of its own. It asks nothing and blocks on nothing;
`Ctrl-C` takes both down together. On the **first** start against a new
database the readiness line also carries a `bootstrapToken` — the operator
credential, shown once and never again, since only its hash is stored. Lost it?
Delete `.cartografo/` and start again for a fresh one.

That local runner works in `~/.cartografo/workspace`, which step 2 creates as an
empty git repository the first time, cutting each session's worktree into
`~/.cartografo/worktrees`. Both paths are settings, not constants: `PATCH
/v1/settings` points them anywhere you like, and a `workspace_root` you changed
is never written to. Want fewer processes still? `--no-runner` leaves the
runner out, and what is left is the control plane on its own.

Step 3 registers the bundled graph, checking each pinned skill hash first, and
prints the recorded `graph_version.id`. `npx cartografo status` then lists
`software-development` among the classes, and `npx cartografo jobs` is the board.

**The checkout in step 1 is not optional yet.** `cartografo` is a single
publishable package carrying all five commands (D23, D27), so
`npm install -g cartografo` really does put every one of them on `PATH` — which
is also how step 2 finds the runner it starts — and step 2 works
from any empty directory. Step 3 does not: `factory-graphs/` is a directory of
this repository and is not shipped inside the package, so `import` has nothing
to point at without a clone. Making the whole sequence work from a bare install
— deciding whether the example graphs ship, are fetched, or are generated — is
its own ticket.

A runner configured differently — another repository, another engine, another
project — is still its own command, started by hand beside a `cartografo` that
was told not to start one (and one such runner can serve several projects at
once with `--projects` or `--all-projects`, below):

```bash
CARTOGRAFO_TOKEN=<the token from step 2> \
  npx cartografo-runner --project 1 \
    --working-dir ~/proj --worktrees-root ~/proj-worktrees    # with `npx cartografo --no-runner`
```

For the slower way round — the same commands, plus putting real work on the graph
and reading the system when that work stops moving —
[`docs/getting-started.md`](docs/getting-started.md) walks it one step at a time.

## The commands

**`cartografo`** — the one command that brings the product up, plus `status`,
`export` and `export-history`.

```bash
npx cartografo                                 # control plane + runner
npx cartografo --no-runner                     # the control plane on its own
npx cartografo status                          # server and registered projects
npx cartografo status --json                   # the same, for a script
npx cartografo export software-development     # writes ./software-development.graph.json
npx cartografo export-history --job 41         # writes ./job-41.history.jsonl
```

With no subcommand it is `up`, and the `--no-runner` option belongs to it
whether the word is typed or not. The runner it starts is an ordinary process
with no privilege of its own — the same binary you would have run in another
terminal, found next to `cartografo` itself in the installation it was started
from rather than off your `PATH`, and handed a credential of that startup's own,
which is revoked when it stops. A `SIGINT` or `SIGTERM` goes to the runner first
and waits for it; a second one stops waiting.

What `export` writes is what `import` takes back: importing it elsewhere
produces the same `graph_version.id`.

`export-history` writes a job's — or a whole round's, with `--execution` — story
as JSON Lines: a header with the map version, then every event, session and
question in `id` order, one complete object per line, so a file cut in the
middle still reads to its last line ([the
format](docs/spec/history-export.md)). It goes only one way: there is no
importing a history back, and the file carries the record unredacted.

`cartografo` is also the complete operating surface D26 asks for: reads with
board parity plus every write the retired screen had, each with a `--json` form for a
script.

```bash
npx cartografo jobs                            # the board, one row per job
npx cartografo jobs --state awaiting_you       # only the jobs waiting on a person
npx cartografo job 41                          # one job's timeline, artifacts and sessions
npx cartografo job 40                          # a parent: its children, and which one waits on a person
npx cartografo executions                      # the rounds, and how each one is doing
npx cartografo execution 7                     # one round's jobs, sessions and questions
npx cartografo sessions --job 41               # a job's sessions
npx cartografo transcript 12 --tail 40         # a session's decoded output, tailed
npx cartografo input-requests                  # the escalation inbox (pending, by default)
npx cartografo input-requests --status answered
npx cartografo watch                           # tails every event, live, reconnecting forever
npx cartografo watch --job 41 --until-done     # follows one job, exits 0 when it finishes
npx cartografo examples                        # the bundles this control plane can demonstrate
npx cartografo example run asymmetric-bets     # registers it if needed, opens its demo job
npx cartografo runners                         # the fleet, and whether each one is ready
npx cartografo runners recheck r1              # asks one runner to report about itself again
npx cartografo answer 12 "yes, go ahead"       # answers an escalation; unblocks the job
npx cartografo answer 12 --file answer.txt     # same, reading the text from a file
npx cartografo block 41 --reason "waiting on legal"
npx cartografo unblock 41 --note "promotion released"
npx cartografo cancel 40 --reason "theme dropped"  # for good: the open children go with it
npx cartografo job create --graph sha256:… --input job.json
npx cartografo settings                        # this project's recorded defaults
npx cartografo settings set workspace_root /path/to/a/checkout
```

A job can call another graph, and then the board is a tree. `jobs` has a
`relation` column (`child 2 of #40`, `parent of 3`) and a `hold` column that says
why the control plane will not hand a job to a runner (`children`,
`dependencies`, `cancelled`). `job 40` on a parent prints its direct children in
position order, each with the state the control plane derived for it, and a
`waiting on a person:` line naming the children that have a question open; run
`job` on a child to go one level down. `cancel` is for good and goes down, never
up, so a parent that still has an open child stays held. It is the operator's
hand only: the MCP server has no tool for it.

`watch` is what replaces the board's own live view for a terminal-first flow:
it tails `GET /v1/events/stream`, the same route the screen's board and
interview page used to poll every three seconds, reconnecting on its own past
the first connection. `--job`/`--execution` filter client-side (the route
takes neither), `--since`/`--from-start` pick where it resumes, and
`--until-done` turns it into something a script can wait on instead of
polling `job <id>` in a loop.

`proposals` is the CLI's own version of the inbox page: list and
show plus the four decisions (`approve`, `apply`, `reject`, `revert`), each a
thin call of `/v1/proposals*`.

```bash
npx cartografo proposals list                  # PENDING and HISTORY, in two sections
npx cartografo proposals show 12                # the semantic diff, evidence and metric
npx cartografo proposals approve 12 --by rafael
npx cartografo proposals apply 12 --by rafael
npx cartografo proposals reject 12 --reason "not worth the cost"
npx cartografo proposals revert 12 --reason "the rework doubled"
```

`--by` defaults to the OS user; `approve`/`apply` take no `--reason`, and
`reject`/`revert` require one, checked before any request is sent — the CLI's
own gate, ahead of the control plane's `400 reason_required`. Which actions a
given proposal accepts is left entirely to the control plane's `409`: this is
a thin client, not a second copy of that state machine.

`interview` is the only one that talks back: the interview
page's conversation in the terminal. It asks for a title and a description,
then every question as it arrives — a number or the text for a decision, one
prompt per field for a form, Enter for the default — and prints the map as it
grows. Once the interview is finished, `register` registers the map and
`export <dir>` writes it as a bundle `import` reads back.

```bash
npx cartografo interview                       # start one, answering at the prompts
npx cartografo interview --resume 41           # pick it up again; every answer is on the server
npx cartografo interview --answers answers.txt # one line per prompt, from a file
```

`graph` edits a graph's topology as a file, pushed through the same door the
graph editor page uses — a proposal, created, approved and applied.
`graph propose` diffs the edited file against the lineage's current version,
and `graph versions`/`graph show` read the chain back.

```bash
npx cartografo export nota-curta --out nota-curta.graph.json   # edit the file
npx cartografo graph propose nota-curta.graph.json --dry-run    # the operations and the soundness gate, locally
npx cartografo graph propose nota-curta.graph.json --by rafael  # create, approve and apply
npx cartografo graph propose my-variant.graph.json --graph my-variant --no-apply
npx cartografo graph versions nota-curta                        # the whole chain, oldest first
npx cartografo graph show nota-curta --version <version-id>
```

`--graph` defaults to the file's `problem_class`, which names a base lineage
only — pass `--graph` for a variant. The whole file is proposed (graph-level
fields and the order of `nodes` and `edges` included), so the lineage ends on
the version id a fresh `import` of the file would get. A node's `id` and
`engine` are frozen and refused before anything is sent. A node reads as
renamed only when the old id appears nowhere in the file and the new id appears
nowhere in the current version, so inserting, deleting or reordering nodes
anywhere in the array is fine. A file that repeats a node id is refused.
`--dry-run` prints the resulting version id and sends nothing, and `--no-apply`
leaves the proposal pending; the two do not combine.

**`cartografo-runner`** — pairs with the control plane, then asks for released
work, takes the lease and dispatches an agent session per job, one per tick
(`--interval-ms`, default 2000). One engine per process
(`--engine claude-code|codex|copilot`); it is that engine's CLI, installed and
authenticated on the machine, that actually runs. `copilot` is the GitHub Copilot
CLI: it authenticates through `COPILOT_GITHUB_TOKEN`, `GH_TOKEN` or `GITHUB_TOKEN`
(or a stored login), and its permission policy is tool-level gating, not a
sandbox (`docs/formats/engine-adapter.md`). Copilot can be proven without a
subscription: `npm run spike:copilot:stub` in `packages/runner` runs the real CLI
against a scripted local provider, and the same script with `npm run
spike:copilot` is the credentialed proof.

Every session works in a `git worktree` of its own on a `ticket-<id>` branch.
`--working-dir` is the repository the worktree is cut from; `--worktrees-root`
is where it lands. The second is **mandatory and has no default** — where a
session may write is the operator's decision, never the code's guess — and it
must be a *sibling* of the first, never inside it.

**One process, several projects.** `--projects 1,4,7` serves those projects
from one runner, and `--all-projects` serves every project the control plane
lists, re-read before each pass, so a project created later is served with no
restart (it needs the operator credential). Each project's repository,
worktrees root and engine come from **its own settings** (`workspace_root`,
`worktrees_root`, `engine`), so a selection refuses `--project`, the other
selection and the four path flags (`--working-dir`, `--worktrees-root`,
`--test-bench-path`, `--reference-repo`); `--engine` still wins over every
project's engine. The projects are served round-robin by id, and each lease is
asked in the project the job belongs to. A project whose settings cannot be
used is skipped with one stderr line and looked at again every 30 seconds.
Still one session at a time: `--declared-runner-cap` is one number for the whole
process, and `--project-cap` applies to each project. The control plane keeps
one probe per runner, so the fleet page shows the workspace of the lowest
served project id.

```bash
npx cartografo-runner --all-projects    # every project, each in its own repository
```

A session that completes or times out with a clean tree loses its worktree; its
branch stays. One that fails or is cancelled keeps it, and so does one that
completes or times out with uncommitted or untracked files, because that tree is
the only place that work still exists. Those pile up, and `prune` collects them:

```bash
npx cartografo-runner prune --working-dir ~/proj \
  --worktrees-root ~/proj-worktrees --project 4 --dry-run   # lists what it would collect
```

`prune` works on one repository at a time. `--project <id>` names the project
its jobs belong to; it is needed for any project but the default one, so a
runner serving several projects is pruned once per project.

It only collects what the control plane calls finished, and removes branches with
`git branch -d`, never `-D`: finished means the traversal reached a final node,
which says nothing about the commits having been merged.

**`cartografo-surveyor`** — watches the event stream and, when the control plane
declares an execution finished, runs both evaluator lenses over it: flow (an
agent session, a semantic diff) and cost (a deterministic aggregation).

```bash
npx cartografo-surveyor watch --url http://127.0.0.1:4317 --token <token>
```

Every proposal is born `pending` and waits for a human. Running twice over one
execution does not duplicate: the control plane deduplicates by lens, target
version and operations. It also does not switch itself on — no service, no cron.

**`cost-surveyor`** — the cost lens on its own, over one execution.

```bash
npx cost-surveyor evaluate --url http://127.0.0.1:4317 \
  --execution 7 --token-cap 200000
```

**`cartografo-mcp`** — the same map for a model instead of a browser, over MCP.

```bash
npx cartografo-mcp                             # started BY an MCP client
```

Fifteen read tools and nine write ones
([`packages/mcp/README.md`](packages/mcp/README.md)). It deliberately publishes
no tool that decides a proposal and none that moves a job across the graph: a
transition is the runner writing down what it did, and an invented one would
corrupt the record the evaluator reads. `.mcp.json` at the root declares the
command with the credential left out — that file is versioned, and a token
written there is a token published.

The surveyors and the MCP server are ordinary clients of the public API, with no privilege over the control plane and no access to the
database.

## Configuration

| Variable | Default | What it does |
|---|---|---|
| `CARTOGRAFO_HOST` | `127.0.0.1` | Listening address. Opening the port to the network is your decision, not the command's. |
| `CARTOGRAFO_PORT` | `4317` | Control-plane port. |
| `CARTOGRAFO_DB_PATH` | `.cartografo/` | Where the embedded database lives. |
| `CARTOGRAFO_LOG_LEVEL` | `info` | `trace`…`silent`. Tick failures and unexpected 500s come out here; a client only ever sees `{error, message, request_id}`, and `request_id` is the `reqId` of the matching log line. |
| `CARTOGRAFO_URL` | `http://127.0.0.1:4317` | Points the subcommands and the runner at a control plane elsewhere (or `--url`). |
| `CARTOGRAFO_TOKEN` | — | The credential the subcommands and the runner present (or `--token`). |
| `CARTOGRAFO_LEASE_CAP_RUNNER` | `50` | Cap on simultaneous leases per runner. The runner declares what it wants and the **smaller** of the two wins: concurrency is the control plane's call. |
| `CARTOGRAFO_LEASE_CAP_PROJECT` | `50` | The same, per project. |
| `CARTOGRAFO_MCP_TOKEN` | `CARTOGRAFO_TOKEN` | The same for the MCP server. There is deliberately no `--token` flag on that command. |

## Running in a container

`Dockerfile` and `compose.yml` at the root build one image and run one container
from it: the control plane. It is the single `cartografo` package installed the
way anyone else installs it, so the commands inside the container are the
commands in the table above.

**The runner does not go in the container**, and that is a decision rather than
an omission (D23): it needs the engine CLI already authenticated and the target
repository on the same machine, and an image that carried both would be an image
carrying your credentials. It runs on the host, beside the container, and is the
second of the two commands below.

```bash
docker compose up                                             # 1 (leave it running)
```

On the **first** start against a new volume, its `cartografo.ready` line carries
a `bootstrapToken` — the same field, printed the same once-and-never-again way,
as `npx cartografo` in the Quick Start. Read it off that line, and then, in
another terminal:

```bash
export CARTOGRAFO_TOKEN=<the token from step 1>
CARTOGRAFO_URL=http://127.0.0.1:4317 npx cartografo-runner    # 2 (on the host, not in a container)
```

Two things worth knowing before you point anything real at this:

- **The database is on a named volume**, `cartografo-db`, mounted at `/data` on
  the control plane. `docker compose down` leaves it; `docker compose down
  --volumes` is what deletes it, along with the operator credential inside it.
- **The image binds loopback, the compose file opens it.** There is no
  `CARTOGRAFO_HOST` in the `Dockerfile` on purpose — an image should not decide
  for its operator that a port is open. `compose.yml` sets `0.0.0.0` for the
  control plane and publishes `4317`, which puts the same port on your host that
  the Quick Start would, behind the same credential gate.

## The factory graphs

Three bundles ship ready to import, as worked examples of the format in three
very different domains.

**[`factory-graphs/software-development`](factory-graphs/software-development)** —
`refine → develop → integrate → test → deploy`, where `test` is a gate with two
exits: approved carries on to deployment, rework goes back to development.

**[`factory-graphs/asymmetric-bets`](factory-graphs/asymmetric-bets)** —
`triage → collect-fundamentals → analyze-asymmetry → red-team → size-risk →
decide → record-monitoring`, with a red team whose job is to kill the thesis and
a mandatory human gate at the decision. It models an analysis workflow as an
example of graph structure, and is not investment advice.

**[`factory-graphs/b3-flow-radar`](factory-graphs/b3-flow-radar)** —
`check-intake → triage → contextualize → hypothesize → red-team → compose-brief
→ scorecard`, over three real B3 trading days that ship inside the bundle as
fixtures, so it runs with no network and no configuration. Its first node is a
command rather than a session, and its red team attacks with the day's own
records because no node here is allowed to research. It models a market-data
workflow as an example of graph structure, and is not a trading signal.

Two of the three ship a `demo/job.json`, which is what makes them runnable
without writing anything: `cartografo examples` lists them, and `cartografo
example run <name>` registers the bundle and opens its demo job on a round of
its own. Same effect as `cartografo
import` followed by a `POST /v1/jobs`, minus both.

## Take the patterns

The licence grants the right to copy; this paragraph is the invitation, which is
a different thing. What is worth lifting here is the design rather than the
binary — a graph frozen during execution and versioned between rounds, a contract
per capability instead of a prompt, a gate that verifies with its own evidence, a
mutation that stays a proposal until a human decides. Copying any of it into a
tool of your own, under any architecture, is the use this repository was written
for.

## Releasing

Bump `packages/core/package.json`'s `version`, add an entry to
[`CHANGELOG.md`](CHANGELOG.md), tag `vX.Y.Z` matching that version, and push
the tag — `.github/workflows/release.yml` does the rest: the same four gates
CI runs, then `npm pack` and `npm publish --provenance`. A manual
`workflow_dispatch` run of that workflow is always a dry run, whoever triggers
it; only a tag push performs a real publish. Publishing to npm is Rafael's own
act (D23): this repository never runs that path on its own.

## Reference

- [`docs/getting-started.md`](docs/getting-started.md) — the cold-start walkthrough.
- [`docs/what-cartografo-is.md`](docs/what-cartografo-is.md) — the concept at length.
- [`docs/spec/`](docs/spec) — the formats and the components, specified.
- [`DECISIONS.md`](DECISIONS.md) — every decision on record, with its date and its reason.
- [`CHANGELOG.md`](CHANGELOG.md) — what shipped in each release.

Related work worth knowing: ADAS (automated search of agentic designs), DSPy
(pipeline optimization from metrics), process mining (van der Aalst), LangGraph
(an authored topology per use case). What sets this apart is the persistent graph
per problem class that evolves between rounds — a team's retrospective turning
into code.

`cartografo` is the one who draws a map per territory: one graph per problem
class, redrawn as the territory is explored.

## Licence

Apache-2.0. See [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE).
