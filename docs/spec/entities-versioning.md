# Specification: the versioning entities and the API

**API version:** `v1` · **Migrations:** [`0002_grafo_versao_proposta.sql`](../../packages/core/migrations/0002_grafo_versao_proposta.sql), [`0026_project_partition.sql`](../../packages/core/migrations/0026_project_partition.sql)
**Founding decisions:** [D15](../../DECISIONS.md) — "graph versioning: in the database, with git's ideas"; [D25](../../DECISIONS.md) — a class is unique per project, not per database

The graph is data (D15), and [`docs/spec/graph.md`](graph.md) specifies the
format of that data. This document specifies where it **lives** and how it
**moves**: the project that partitions it, the three tables that keep the
lineage, the snapshot and the hypothesis; the procedure that gives a version its
identity; the semantic diff vocabulary; and the API that exposes all of it.

The whole idea fits in one sentence: we version the way git thinks, with no git
in the core. A version is addressed by the hash of its own content, points at its
parent, and is never rewritten; what moves is a pointer. A rollback moves the
pointer back and deletes nothing — it is what lets the topografo cross
"version × telemetry" with a join later, in the abandoned versions too.

---

## 1. The four entities

| Entity | What it is | Does it change? |
|---|---|---|
| `project` | The **partition**: a name a person switches on, and the scope every row below is keyed by (D25). | Never — renaming and removing one are out of scope. |
| `graph` | The **lineage**: the class, the lineage type (base or variant) and the pointer to the version that holds today. | Only the pointer. |
| `graph_version` | An immutable **snapshot** of the whole document, addressed by the hash of its content, with a pointer to its parent. | Only `contracts_state`/`contracts_report`. |
| `proposal` | A **hypothesis**: the target version, the semantic diff with its inverses, the evidence that motivated it and the metric it expects to move. | Only the status and the result. |

`class` is a column of `graph`, not a table of its own: D8 fixes the class as an
identity named by the user and a **versioning root**, and D13 describes class and
variant as attributes of the graph, not as an entity with a life cycle of its
own. That is why a class's base lineage is born with `id = class`. If a navigable
class with no graph ever exists, extracting the table is additive.

**A class is unique per project, not per database (D25).** Until t354 `graph.id`
was a bare primary key and `graph_class_base_unique` was on `(class)` alone,
which made the class a name of the whole database: two projects could not both
hold `software-development`. The keys widened rather than moving to a surrogate
integer, and `id` still means exactly what it meant — the class for a base
lineage, the caller's chosen string for a variant. A surrogate was rejected
because `graph_id` and `target_version` already travel on the wire and inside the
append-only event log as strings, and a type change on a field that is already
history costs more than a widening.

```sql
CREATE TABLE project (
  id          INTEGER PRIMARY KEY,
  name        TEXT NOT NULL UNIQUE,   -- what the operator switches on at the screen
  created_at  TEXT NOT NULL
);

CREATE TABLE graph (
  project_id          INTEGER NOT NULL REFERENCES project(id),
  id                  TEXT NOT NULL,             -- the class, for the base lineage (D8)
  class               TEXT NOT NULL,
  lineage_type        TEXT NOT NULL CHECK (lineage_type IN ('base', 'variant')),
  base_class          TEXT,                      -- variant only (D13)
  origin_proposal_id  INTEGER REFERENCES proposal(id),
  current_version_id  TEXT,
  created_at          TEXT NOT NULL,
  PRIMARY KEY (project_id, id),
  FOREIGN KEY (project_id, current_version_id) REFERENCES graph_version(project_id, id),
  CHECK (
    (lineage_type = 'base' AND base_class IS NULL)
    OR (lineage_type = 'variant' AND base_class IS NOT NULL)
  )
);

CREATE UNIQUE INDEX graph_class_base_unique
  ON graph (project_id, class) WHERE lineage_type = 'base';

CREATE TABLE graph_version (
  project_id       INTEGER NOT NULL REFERENCES project(id),
  id               TEXT NOT NULL,      -- sha256:<64 hex> of the canonical snapshot (§2)
  graph_id         TEXT NOT NULL,
  parent_version   TEXT,
  snapshot         TEXT NOT NULL,      -- the complete graph document, canonicalized
  source           TEXT NOT NULL CHECK (source IN ('manual', 'synthesizer', 'proposal')),
  proposal_id      INTEGER REFERENCES proposal(id),
  created_at       TEXT NOT NULL,
  contracts_state  TEXT NOT NULL DEFAULT 'unchecked'
                     CHECK (contracts_state IN ('checked', 'unchecked', 'failed')),
  contracts_report TEXT NOT NULL DEFAULT '[]',   -- JSON: ContractProblem[]
  PRIMARY KEY (project_id, id),
  FOREIGN KEY (project_id, graph_id) REFERENCES graph(project_id, id),
  FOREIGN KEY (project_id, parent_version) REFERENCES graph_version(project_id, id)
);

CREATE TABLE proposal (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id          INTEGER NOT NULL REFERENCES project(id),
  graph_id            TEXT NOT NULL,
  target_version      TEXT NOT NULL,
  operations          TEXT NOT NULL,   -- JSON: Operacao[] (§3)
  evidence            TEXT NOT NULL,   -- JSON
  expected_metric     TEXT NOT NULL,   -- JSON
  status              TEXT NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending', 'approved', 'applied', 'reverted', 'rejected')),
  applied_version_id  TEXT,
  revert_reason       TEXT,
  rejection_reason    TEXT,
  result              TEXT,            -- JSON
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  dedupe_key          TEXT,
  FOREIGN KEY (project_id, graph_id) REFERENCES graph(project_id, id),
  FOREIGN KEY (project_id, target_version) REFERENCES graph_version(project_id, id),
  FOREIGN KEY (project_id, applied_version_id) REFERENCES graph_version(project_id, id)
);
```

**Every foreign key between the three carries `project_id`**, so a reference can
never cross a project boundary silently: a version's parent, a proposal's target
and a lineage's current pointer are all inside the project that owns them. Two of
those the schema forces rather than merely preferring — `graph_version(id)` stops
being a unique key the moment the primary key widens, so a plain
`REFERENCES graph_version(id)` would answer `foreign key mismatch` on the first
write.

**The version's `id` is still the content hash and still means the same thing**
(§2). The same hash may now exist once per project, and that is not a collision:
two projects registering the same document are describing the same content, and
content that has not changed cannot get a new id because somebody else registered
it.

### Which other tables are partitioned, and which are deliberately not

`skill` and `hook_secret` carry `project_id` too — the registry and the hook
keys are per project, so two projects can import the same factory bundle. `job`,
`lease`, `intake_draft`, `webhook_subscription`, `hook_delivery` and `event`
already carried the column before D25.

`session`, `input_request`, `webhook_delivery` and `job_dependency` do NOT have
one, and never will: they inherit the partition through a foreign key and resolve
it by reading their owner. That is D25's own rule.

**`credential` and `engine_model` are excluded on purpose, and it is not an
oversight to fix.** A credential is either the operator's one bearer or a
runner's pairing, and [`runner-and-controller.md`](runner-and-controller.md) §1
says plainly that "the runner is not scoped to a project; pairing is identity
alone" — a `project_id NOT NULL` there would make the thing that PROVES pairing
carry a fixed project, and would give the operator one token per project, which
nothing asks for. `engine_model` is written by a runner reporting which models
its own engine exposes, at discovery time, before any project is ever declared:
it is a fact about a machine, not about a project.

**`contracts_state` is the one column of `graph_version` that changes after the
row is written.** Everything else about a version is frozen — the
snapshot, the parent and the hash that IS its identity — and this is a mutable
STATUS on an otherwise append-only row, the same shape `skill.deprecated_at`
already has. It records whether the contract check of `graph.md` §6.1 ever got to
run: `checked` (it ran and passed), `unchecked` (a skill pin resolved to nothing,
so it never ran) or `failed` (it ran and refused). Registering the missing
manifest re-runs the check and moves the row, recording
`graph_version.contracts_checked`. Only `checked` may carry a job — see §6.

Reading notes:

- **`current_version_id` is the only field that answers "what holds today".**
  There is no `ativa` flag on `graph_version`: two sources for the same fact
  diverge.
- **`source` tells apart who produced the snapshot** — `manual` (imported or
  written by hand), `synthesizer` (D10) or `proposal` (the topografo). In the PoC
  only `manual` and `proposal` happen; the value exists because origin is a fact
  about the data, not about the phase.
- **The column names copy the event schemas literally**, as already specified in
  [`specs/events/schemas/`](../../specs/events/schemas)
  (`graph_id`, `parent_version`, `source`, `proposal_id`, `reason`). That is what
  made the emission a direct mapping and not a translation:
  every path that writes a version records `graph_version.registered` and —
  because writing and coming into force happen in the same transaction in all
  three cases — also `graph_version.applied`. Reverting records a
  `graph_version.reverted` on its own, with `entity.id` on the **abandoned**
  version, because no new version is written.
- **Nothing is deleted.** There is no `DELETE` and no `UPDATE` of
  `graph_version` on any code path. The only `UPDATE` of `graph` is the
  pointer's.

---

## 2. A version's identity: the snapshot's hash

`graph_version.id` is `sha256:` followed by the sha256 of the **canonical** JSON
serialization (keys sorted recursively, the part of RFC 8785 these formats use)
of the **whole** graph document.

```
id = "sha256:" + sha256( JSON.stringify( canonicalizar( documento ) ) )
```

Two deliberate consequences:

1. **It covers the whole document**, unlike the skill manifest's hash
   ([`skill-manifest.md`](../../specs/formats/skill-manifest.md)),
   which covers only `{instrucoes, entrada, saida, checks, permissoes}`. There,
   catalogue metadata must not invalidate the pin; here the opposite holds — a
   version's snapshot **is** the whole document ([`graph.md` §7](graph.md)), and
   changing the graph's description is a new version.
2. **Reordering a key is not a change.** The order of the keys and the JSON's
   formatting carry no meaning in a graph document; two files that differ only in
   that have the same hash and are the same version.

Since the hash IS the identity, a result identical to a version that already
exists in the lineage is not a new version: it is a proposal with no effect, and
applying it is refused (§5).

Implementation: [`packages/core/src/dominio/hash.ts`](../../packages/core/src/domain/hash.ts)
(the same `canonicalizar` function as `scripts/validar-bundle-fabrica.mjs`).

---

## 3. The semantic operation vocabulary

A proposal carries a **semantic diff**, not a line diff (D15): a list of typed
operations, each one with an inverse of its own. It is what makes a proposal
judgeable ("it adds a red-team gate before deployment") rather than merely
readable as a patch, and what gives any change a way back.

The vocabulary has travelled the wire in English since D20 (`glossary-wire.md`
§3): the type's name, the operation's keys and the validation report. Nothing
already written in `proposal.operations` was migrated — the development databases
are recreated, and an operation still written in Portuguese is an unknown type,
not an old dialect accepted in parallel.

| Type | Fields | Inverse |
|---|---|---|
| `add_node` | `node` (the node's document) | `remove_node` of the same `id` |
| `remove_node` | `node_id` | `add_node` of the same node |
| `add_edge` | `edge` (`from`, `to`, `condition`) | `remove_edge` of the same edge |
| `remove_edge` | `edge` (`from`, `to`, `condition?`) | `add_edge` of the same edge |
| `change_node_field` | `node_id`, `field`, `from`, `to` | `change_node_field` with `from`/`to` swapped |
| `change_graph_field` | `field`, `from?`, `to?` | `change_graph_field` with `from`/`to` swapped |
| `reorder_nodes` | `from`, `to` (lists of node ids) | `reorder_nodes` with `from`/`to` swapped |
| `reorder_edges` | `from`, `to` (lists of `{from, to}`) | `reorder_edges` with `from`/`to` swapped |

The operation's before/after pair is called `from`/`to` by the same name the
document's edge already used for its ends, and it is on purpose: they are two
formats that meet inside the same operation, and they now say the same word for
the same thing.

`change_node_field` swaps `papel`, `descricao`, `skill_ref` or the whole
`contrato`. `id` and `tipo_no` are **not** changeable fields: the id is the key
edges, telemetry and old proposals refer to the node by, and swapping it is a
semantic operation of its own, not a cosmetic rename.

`change_graph_field` (t1594) sets or deletes one ROOT field of the document:
`metadata`, `initial_node`, `final_nodes`, `custom_fields`, `hooks`,
`capability`, `max_consecutive_failures`, `project`, and any root key this
package does not know yet. The list is open on purpose. Only `problem_class`,
`lineage`, `nodes`, `edges`, `project_id` and `__proto__` are refused
(`field_not_changeable`). An ABSENT `from` or `to` means the document does not
have the field on that side, and `null` is an ordinary value. At least one of the
two has to be present (`missing_required_field`). Applying with `to` present
writes a deep copy of it, and applying without `to` deletes the key. Deleting a
key the snapshot does not have is `unknown_field`.

`reorder_nodes` and `reorder_edges` (t1594) put an array in a given order.
Array order is part of the version hash (§2), so without them a node added
mid-array could only ever land at the end. Both lists are non-empty
(`invalid_field`). Applying `reorder_nodes` requires `to` to name exactly the
snapshot's node ids, each once. Applying `reorder_edges` matches each `{from,
to}` to the next unused edge with those ends, in current order, so two parallel
edges keep their relative order, and every edge has to be matched exactly once.
Anything else is `order_mismatch`.

```json
{
  "type": "add_edge",
  "edge": { "from": "testar", "to": "red_team", "condition": "aprovado" },
  "inverse": {
    "type": "remove_edge",
    "edge": { "from": "testar", "to": "red_team", "condition": "aprovado" }
  }
}
```

**`condition` in `remove_edge`'s target is optional, and it is what breaks the
tie on a parallel edge.** Two edges between the same pair of nodes with different
conditions are two edges (the schema always allowed it: they are two outcomes of
the same step), and a target with only the two ends does not say which of them to
remove. With a `condition`, the operation removes exactly that one; without, it
removes the first edge between those two ends — which is what the operation
always meant. For the same reason, the inverse is only incompatible when BOTH
sides declare a `condition` and they disagree; a side that declares none matches
the other.

Two boundaries:

- **Validating an operation is structural.** `validarOperacao` checks the keys,
  the types and the inverse's compatibility (a paired type and the **same
  target** — another node's inverse is not an inverse), and answers
  `{valid, errors: [{code, message}]}`. It does not stop the operation from
  producing a broken graph: what fails that is the soundness gate, after
  applying. An edge with `condition: ""` is a well-formed operation **and** an
  unsound graph; the two judgements belong to different layers, and it is that
  which makes the error reach the client with the rule's name instead of a
  generic 400.
- **Applying refuses a target that does not exist.** Removing a node that is not
  in the snapshot blows up rather than becoming a silent no-op: the proposal is
  speaking about another version of the graph, and recording "applied, nothing
  changed" would be a version lying about what happened.

Five operations were the minimum that proved the apply/soundness/revert cycle.
t1594 appended three (`change_graph_field`, `reorder_nodes`, `reorder_edges`),
so that a proposal can carry a whole document. This is still not the topografo's
final vocabulary. Growing is additive, and the rule of two consumers says to wait
for a second real consumer before freezing. The runner surveyor still emits only
the first five.

Implementation: [`packages/core/src/dominio/operacoes.ts`](../../packages/core/src/domain/operations.ts).

### 3.1 The semantic diff between two documents

`applyOperations` is the outbound half — a document plus operations gives a new
document. `diffGraphs(from, to)` is its inverse pair: two complete documents give
the list of operations that takes one to the other, in the same vocabulary of
five above. It is the engine promotion and offering (§6) needed in order to
exist.

Three boundaries, all deliberate:

- **Only `nos` and `arestas` enter the diff.** `classe`, `linhagem`, `metadata`,
  `no_inicial` and `nos_finais` have no operation that expresses them, and
  `applyOperations` never touches them either. It is by construction that a
  promotion/offer proposal preserves the **target's** identity: a base stays a
  base, a variant stays a variant.
- **The comparison is canonical.** Never `===` and never raw `JSON.stringify`:
  key order means nothing in a graph document (§2), so two nodes that differ only
  in it are the same node, and emitting an operation there would be inventing a
  diff.
- **No fork point, no three-way merge.** The engine sees the two snapshots it was
  given and nothing else.

How each difference becomes an operation:

| Difference | Operations |
|---|---|
| A node only in `from` | `remove_node` |
| A node only in `to` | `add_node` |
| The same `id`, only `papel`/`descricao`/`skill_ref`/`contrato` changes | one `change_node_field` per field, in the fixed order `papel`, `descricao`, `skill_ref`, `contrato` |
| The same `id`, `tipo_no` or any key outside those four changes | `remove_node` + `add_node` (a whole swap) |
| An edge (`from`, `to`) on one side only | `remove_edge` / `add_edge` |
| The same ends, `condition` (or any key) changes | `remove_edge` + `add_edge` |

A changeable field present on one side and absent on the other also falls into
the whole swap: `change_node_field` writes the key, it never erases it, and an
operation with `to: undefined` loses the key when it is serialized into
`proposal.operations` and comes back malformed.

The emission order is fixed and is part of the contract: (a) node removals in
`from` order, (b) node additions in `to` order, (c) `change_node_field` in `to`
order, (d) edge removals in `from` order, (e) edge additions in `to` order.
Removal before addition is what lets the swap (removing and re-adding the same
`id`) apply without hitting `duplicate_node`; reading each list in its own order
is what makes the round trip reproduce `to`, because canonicalizing sorts keys,
not list positions.

Out of that comes the property the engine promises: `applyOperations(from,
diffGraphs(from, to))` does not blow up and returns `nos`/`arestas` canonically
equal to `to`'s, and every emitted operation passes `validarOperacao` untouched.

#### `diffDocuments` — the whole document (t1594)

`diffGraphs` is right for promotion and offer, where the target keeps its own
identity and configuration (D13). It is wrong for `cartografo graph propose`,
whose whole point is that the lineage ends on the file it was given. A change to
`metadata` alone used to print `no change to propose`, and a node inserted
mid-array landed at the end, so an upgraded installation and a fresh `import` of
the same graph held different version ids.

`diffDocuments(from, to)` returns, in this fixed order:

1. one `change_graph_field` per root field that differs, sorted by field name.
   The comparison is canonical, and `problem_class`, `lineage`, `nodes`, `edges`
   and `project_id` are never compared;
2. the output of `diffGraphs(from, to)`;
3. one `reorder_nodes`, if the node ids after 1 and 2 are not in `to`'s order;
4. one `reorder_edges`, if the edge ends are not.

The property: `hashSnapshot(applyOperations(from, diffDocuments(from, to)))`
equals the hash of `to` with `project_id` removed (the import route strips it)
and with `from`'s own `problem_class` and `lineage`. The list is empty exactly
when that hash is already `from`'s.

`graph propose` uses `diffDocuments`. `promote` and `offer` keep `diffGraphs`.

Implementation: [`packages/core/src/domain/diff.ts`](../../packages/core/src/domain/diff.ts)
— a file born after D18, so the path here is already the real one, in English,
unlike this document's other links.

---

## 4. The validation gate

Every document that enters the database — registered directly or produced by a
proposal — goes through the same pair of checks, which is the TypeScript port of
The reference validator ([`graph.md` §6](graph.md)):

- `validateStructure` — shape and referential integrity (`{valid, errors}`);
- `validateSoundness` — the four workflow-net rules, in the order `reachable`,
  `terminates`, `edge_with_condition`, `node_with_contract` (`{valid, violations}`).

The report returned in the `422` is exactly
[`scripts/validate-graph.mjs`](../../scripts/validate-graph.mjs)'s — the same
codes, the same targets, the same order. The parity between the two validators is
locked down by a test over every fixture in `schema/examples/`
([`test/domain-graph.test.ts`](../../packages/core/test/domain-graph.test.ts)):
the script lives outside the package's publishable tree, so the duplication is
deliberate — and watched.

There is no Fastify/ajv schema declared against
[`schema/graph.schema.json`](../../schema/graph.schema.json): the schema is draft
2020-12 and the ajv that ships with Fastify v5 is configured for draft-07.
Reconfiguring the compiler is possible and waits for somebody to need complete
shape validation at the HTTP edge.

Implementation: [`packages/core/src/dominio/grafo.ts`](../../packages/core/src/domain/graph.ts).

---

## 5. The flows that move the pointer — and the one that closes the hypothesis

### Registering a new lineage

`POST /v1/grafos` takes the raw document and does, in one transaction: validate →
create `graph` → create `graph_version` (`parent_version: null`,
`source: "manual"`) → point `current_version_id` at it.

Registering does **not** move the pointer
([`taxonomy.md`](../../specs/events/taxonomy.md)) — except here, in
the bootstrap of a new lineage, because there is no earlier "current" to preserve
and a lineage with no pointer would be a graph that exists without holding.

### Forking a lineage

`POST /v1/grafos/:id/fork` creates a base's **variant** (D13) and is the second —
and last — bootstrap of this layer, with the same pointer exception as the flow
above:

```
check that :id exists and is a base lineage
        ↓
assemble the document: the base's CURRENT snapshot, swapping only the lineage
        ↓ (a hash that already exists in any lineage: 409, nothing is written)
write graph (lineage_type = variante, class and base_class = the base's class)
        ↓
write graph_version (parent_version = the base's current version)
        ↓
move the variant's current_version_id
```

Branch semantics: forking **carries no diff at all**. A `git branch` does not
change content — it creates a pointer and a parentage, and the variant and the
base move apart afterwards, through the ordinary proposal flow, which needs no
special case for a variant.

Two consequences the design takes on purpose:

- **The parentage crosses the lineage.** The `parent_version` of the variant's
  first version is the **base's** current version. The schema allows it:
  `parent_version` only references `graph_version(id)`, without demanding the
  same `graph_id`. It is that pointer that records the fork point — promotion and
  offering do **not** use it yet (their diff compares the two current snapshots,
  §3.1), and it is where a three-way merge will come from when one exists (§7).
- **The hash is global, not scoped to a lineage.** Two forks of the same base
  with the same origin (or both with no origin) would produce the same document,
  and `graph_version.graph_id` is a single column — one row cannot belong to two
  lineages at once. The second is refused with `409 bifurcacao_sem_efeito`,
  before any write.

The body asks for `id` (the identity of the lineage being born; the `classe` is
inherited from the base) and accepts an optional `origem_proposta_id`. It is
checked **for existence only**, in any status: the topografo does not know how to
propose a fork yet. When present, the version is born with `origem: "proposta"`;
absent, with `origem: "manual"` — the same treatment the base's bootstrap already
gives a version with no proposal behind it.

The field's type diverges on purpose between the database and the document:
`graph.origin_proposal_id` is `INTEGER REFERENCES proposal(id)`, and
`linhagem.origem_proposta_id` is a `string` in
[`graph.schema.json`](../../schema/graph.schema.json) — designed to accommodate
an id from outside, like an imported atlas's. The integer stays in the database
and becomes `String(id)` in the document. Without an `origem_proposta_id`, the
key is **omitted** from the document, never `null`, the way `base` already does
with the two fields the schema forbids it.

### Applying a proposal

`POST /v1/propostas/:id/aplicar` is D15's whole flow. It only runs over an
**`approved`** proposal: the human gate comes first, and skipping the gate is a
`409 proposta_nao_aprovada` (§ "The proposal's states"). The order of what comes
next is not negotiable:

```
apply the operations over a COPY of the target snapshot
        ↓
validate structure + soundness ON THE RESULT
        ↓ (failed: status = rejected, the report in result, 422)
check that every pin the operations MOVED is registered
        ↓
compute the hash of the resulting document
        ↓ (already a version of this project: see below)
write graph_version (parent_version = target_version, source = proposal)
        ↓
move graph.current_version_id
        ↓
status = applied, applied_version_id = the hash
```

**A result whose hash is already a version of the project** (t1594). The hash
IS the version's identity, so the row is never written twice:

- equal to `target_version`: `422 version_without_effect`. The operations leave
  the current version unchanged;
- a version of ANOTHER lineage: `422 version_without_effect`, with
  `existing_version` and `existing_graph_id`. One row cannot belong to two
  lineages;
- an EARLIER version of the same lineage: `200`. The version is already written,
  so applying only moves the pointer to it. In one transaction the pointer
  moves, the proposal becomes `applied` with that `applied_version_id` (under the
  same `approved` guard), and one `graph_version.applied` is recorded with
  `{graph_id, proposal_id}` and the actor. No version row is written or changed,
  and no `graph_version.registered` is recorded. The response keeps the shape
  `{proposal, graph, graph_version}`, with the existing row.

This holds for every proposal, whatever opened it. Nothing is deleted (D15): a
lineage that returns to an earlier document points at the version it already had.

The gate runs over the document that **would come out**, not over the one that
went in: it is the composition of the operations that breaks the graph — each one
in isolation can be impeccable. On a failure, nothing enters the database beyond
the status and the report: the new version never comes into existence at all.

A rejection does not delete the proposal. A failed hypothesis is evidence for the
topografo, not rubbish.

### Reverting

`POST /v1/propostas/:id/reverter` moves `current_version_id` back to
`target_version` and writes `revert_reason`. The abandoned version stays in
`graph_version` and stays listed in the history — append-only has no exception.

**Which proposal may revert** (t1594). Since a version can be put in force
twice, several `applied` proposals of one lineage can share an
`applied_version_id` equal to the current version. Only the one that put it in
force most recently may be reverted: the greatest id among the
`graph_version.applied` events of that version, project and `graph_id`,
counting only proposals still `applied`. The others get `409 stale_proposal`
with `superseded_by_proposal_id`. Reverting an older one would skip the
proposals applied after it. With a single candidate nothing changes.

`motivo` is **mandatory**, mirroring the `data.reason` of the
[`graph_version.reverted`](../../specs/events/schemas/graph_version.reverted.schema.json)
event — which is really written, with `entity.id` on the abandoned
version: it is the evidence the topografo will cross with that version's
telemetry. Reverting without saying why loses the useful half of the fact.

### Closing the experiment

A proposal is a hypothesis, an approval is an experiment, the next round's
telemetry is the result
([`notes/2026-08-14-learning.md`](../../notes/2026-08-14-learning.md)).
`POST /v1/propostas/:id/resultado` is where that cycle closes: it takes
`{execucao_id, depois}` and writes the hypothesis's verdict into
`proposal.result`.

Two shapes that were opaque until then become required **here, and only here**:

```jsonc
// proposal.expected_metric — what the hypothesis declared it would move
{ "nome": "retrabalho_por_travessia", "direcao": "cai", "de": 0.4, "para": 0.1 }

// proposal.result — the verdict, written exactly once
{ "veredito": "piorou", "antes": 0.4, "depois": 0.9,
  "execucao_id": 7, "avaliado_em": "2026-08-14T18:20:31.004Z" }
```

`POST /v1/propostas` **still does not validate** `metrica_esperada`: changing an
already published endpoint is another ticket, and an old proposal with an
incomplete metric simply has no verdict to compute (`422`).

The verdict's rule, with no tolerance band — a strict numeric comparison:

| How `depois` moved relative to `de` | Verdict |
|---|---|
| Equal | `sem_efeito` |
| In the declared direction (`cai` → smaller; `sobe` → larger) | `confirmada` |
| In the opposite direction | `piorou` |

The baseline is `de`, never `para`: `para` is the target the proposal hoped for,
and judging against it would turn "it moved the right way, by less than hoped"
into a failure.

Three guarantees around the arithmetic:

- **`depois` belongs to the caller.** There is no named-metric engine in v1; who
  computes it is the topografo, which already had to compute the same
  metric in order to write `metrica_esperada` when it created the proposal.
- **The following execution is demonstrated, not claimed.** `execucao_id` is
  checked against `metricasPorVersao`: without at
  least one `job` of that execution recorded under `applied_version_id`, it is a
  `422 execucao_sem_evidencia`. It is the join that proves the applied version
  really ran.
- **Only the first call counts.** With `result` already filled in, the route is a
  `409 proposta_ja_avaliada` and nothing changes. Re-evaluating would be
  rewriting a hypothesis's past.

Closing the experiment does **not** change the status: a proposal that made
things worse is still `applied`, and this route never calls the revert. "It got
worse" is data, not an action — the evolution's safety ladder (README, principle
5) orders suggesting and going through a human gate, not reverting on its own.
The queue of those suggestions is a filtered read,
`GET /v1/propostas?status=applied&veredito=piorou`, and nothing beyond that: an
active notification, if one ever exists, is another ticket's decision.

### The proposal's states

```
              reject (with a reason)
   pending ───────────────────────────────▶ rejected
      │                                         ▲
      │ approve                                 │ apply (the gate fails it)
      ▼                                         │
   approved ─────────────────────────────────────┤
      │              apply (the gate passes it)  │
      ▼                                          │
   applied ───────────────────────────────▶ reverted
                revert (with a reason)
```

`approved` is principle 5's human gate, and it is mandatory:
applying demands `approved`, and a proposal that skips the gate takes a
`409 proposta_nao_aprovada`. It is the same ladder the screen has drawn since
The inbox ([`screen-proposal-inbox.md` §3](screen-proposal-inbox.md)) reads `pending`
offers Approve/Reject, `approved` offers Apply.

Approving writes nothing beyond the status: applying is a deliberate second act,
and collapsing the two into one click would undo the ladder in the name of one
click fewer.

Two paths reach `rejected`, and the two stories live in different columns on
purpose:

| Who rejected | From which state | Where the reason lives |
|---|---|---|
| A person, through the inbox | `pending` | `rejection_reason` (free text, mandatory) |
| The soundness gate, during the `aplicar` | `approved` | `result` (§4's whole report) |

A `rejected` row written before that rule has `rejection_reason = NULL`, and that is the
correct thing: it was never rejected by a person. There was no backfill.

The verdict is orthogonal to this diagram: it writes `result` and leaves the
state where it was. `result` carries two uses that never coexist — the report
that failed a `rejected` proposal, or the verdict on the hypothesis of a proposal
that got as far as `applied`. A reverted proposal **keeps** the verdict that
justified the reversal.

---

## 6. Endpoints

All under `/v1`, all demanding
`Authorization: Bearer <token>`. The four that write a version or
move the pointer — `POST /graphs`, `POST /graphs/:id/fork`,
`POST /proposals/:id/apply` and `POST /proposals/:id/revert` — **write the
corresponding event in the same transaction as the row**. The two that only open
a pending proposal (`/promote` and `/offer`) write nothing, because no version
changed.

The paths below are in this document's Portuguese spelling; the implemented
surface was renamed to English (D18), and it is the one that holds:
`/v1/graphs`, `/v1/graphs/:id/fork`, `/v1/graph-versions/:id`, `/v1/proposals`,
`/v1/proposals/:id/apply` and so on. Rewriting the whole table is another ticket.

| Method | Route | What it does |
|---|---|---|
| `POST` | `/v1/grafos` | Registers a new **base** lineage from the complete document (a raw body, with no envelope). |
| `POST` | `/v1/grafos/:id/fork` | Forks a base into a **variant** (§5). Body: `{id, origem_proposta_id?}`. |
| `POST` | `/v1/grafos/:id/promote` | `:id` is a **variant**: opens a pending proposal **on the class's base** with `diffGraphs(base, variante)` (D13, §3.1). Body: `{evidencia, metrica_esperada}`. |
| `POST` | `/v1/grafos/:id/offer` | `:id` is a **base**: opens a pending proposal **on the named variant** with `diffGraphs(variante, base)` (D13, §3.1). Body: `{variante_id, evidencia, metrica_esperada}`. |
| `GET` | `/v1/classes` | The catalogue of registered classes. |
| `GET` | `/v1/grafos` | Every lineage. |
| `GET` | `/v1/grafos/:id` | One lineage, with its current-version pointer. |
| `GET` | `/v1/grafos/:id/versoes` | The whole chain of versions, including the ones abandoned by a reversal. |
| `GET` | `/v1/grafo-versoes/:id` | One version, with the complete `snapshot`. |
| `POST` | `/v1/propostas` | Creates a pending proposal. |
| `GET` | `/v1/propostas` | Lists the proposals in `id` order; optional `status` and `veredito` filters. |
| `GET` | `/v1/propostas/:id` | One proposal, with `operacoes`, `evidencia`, `metrica_esperada`, `resultado`, `motivo_reversao` and `motivo_rejeicao`. |
| `POST` | `/v1/propostas/:id/aprovar` | The human gate: `pending` → `approved`. No body. |
| `POST` | `/v1/propostas/:id/rejeitar` | The human gate: `pending` → `rejected`; demands `motivo`, which goes into `motivo_rejeicao`. |
| `POST` | `/v1/propostas/:id/aplicar` | Runs §5's flow. Demands `approved`. |
| `POST` | `/v1/propostas/:id/reverter` | Moves the pointer back; demands `motivo`. |
| `POST` | `/v1/propostas/:id/resultado` | Closes the experiment: writes the hypothesis's verdict. Does not change the status. |

Error codes, per route:

| Situation | Code | `erro` |
|---|---|---|
| The document failed the gate | `422` | `grafo_invalido` (with `estrutura` and `soundness`) |
| `linhagem.tipo` ≠ `base` in `POST /v1/grafos` | `400` | `linhagem_nao_base` |
| The class already has a base graph | `409` | `classe_ja_registrada` |
| Forking something that is not a `base` lineage | `400` | `base_invalida` |
| The variant's `id` is absent or empty | `400` | `campo_obrigatorio_ausente` |
| The variant's `id` is already a lineage | `409` | `id_ja_registrado` |
| `origem_proposta_id` is not a positive integer | `400` | `origem_proposta_id_invalido` |
| `origem_proposta_id` with no matching proposal | `400` | `origem_proposta_desconhecida` |
| A base with no `versao_corrente_id`, and on either side of a diff too (a defensive invariant) | `409` | `grafo_sem_versao_corrente` |
| A fork that produces an already existing snapshot | `409` | `bifurcacao_sem_efeito` |
| Promoting something that is not a variant, or offering to another class's variant | `400` | `variante_invalida` |
| Offering from something that is not a `base` lineage | `400` | `base_invalida` |
| `variante_id` absent or empty in the offer | `400` | `campo_obrigatorio_ausente` |
| A promotion/offer whose two snapshots already agree on `nos`/`arestas` | `422` | `diff_sem_efeito` |
| `versao_alvo` does not exist or belongs to another graph | `400` | `versao_alvo_desconhecida` |
| An operation of an unknown type, with no inverse or malformed | `400` | `operacoes_invalidas` |
| Approving/rejecting a proposal that is not `pending` | `409` | `proposta_nao_pendente` |
| Applying a proposal that did not go through the human gate | `409` | `proposta_nao_aprovada` |
| Reverting, or closing the experiment of, a proposal that is not `applied` | `409` | `proposta_nao_aplicada` |
| The base moved underneath the proposal | `409` | `proposta_desatualizada` |
| The operation does not apply to the snapshot | `422` | `operacao_inaplicavel` |
| A result identical to the current version, or to a version of another lineage (`existing_graph_id`); an earlier version of the same lineage is re-activated instead (t1594) | `422` | `version_without_effect` |
| Reverting an applied proposal that a later one superseded on the same version (`superseded_by_proposal_id`, t1594) | `409` | `stale_proposal` |
| Reverting or rejecting with no reason | `400` | `motivo_obrigatorio` |
| `evidencia` or `metrica_esperada` absent; `execucao_id`/`depois` absent or not numeric | `400` | `campo_obrigatorio_ausente` |
| A result already written by an earlier execution | `409` | `proposta_ja_avaliada` |
| `metrica_esperada` without the `{nome, direcao, de, para}` shape | `422` | `metrica_esperada_invalida` |
| No job of the execution ran under `versao_aplicada_id` | `422` | `execucao_sem_evidencia` |
| A resource that does not exist | `404` | `grafo_desconhecido` / `grafo_versao_desconhecida` / `proposta_desconhecida` |

One refusal of this family does not live on any route of the table above, and
belongs here anyway because it is the enforcement point of the version state this
document's §1 declares. `POST /v1/jobs` answers `409` when the
`graph_version_id` it is given RESOLVES and its `contracts_state` is not
`checked`:

| Situation | Code | `error` |
|---|---|---|
| The named version was never contract-checked (a skill pin resolves to nothing) | `409` | `graph_version_unchecked` |
| The named version ran the check and failed it | `409` | `graph_version_contracts_failed` |
| The named version does not resolve in the job's own project, and does resolve in another one | `409` | `cross_project_reference` |

The first two carry `graph_version_id` and `contracts` (`{state, problems}`) as
sibling context; the third carries `graph_version_id` and `project_id` the same
way. A job with no `graph_version_id`, or with one that resolves in NO project,
is not gated: there is no version to read a state off.

**Where that check looks is the job's own project (D25).** The version id is a
content hash, so the same one may exist once per project, and a job may not run
against another project's copy of it — which is why "does not resolve" splits in
two: a hash nobody registered is still free text, and a hash somebody else
registered is a reference crossing a partition. The refusal is loud here, unlike
the cross-project `origem_proposta_id` above, which answers the same code a
nonexistent proposal gets: a proposal id is a sequence and saying "it exists
elsewhere" would leak which numbers are taken, while a version id is content the
caller is already holding.

**Job and execution reads are scoped by project too.** `GET /v1/jobs`,
`GET /v1/jobs/:id`, `GET /v1/jobs/:id/events`, `GET /v1/jobs/:id/context`,
`GET /v1/executions`, `GET /v1/executions/:id` and
`GET /v1/executions/:id/metrics-by-version` resolve `project_id` the way every
route of this family does (default project 1, `404 unknown_project` for one
nobody declared), a job of another project answers the same `404 not_found` a
nonexistent id gets, and every count of a round — `jobs`, `blocked_jobs`,
`pending_input_requests`, `finished_at` and the per-version/per-node
breakdowns — is computed over one project's jobs alone, because `execution_id`
is a number an operator chooses and two projects collide on it as a matter of
course. `input_requests_by_node` on the metrics route is the one figure not yet
scoped: it is counted in `repositories/input-request.ts`, which is another
ticket's slice.

**And the writes that declare a project refuse one that does not exist (t417).**
`POST /v1/jobs`, `POST /v1/intake` and `POST /v1/webhooks` let the caller name
the partition a NEW row is born in, and until this ticket each of them took any
integer. The paired reads had already begun refusing an undeclared one, so the
combination wrote rows nothing could read back. All three now answer
`404 unknown_project` with `project_id` as a sibling field — the same code, the
same message and the same shape the scoped reads answer, because it is the same
question asked from the other side. For `POST /v1/jobs` the check lives in
`createJob` itself rather than on the route, which is what also closes the
second door into it: `POST /v1/intake/:id/confirmations` creates one job per
item under the draft's own `project_id`, and a draft born under a phantom
project would otherwise have produced exactly the rows this refusal exists to
stop.

`POST /v1/leases` and `PATCH /v1/settings` are deliberately NOT part of that,
and the reason is the asymmetry itself: `GET /v1/leases`'s `?project_id=` is a
non-validating filter and `GET /v1/settings` defaults an absent scope to `1`
and refuses no unknown one, so on those two tables read and write are equally
lenient and there is nothing to bring back into line. Scoping either table for
the first time — write AND read together — is a decision of its own.
`test/write-scope-guard.test.ts` is where that audit is written down, so a
future write route on a partitioned table cannot land unclassified.

**The rows the gap already produced are reassigned, never deleted.**
`migrations/0031_reassign_orphan_projects.sql` moves every `job`,
`webhook_subscription` and `intake_draft` row whose `project_id` matches no
`project` onto project `1` (`default`, seeded by `0026` and removable by no
route). An `UPDATE` and never a `DELETE`: nothing is ever removed (D2, D15).
`intake_draft` is included even though its own reads stay unscoped, because
`confirmDraft` hands `draft.project_id` to `createJob` — leaving those drafts
alone would have made them newly unconfirmable, a regression caused by the fix
rather than by the bug.

The error body always carries `erro` — a stable, machine-readable code — and,
when there is something to explain, a `mensagem` for people. In `grafo_invalido`
it comes with §4's whole report (`estrutura` and `soundness`), which is what
makes it possible to point at the rule and the target instead of only saying
"invalid".

Implementation: [`routes/grafos.ts`](../../packages/core/src/routes/graphs.ts),
[`routes/propostas.ts`](../../packages/core/src/routes/proposals.ts),
[`dominio/hypothesis.ts`](../../packages/core/src/domain/hypothesis.ts) (the
verdict, pure) and [`repositorios/`](../../packages/core/src/repositories). Only
`src/db/` touches the SQLite driver (D1); repositories and routes are handed the
database already open.

---

## 7. What this layer does not do yet

Every item here is another ticket's declared scope, not an oversight:

- **A three-way merge between a variant and its base** (D13). Promoting and
  offering already exist (`/promote` and `/offer`, §6), but on top of a diff
  between the **two current snapshots** and nothing else: the engine does not
  know the fork point. The consequence is asymmetric and worth saying out loud —
  an offer **overwrites** the nodes and edges where the variant had already
  diverged, instead of laying only the base's own increment on top. Until that
  changes, offering to a variant that has moved on its own is a decision for
  whoever approves the proposal, not an implementation detail. A diff anchored on
  the ancestor (`base-at-the-fork` → `current-base`) is real future work.
- **Running an operation's inverse** — here only its shape is validated.
- **Registering a new manual version over an existing lineage**, outside the
  proposal flow.
- **Reverting to an arbitrary version**, outside a proposal's
  `target_version` / `applied_version_id` pair.
- **Human approval/rejection** as an API action.
- **Computing `depois` automatically** from the telemetry, and firing the verdict
  "when the execution ends": there is no named-metric engine and no
  finished-execution entity or event in v1
  ([`routes/executions.ts`](../../packages/core/src/routes/executions.ts)).
  Closing the experiment is always an explicit API call (§5).
- **The identity of the caller.** Authentication is closed — every one of
  these routes demands a credential —, but a token proves possession, not a
  person: the `actor` of the events is
  `{type: "system", ref: "control-plane"}`, the component that acted, and none of
  these routes accepts an `actor` in the body.
