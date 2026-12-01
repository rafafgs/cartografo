/**
 * Access to the `proposal` table (t101, FR7/FR8/FR9).
 *
 * A proposal is a HYPOTHESIS (`notes/2026-08-14-learning.md`): target
 * artifact and version, semantic diff, the evidence that motivated it and the
 * metric it expects to move. The JSON columns (`operations`, `evidence`,
 * `expected_metric`, `result`) go in and come out parsed by this module —
 * the caller never sees a string.
 *
 * The two state transitions that touch the whole database live here, each in ONE
 * transaction: applying (write the new version + move the pointer + mark the
 * proposal) and reverting (move the pointer back + mark the proposal). A half
 * application — a version written with the pointer standing still, or the other
 * way round — would leave the history lying, which is exactly what D15 buys with
 * append-only.
 *
 * Since t196 the LOG is part of each of those transactions: applying records
 * `graph_version.registered` + `graph_version.applied` through
 * `graphs.ts`'s `recordVersionBirth`, and reverting records one
 * `graph_version.reverted`. Same rule as the rows — projection and event land
 * together or not at all.
 *
 * A third transition arrived with t1594: applying a proposal whose result is a
 * version the lineage ALREADY holds re-activates it — the pointer moves, the
 * proposal is marked, one `graph_version.applied` is recorded, and no version
 * row is written ({@link reactivateVersion}). Since a version can therefore be
 * put in force twice, {@link latestProposalInForce} says which applied proposal
 * put it in force most recently, the only one that may be reverted.
 *
 * Like `repositories/graphs.ts`, it receives the already-open database and never
 * touches the driver (D1). The COLUMNS are English since D20's fourth child
 * (t229), the stored VALUES since its fifth (t235), and since t289 so is
 * {@link Proposal}: the reads return the object `/v1` publishes, where there used
 * to be a Portuguese-spelled `ProposalRow`, eleven aliases putting the columns
 * back onto it, and a `toProposal` renaming them forward again.
 *
 * What crosses this file untranslated, and stays that way, is the hypothesis
 * vocabulary — {@link HypothesisOutcome}, {@link ProposalFilter.veredito} and the
 * `veredito`/`antes`/`depois`/`execucao_id` keys inside `result`. That is
 * `domain/hypothesis.ts`'s frozen data format, which D18 carved out of the
 * English rule and D20 does not unfreeze; it looks exactly like the fields
 * renamed around it and it is not one of them.
 */

import type { Database } from '../db/connection.ts';
import { recordEvent } from '../db/events.ts';
import type { GraphDocument } from '../domain/graph.ts';
import type { Verdict } from '../domain/hypothesis.ts';
import type { Operation } from '../domain/operations.ts';
import { API_ACTOR, DEFAULT_PROJECT, now, resolveActor } from './common.ts';
import {
  getVersionSummary,
  insertVersion,
  movePointer,
  recordVersionBirth,
  type GraphVersion,
  type StoredContracts,
} from './graphs.ts';

/**
 * Possible states of a proposal.
 *
 * `approved` is the human gate of principle 5, between the hypothesis and the
 * change (t165): the topographer writes `pending`, a person approves, and only
 * then can it be applied. Rejecting is the other way out of `pending`, and it
 * is terminal.
 */
export type ProposalStatus = 'pending' | 'approved' | 'applied' | 'reverted' | 'rejected';

/**
 * A proposal, as `/v1` publishes it — and as the reads below return it.
 *
 * Every field is the column's own name (t289): there is no second spelling
 * between this and `proposal`, and {@link hydrate} is the whole of the distance
 * between the row and this object — four `JSON.parse`s and one column dropped.
 *
 * `evidence`, `expected_metric` and `result` are `unknown` and stay that way:
 * what is inside them does not move by one byte. Those blobs are
 * `domain/hypothesis.ts`'s `ExpectedMetric` and `Verdict` shapes — `{nome,
 * direcao, de, para}`, `{veredito, antes, depois, execucao_id, avaliado_em}` —
 * which that file documents as a frozen data format D18 left out of the English
 * rule, which no row of the glossary maps, and which D20 does not unfreeze
 * either. Renaming them is a decision somebody has to take on purpose; t226
 * deliberately did not take it, and neither does t289.
 *
 * `operations` is the same story for a different reason: the operation
 * vocabulary is D20's THIRD child, and it travels through here untouched.
 *
 * `project_id` is the partition the proposal and its whole subject live in
 * (D25, t354). A proposal's `graph_id` and `target_version` only identify a row
 * TOGETHER with it — the schema says so with composite foreign keys — so the
 * two state transitions below read it off the proposal rather than taking it as
 * a parameter: an applied version could never belong to a different project
 * than the proposal that produced it.
 */
export interface Proposal {
  id: number;
  project_id: number;
  graph_id: string;
  target_version: string;
  operations: Operation[];
  evidence: unknown;
  expected_metric: unknown;
  status: ProposalStatus;
  applied_version_id: string | null;
  revert_reason: string | null;
  /** Why a PERSON refused the hypothesis; the soundness gate writes `result` instead. */
  rejection_reason: string | null;
  result: unknown;
  created_at: string;
  updated_at: string;
}

/** The row as SQLite returns it: the column names, with the JSON still in TEXT. */
interface RawRow {
  id: number;
  project_id: number;
  graph_id: string;
  target_version: string;
  operations: string;
  evidence: string;
  expected_metric: string;
  status: ProposalStatus;
  applied_version_id: string | null;
  revert_reason: string | null;
  rejection_reason: string | null;
  result: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * Every column of a proposal that anybody reads, each under its own name (t289).
 *
 * `dedupe_key` is deliberately NOT here. It is internal bookkeeping, born
 * English with `migrations/0021_proposta_dedupe_key.sql`, and no caller has ever
 * read its value — `findPendingProposalByDedupeKey` matches on it in a `WHERE`
 * and nothing else. Selecting it would put it on {@link RawRow}, and one spread
 * later the server's own key would be riding out to `/v1` on every proposal
 * (`test/proposal-routes.test.ts` pins that it does not).
 */
const COLUMNS = `id, project_id, graph_id, target_version, operations, evidence, expected_metric,
                 status, applied_version_id, revert_reason, rejection_reason, result,
                 created_at, updated_at`;

/**
 * The four JSON columns, parsed; every other field passes through by name.
 *
 * @param row Row as the driver returned it.
 * @returns The proposal, as the API publishes it.
 */
function hydrate(row: RawRow): Proposal {
  return {
    ...row,
    operations: JSON.parse(row.operations) as Operation[],
    evidence: JSON.parse(row.evidence),
    expected_metric: JSON.parse(row.expected_metric),
    result: row.result === null ? null : JSON.parse(row.result),
  };
}

/**
 * The five statuses a `?status=` filter may name (`glossary-wire.md` §1.6).
 *
 * `migrations/0010_proposta_aprovada.sql` holds them in a `CHECK`, and since
 * D20's fifth child (t235) that `CHECK` spells them in English — so there is
 * nothing to translate here and never was anything else: the wire and the column
 * are the same five words. The list survives the map because a `?status=` a
 * caller invented still has to be refused.
 */
export const PROPOSAL_STATUSES: readonly ProposalStatus[] = Object.freeze([
  'pending',
  'approved',
  'applied',
  'reverted',
  'rejected',
]);

/**
 * The `status` a request declared, if the column can hold it.
 *
 * @param value What the query string said.
 * @returns The same word, or `undefined` when the column has no such state.
 */
export function proposalStatusColumn(value: string): ProposalStatus | undefined {
  return PROPOSAL_STATUSES.find((status) => status === value);
}

/**
 * The proposal with this id, optionally only if it lives in a given project.
 *
 * `projectId` is OPTIONAL and that asymmetry is the design (t412, FR1). Two
 * kinds of caller read a proposal by id, and they are asking different
 * questions:
 *
 * - a ROUTE holds an id a stranger typed, so it has to say which project it is
 *   working in; a row of another project then reads as `undefined`, which is
 *   what turns a boundary into the same `404` an unknown id already gets;
 * - the writers in this very file (`applyProposal`, `revertProposal`,
 *   `approveProposal`, `rejectProposal`, `rejectProposalByHuman`,
 *   `recordVerdict`, `appendProposalEvidence`) re-read a row they just wrote
 *   inside their own transaction. They already hold the proposal, and its
 *   partition with it; making them pass it back would be asking them to prove
 *   something they are the source of.
 *
 * A required parameter would have collapsed the two into one, and the collapse
 * would have gone the wrong way: every internal re-read would need a project it
 * has no reason to carry, and the first caller that filled it in with
 * `DEFAULT_PROJECT` would have made the filter a lie.
 *
 * @param db Open database.
 * @param id Proposal id.
 * @param projectId Partition to read inside; every project when unstated.
 * @returns The hydrated proposal, or `undefined`.
 */
export function getProposal(db: Database, id: number, projectId?: number): Proposal | undefined {
  const row = (
    projectId === undefined
      ? db.prepare(`SELECT ${COLUMNS} FROM proposal WHERE id = ?`).get(id)
      : db
          .prepare(`SELECT ${COLUMNS} FROM proposal WHERE project_id = ? AND id = ?`)
          .get(projectId, id)
  ) as RawRow | undefined;
  return row === undefined ? undefined : hydrate(row);
}

/**
 * Creates a pending proposal.
 *
 * @param db Open database.
 * @param data Target (graph and version), operations already validated in shape,
 *   and the hypothesis: the evidence that motivated it and the metric it expects
 *   to move. `dedupeKey` is optional: `POST /proposals` computes and passes one
 *   (t246), and the lineage diff of `routes/graphs.ts` does not — a proposal
 *   nobody keyed reads `null`, which is what the partial unique index of
 *   `migrations/0021_proposta_dedupe_key.sql` treats as always distinct.
 * @returns The proposal as it was written.
 */
export function createProposal(
  db: Database,
  data: {
    /** Partition the target lineage lives in; the default project when unstated. */
    project_id?: number;
    graph_id: string;
    target_version: string;
    operations: Operation[];
    evidence: unknown;
    expected_metric: unknown;
    dedupeKey?: string | null;
  },
): Proposal {
  const createdAt = now();
  const result = db
    .prepare(
      `INSERT INTO proposal (project_id, graph_id, target_version, operations, evidence,
                             expected_metric, status, dedupe_key, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
    )
    .run(
      data.project_id ?? DEFAULT_PROJECT,
      data.graph_id,
      data.target_version,
      JSON.stringify(data.operations),
      JSON.stringify(data.evidence),
      JSON.stringify(data.expected_metric),
      data.dedupeKey ?? null,
      createdAt,
      createdAt,
    );

  const proposal = getProposal(db, Number(result.lastInsertRowid));
  if (proposal === undefined) throw new Error('the proposal was not written');
  return proposal;
}

/* -------------------------------------------------------------------------- */
/* t246 — D21: repeated signal strengthens the pending proposal.               */
/* -------------------------------------------------------------------------- */

/**
 * The PENDING proposal carrying this deduplication key, if there is one.
 *
 * `pending` is in the `WHERE` and not merely likely to be true: uniqueness is
 * scoped to that state on purpose (`migrations/0021_proposta_dedupe_key.sql`), so
 * a key shared with a proposal somebody already rejected, applied or reverted has
 * to read as "no match" here — reposting the same signal after a decision opens a
 * new hypothesis instead of reopening a closed one.
 *
 * `dedupe_key IS NULL` can never reach this: `routes/proposals.ts` always has a
 * key to look up, and the `null` bucket is a real key over a `null` lens, not an
 * absent column. Matching NULL here would be matching every unkeyed row at once.
 *
 * `project_id` is in the `WHERE` and is REQUIRED, unlike {@link getProposal}'s
 * (t412, FR2). It is not a filter a caller may leave off: the index this lookup
 * backs has been `(project_id, dedupe_key)` since
 * `migrations/0026_project_partition.sql`, so a search that leaves the project
 * out is asking a different question from the one uniqueness answers. What it
 * cost while the two disagreed was concrete — the same signal replayed in
 * project 2 found project 1's still-pending proposal and appended its evidence
 * to it, merging two hypotheses about two different graphs that only happen to
 * share a class name.
 *
 * @param db Open database.
 * @param dedupeKey The key `proposalDedupeKey` computed for the incoming signal.
 * @param projectId Partition the incoming signal belongs to.
 * @returns The hydrated proposal, or `undefined` when nothing pending matches.
 */
export function findPendingProposalByDedupeKey(
  db: Database,
  dedupeKey: string,
  projectId: number,
): Proposal | undefined {
  const row = db
    .prepare(
      `SELECT ${COLUMNS} FROM proposal
        WHERE project_id = ? AND dedupe_key = ? AND status = 'pending'`,
    )
    .get(projectId, dedupeKey) as RawRow | undefined;
  return row === undefined ? undefined : hydrate(row);
}

/**
 * Adds one more occurrence to a pending proposal's evidence (t246, FR4).
 *
 * The accumulation is a LIST, and it starts being one only from the second
 * occurrence on: the first repeat wraps whatever was there into a one-element list
 * and appends to it. That asymmetry is the whole reason every reader of
 * `proposal.evidence.<field>` across `core`, `runner` and `cost-surveyor` keeps
 * working unchanged — a proposal nobody repeated is byte-for-byte the object that
 * was posted.
 *
 * Nothing else about the proposal moves. `expected_metric` stays the original
 * hypothesis, not recomputed and not merged: the second signal is more evidence
 * for the same claim, not a new claim (D21, and the ticket's own out of scope).
 *
 * The read and the write are one transaction because they are one fact: two
 * repeats arriving together must not each read the same list and each write it
 * back with one element added.
 *
 * @param db Open database.
 * @param id The pending proposal the route already found by key.
 * @param evidence The new occurrence, exactly as it came off the wire.
 * @returns The updated proposal.
 * @throws {Error} When the row stopped being pending mid-flight — the same guard
 *   {@link approveProposal} uses, for the same reason: strengthening a proposal
 *   somebody just decided on would be writing over their decision.
 */
export function appendProposalEvidence(db: Database, id: number, evidence: unknown): Proposal {
  db.transaction(() => {
    const current = db
      .prepare(`SELECT evidence FROM proposal WHERE id = ? AND status = 'pending'`)
      .get(id) as { evidence: string } | undefined;
    if (current === undefined) {
      throw new Error(`proposal ${id} stopped being pending during the reinforcement`);
    }

    const stored: unknown = JSON.parse(current.evidence);
    const accumulated = Array.isArray(stored) ? [...stored, evidence] : [stored, evidence];

    const effect = db
      .prepare(
        `UPDATE proposal SET evidence = ?, updated_at = ?
          WHERE id = ? AND status = 'pending'`,
      )
      .run(JSON.stringify(accumulated), now(), id);

    if (effect.changes !== 1) {
      throw new Error(`proposal ${id} stopped being pending during the reinforcement`);
    }
  })();

  const proposal = getProposal(db, id);
  if (proposal === undefined) throw new Error(`proposal ${id} is gone`);
  return proposal;
}

/**
 * Marks the proposal as rejected and keeps the report that failed it.
 *
 * This is the SOUNDNESS GATE's rejection, the one that happens inside `apply`,
 * and its story goes in `result`. The human refusal is
 * {@link rejectProposalByHuman}, whose story goes in `rejection_reason` — two
 * columns because the two facts are different, and telling them apart later is
 * the whole point (t165).
 *
 * The guard is `approved` because that is the only status `apply` runs from
 * since t165: a proposal reaches this gate already past the human one.
 *
 * @param db Open database.
 * @param id Proposal.
 * @param report Validation report, written into `result`.
 * @returns The updated proposal.
 */
export function rejectProposal(db: Database, id: number, report: unknown): Proposal {
  db.prepare(
    `UPDATE proposal SET status = 'rejected', result = ?, updated_at = ?
      WHERE id = ? AND status = 'approved'`,
  ).run(JSON.stringify(report), now(), id);

  const proposal = getProposal(db, id);
  if (proposal === undefined) throw new Error(`proposal ${id} is gone`);
  return proposal;
}

/**
 * The human gate says yes: `pending` → `approved` (t165, FR2).
 *
 * Approving changes nothing but the status. It is a decision recorded, not the
 * change itself — applying is a second, deliberate act, and principle 5's
 * ladder is exactly that separation. Since t583 the decision is also a fact in
 * the log, `graph_version.proposal_approved`, carrying who took it; row and
 * event land in one transaction.
 *
 * @param db Open database.
 * @param id Proposal, already checked to be pending by the route.
 * @param actorInput The caller's `actor`, unvalidated — `validateEvent` judges it.
 * @returns The updated proposal.
 * @throws {Error} When the row stopped being pending mid-flight — two people
 *   deciding at once is a 409, never a silent overwrite.
 */
export function approveProposal(db: Database, id: number, actorInput: unknown): Proposal {
  const actor = resolveActor(actorInput, API_ACTOR);
  const moment = now();

  db.transaction(() => {
    const effect = db
      .prepare(
        `UPDATE proposal SET status = 'approved', updated_at = ?
          WHERE id = ? AND status = 'pending'`,
      )
      .run(moment, id);

    if (effect.changes !== 1) {
      throw new Error(`proposal ${id} stopped being pending during approval`);
    }

    const proposal = getProposal(db, id);
    if (proposal === undefined) throw new Error(`proposal ${id} is gone`);

    recordEvent(db, {
      type: 'graph_version.proposal_approved',
      project_id: proposal.project_id,
      execution_id: null,
      entity: { type: 'graph_version', id: proposal.target_version },
      actor,
      occurred_at: moment,
      data: { graph_id: proposal.graph_id, proposal_id: proposal.id },
    });
  })();

  const proposal = getProposal(db, id);
  if (proposal === undefined) throw new Error(`proposal ${id} is gone`);
  return proposal;
}

/**
 * The human gate says no: `pending` → `rejected`, with the reason (t165, FR3).
 *
 * `result` is deliberately untouched. That column carries either the report
 * of the soundness gate that failed a proposal or the verdict of a hypothesis
 * that was applied; a human "not worth it" is a third fact, and giving it its
 * own column is what keeps the three readable apart afterwards. Since t583 it
 * is also `graph_version.proposal_rejected` in the log, with who said no.
 *
 * @param db Open database.
 * @param id Proposal, already checked to be pending by the route.
 * @param reason Why, required and non-blank — a rejection with no reason loses
 *   the half of the fact the topographer would learn from.
 * @param actorInput The caller's `actor`, unvalidated — `validateEvent` judges it.
 * @returns The updated proposal.
 * @throws {Error} When the row stopped being pending mid-flight.
 */
export function rejectProposalByHuman(
  db: Database,
  id: number,
  reason: string,
  actorInput: unknown,
): Proposal {
  const actor = resolveActor(actorInput, API_ACTOR);
  const moment = now();

  db.transaction(() => {
    const effect = db
      .prepare(
        `UPDATE proposal SET status = 'rejected', rejection_reason = ?, updated_at = ?
          WHERE id = ? AND status = 'pending'`,
      )
      .run(reason, moment, id);

    if (effect.changes !== 1) {
      throw new Error(`proposal ${id} stopped being pending during rejection`);
    }

    const proposal = getProposal(db, id);
    if (proposal === undefined) throw new Error(`proposal ${id} is gone`);

    recordEvent(db, {
      type: 'graph_version.proposal_rejected',
      project_id: proposal.project_id,
      execution_id: null,
      entity: { type: 'graph_version', id: proposal.target_version },
      actor,
      occurred_at: moment,
      data: { graph_id: proposal.graph_id, proposal_id: proposal.id, reason },
    });
  })();

  const proposal = getProposal(db, id);
  if (proposal === undefined) throw new Error(`proposal ${id} is gone`);
  return proposal;
}

/**
 * Applies the proposal: new version + pointer + status, in one transaction (D15).
 *
 * @param db Open database.
 * @param data Approved proposal, already validated document, its hash and what
 *   the contract check answered about the document the operations produced
 *   (t283) — recomputed by the route, because a proposal is a change and the
 *   target's stored answer is about a different document.
 * @returns The proposal and the new version, as they were written.
 */
export function applyProposal(
  db: Database,
  data: {
    proposal: Proposal;
    versionId: string;
    document: GraphDocument;
    contracts: StoredContracts;
    /** The caller's `actor`, unvalidated; `API_ACTOR` when absent (t583). */
    actor?: unknown;
  },
): { proposal: Proposal; version: GraphVersion } {
  const { proposal, versionId, document, contracts } = data;
  const actor = resolveActor(data.actor, API_ACTOR);
  const moment = now();

  db.transaction(() => {
    insertVersion(db, {
      project_id: proposal.project_id,
      id: versionId,
      graph_id: proposal.graph_id,
      parent_version: proposal.target_version,
      snapshot: document,
      source: 'proposal',
      proposal_id: proposal.id,
      created_at: moment,
      contracts,
    });

    movePointer(db, proposal.graph_id, versionId, proposal.project_id);

    // The same pair the two bootstrap paths record, this time with the proposal
    // that produced the snapshot: a version born of a hypothesis is exactly what
    // the surveyor will later cross with the telemetry of the round that ran it.
    recordVersionBirth(db, {
      projectId: proposal.project_id,
      graphId: proposal.graph_id,
      versionId,
      parentVersion: proposal.target_version,
      source: 'proposal',
      proposalId: proposal.id,
      moment,
      actor,
    });

    const effect = db
      .prepare(
        `UPDATE proposal SET status = 'applied', applied_version_id = ?, updated_at = ?
          WHERE id = ? AND status = 'approved'`,
      )
      .run(versionId, moment, proposal.id);

    // The whole transaction falls if the proposal stopped being approved between
    // the route's check and this UPDATE: applying twice is a 409, never two
    // versions (FR8/AT19).
    if (effect.changes !== 1) {
      throw new Error(`proposal ${proposal.id} stopped being approved during the application`);
    }
  })();

  const updated = getProposal(db, proposal.id);
  if (updated === undefined) throw new Error(`proposal ${proposal.id} is gone`);

  const version = getVersionSummary(db, versionId, proposal.project_id);
  if (version === undefined) throw new Error(`version ${versionId} was not written`);

  return { proposal: updated, version };
}

/**
 * Applies a proposal whose result is an EARLIER version of the same lineage
 * (t1594, FR13): the pointer moves to the existing row, in one transaction with
 * the proposal's status and one `graph_version.applied`.
 *
 * Nothing is written to `graph_version` and no `graph_version.registered` is
 * recorded: the version id is a content hash, so that version is already
 * written, and putting it in force again is a pointer move (D15). The guard is
 * `applyProposal`'s own — a proposal that stopped being approved mid-flight
 * rolls the whole transaction back.
 *
 * @param db Open database.
 * @param data Approved proposal, the existing version it lands on, and the
 *   caller's `actor`, if any.
 * @returns The updated proposal and the existing version, as `applyProposal` returns them.
 */
export function reactivateVersion(
  db: Database,
  data: { proposal: Proposal; versionId: string; actor?: unknown },
): { proposal: Proposal; version: GraphVersion } {
  const { proposal, versionId } = data;
  const actor = resolveActor(data.actor, API_ACTOR);
  const moment = now();

  db.transaction(() => {
    movePointer(db, proposal.graph_id, versionId, proposal.project_id);

    const effect = db
      .prepare(
        `UPDATE proposal SET status = 'applied', applied_version_id = ?, updated_at = ?
          WHERE project_id = ? AND id = ? AND status = 'approved'`,
      )
      .run(versionId, moment, proposal.project_id, proposal.id);
    if (effect.changes !== 1) {
      throw new Error(`proposal ${proposal.id} stopped being approved during the application`);
    }

    recordEvent(db, {
      type: 'graph_version.applied',
      project_id: proposal.project_id,
      execution_id: null,
      entity: { type: 'graph_version', id: versionId },
      actor,
      occurred_at: moment,
      data: { graph_id: proposal.graph_id, proposal_id: proposal.id },
    });
  })();

  const updated = getProposal(db, proposal.id);
  if (updated === undefined) throw new Error(`proposal ${proposal.id} is gone`);

  const version = getVersionSummary(db, versionId, proposal.project_id);
  if (version === undefined) throw new Error(`version ${versionId} is gone`);

  return { proposal: updated, version };
}

/**
 * The still-applied proposal that put a version in force most recently
 * (t1594, FR14): the greatest `graph_version.applied` event of that version,
 * project and lineage whose proposal is still `applied`.
 *
 * @param db Open database.
 * @param where The version, its lineage and its project.
 * @returns That proposal's id, or `undefined` when no applied proposal did.
 */
export function latestProposalInForce(
  db: Database,
  where: { projectId: number; graphId: string; versionId: string },
): number | undefined {
  const row = db
    .prepare(
      `SELECT p.id AS id
         FROM event e
         JOIN proposal p
           ON p.id = json_extract(e.data, '$.proposal_id')
          AND p.project_id = e.project_id
        WHERE e.type = 'graph_version.applied'
          AND e.project_id = ?
          AND e.entity_type = 'graph_version'
          AND e.entity_id = ?
          AND json_extract(e.data, '$.graph_id') = ?
          AND p.graph_id = ?
          AND p.status = 'applied'
          AND p.applied_version_id = e.entity_id
        ORDER BY e.id DESC
        LIMIT 1`,
    )
    .get(where.projectId, where.versionId, where.graphId, where.graphId) as { id: number } | undefined;
  return row?.id;
}

/**
 * Reverts the proposal: the pointer goes back to the target version and nothing is erased.
 *
 * The abandoned version stays in `graph_version`, including in the history
 * listing — it is where the topographer will pull telemetry from later, crossing
 * it with the reason recorded here.
 *
 * @param db Open database.
 * @param data Applied proposal, the reason (required, D15 / event
 *   `graph_version.reverted`) and the caller's `actor`, if any (t583).
 * @returns The updated proposal.
 */
export function revertProposal(
  db: Database,
  data: { proposal: Proposal; reason: string; actor?: unknown },
): Proposal {
  const { proposal, reason } = data;
  const actor = resolveActor(data.actor, API_ACTOR);
  const moment = now();

  // The subject of `graph_version.reverted` is the ABANDONED version, and an
  // applied proposal always names it — `applyProposal` writes the column in the
  // same transaction that sets the status. Reading it before opening this one
  // means a row that somehow lost it fails without having moved a pointer.
  const abandoned = proposal.applied_version_id;
  if (abandoned === null) {
    throw new Error(`proposal ${proposal.id} is applied without an applied version`);
  }

  db.transaction(() => {
    movePointer(db, proposal.graph_id, proposal.target_version, proposal.project_id);

    const effect = db
      .prepare(
        `UPDATE proposal SET status = 'reverted', revert_reason = ?, updated_at = ?
          WHERE id = ? AND status = 'applied'`,
      )
      .run(reason, moment, proposal.id);

    if (effect.changes !== 1) {
      throw new Error(`proposal ${proposal.id} stopped being applied during the reversion`);
    }

    // ONE event, and no `registered`/`applied`: reverting writes no version, it
    // moves a pointer back over history that stays intact (D15).
    recordEvent(db, {
      type: 'graph_version.reverted',
      project_id: proposal.project_id,
      execution_id: null,
      entity: { type: 'graph_version', id: abandoned },
      actor,
      occurred_at: moment,
      data: {
        graph_id: proposal.graph_id,
        target_version: proposal.target_version,
        reason,
      },
    });
  })();

  const updated = getProposal(db, proposal.id);
  if (updated === undefined) throw new Error(`proposal ${proposal.id} is gone`);
  return updated;
}

/* -------------------------------------------------------------------------- */
/* t112 — hypothesis outcome. Identifiers in English (D18); the column and the  */
/* payload keys stay in Portuguese, mirroring what is already published (FR8).  */
/* -------------------------------------------------------------------------- */

/** What gets written into `proposal.result` when the experiment closes. */
export interface HypothesisOutcome {
  veredito: Verdict;
  /** The `de` the proposal declared — the baseline the verdict compared against. */
  antes: number;
  depois: number;
  execucao_id: number;
  avaliado_em: string;
}

/** Arguments of `recordVerdict`, already judged and checked against telemetry. */
export interface VerdictRecord {
  proposal: Proposal;
  executionId: number;
  after: number;
  verdict: Verdict;
  before: number;
}

/**
 * Writes the outcome of the hypothesis, once (t112, FR5/FR6).
 *
 * The status does NOT change: a proposal that made things worse stays
 * `applied`, and reverting remains a human decision (README, principle 5).
 * "Piorou" is data, not an action.
 *
 * The `UPDATE` is guarded by `result IS NULL AND status = 'applied'`, the
 * same concurrency pattern `applyProposal`/`revertProposal` use: two callers
 * closing the same experiment at once is a `409`, never a verdict silently
 * overwritten by whoever arrived last.
 *
 * @param db Open handle.
 * @param data Proposal, execution that produced the evidence, measured value and
 *   the verdict already computed by `computeVerdict`.
 * @returns The proposal as it was written.
 * @throws {Error} When the row stopped matching the guard mid-flight.
 */
export function recordVerdict(db: Database, data: VerdictRecord): Proposal {
  const { proposal } = data;
  const outcome: HypothesisOutcome = {
    veredito: data.verdict,
    antes: data.before,
    depois: data.after,
    execucao_id: data.executionId,
    avaliado_em: now(),
  };

  const effect = db
    .prepare(
      `UPDATE proposal SET result = ?, updated_at = ?
        WHERE id = ? AND result IS NULL AND status = 'applied'`,
    )
    .run(JSON.stringify(outcome), outcome.avaliado_em, proposal.id);

  if (effect.changes !== 1) {
    throw new Error(`proposal ${proposal.id} stopped being evaluable during the write`);
  }

  const updated = getProposal(db, proposal.id);
  if (updated === undefined) throw new Error(`proposal ${proposal.id} is gone`);
  return updated;
}

/** Optional cuts of the proposal listing (t112, FR8). */
export interface ProposalFilter {
  /** Partition to list; every project when unstated (t412, FR3). */
  project_id?: number;
  status?: string;
  /** Read out of `result.veredito`; a proposal with no outcome never matches. */
  veredito?: string;
}

/**
 * Lists proposals in id order, optionally filtered (t112, FR8).
 *
 * `status=applied&veredito=piorou` is the reversal-suggestion queue: the
 * hypotheses that made things worse and are still in force. It is a filtered
 * read and nothing else — no notification surface is implied by it.
 *
 * @param db Open handle.
 * @param filter Optional cuts; absent keys mean "no filter".
 * @returns Proposals with the JSON columns already parsed, in id order.
 */
export function listProposals(db: Database, filter: ProposalFilter = {}): Proposal[] {
  const conditions: string[] = [];
  const values: unknown[] = [];

  if (filter.project_id !== undefined) {
    conditions.push('project_id = ?');
    values.push(filter.project_id);
  }
  if (filter.status !== undefined) {
    conditions.push('status = ?');
    values.push(filter.status);
  }
  if (filter.veredito !== undefined) {
    conditions.push("json_extract(result, '$.veredito') = ?");
    values.push(filter.veredito);
  }

  const where = conditions.length === 0 ? '' : ` WHERE ${conditions.join(' AND ')}`;
  const rows = db
    .prepare(`SELECT ${COLUMNS} FROM proposal${where} ORDER BY id`)
    .all(...values) as RawRow[];
  return rows.map(hydrate);
}
