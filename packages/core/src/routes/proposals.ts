/**
 * Proposal routes (t101, FR7/FR8/FR9).
 *
 * `POST /proposals/:id/apply` is the whole D15 flow in one handler: apply ops →
 * validate soundness on the RESULT → write the new version → move the pointer.
 * The order is not negotiable: the gate runs over the document that would come
 * out, not over the one that went in, because it is the composition of the
 * operations that breaks the graph — each of them in isolation can be flawless.
 *
 * A rejection does not erase the proposal: it becomes `rejected` with the report
 * in `result`. A failed hypothesis is evidence for the topographer (t110),
 * not rubbish.
 *
 * Concurrency between proposals is out of scope (t118): if the base moved under
 * the proposal, it is refused with a 409 instead of being rebased automatically.
 *
 * One function per route, and `registerProposals` is the list of them (t210).
 * This was one function of 377 lines, which meant every proposal ticket landed
 * on the same lines and conflicted with every other. The handlers below take
 * `db` as their first parameter instead of closing over it — that is the whole
 * of what the split cost, and no behaviour moved with it.
 *
 * What the routes return is what `repositories/proposals.ts` returns, handed
 * back untouched (t226 FR1, t289). There used to be a `toProposal` wrapper
 * around every one of them, and a `wireStatus` helper that ran a whole proposal
 * through it to read one field; both are gone, because the row spells every
 * field the way `/v1` publishes it and `proposal.status` since D20's fifth child
 * (t235) is already the word the wire carries.
 *
 * ONE flow here stays Portuguese on the way in, and it is deliberate:
 * `POST /proposals/:id/outcome` takes `{execucao_id, depois}` and
 * `GET /proposals?veredito=` filters on the Portuguese verdict. Both are the
 * hypothesis vocabulary of `domain/hypothesis.ts` — `{nome, direcao, de, para}`
 * and `{veredito, antes, depois, …}` — which that file documents as a frozen
 * data format D18 left out of the English rule, which the glossary maps nowhere,
 * and which D20's list of what it unfreezes does not mention. t226 translates
 * the KEYS that carry those blobs (`evidence`, `expected_metric`, `result`) and
 * not one byte of what is inside them (FR5). Whoever renames them does it on
 * purpose, in a ticket that says so.
 *
 * ## Every handler here resolves a project first (t412)
 *
 * `proposal` has carried `project_id` since t354 and none of these routes read
 * it: `load()` resolved a `:id` with `WHERE id = ?` alone, the listing crossed
 * every project, and `create()` looked its graph and its version up in the
 * default project whatever the caller declared — so a proposal posted with
 * `?project_id=2` could only ever be refused or written to project 1.
 *
 * So the first thing every handler does is `requireProject`, the same call
 * `routes/hook-secrets.ts` and `routes/graphs.ts` already open with, and a
 * declared project nothing answers to is a `404 unknown_project` before a
 * proposal is read at all. A proposal that exists in ANOTHER project answers
 * the `404 unknown_proposal` an unknown id answers: same shape
 * `routes/graphs.ts` chose for `unknown_origin_proposal`, because two codes
 * would leak which ids are taken elsewhere and would make a partition read as
 * a permission problem.
 *
 * Resolving the project is half of it. `apply`, `revert` and `outcome` go on to
 * read the graph lineage, the versions, the skill registry and the execution
 * metrics through repository functions whose `projectId` parameter defaults to
 * project 1, so each of those reads is handed `projectOf(proposal)` (t1331, #5).
 * Left to the default, a proposal of project 2 was judged against project 1's
 * graph (`stale_proposal`, or `unknown_graph` for a graph only project 2 holds),
 * project 1's registry and project 1's jobs. `applyProposal` and `revertProposal`
 * already wrote through `projectOf(proposal)`; it was the reads in front of them
 * that did not.
 *
 * That is also why every registration below is wrapped in `withValidation`:
 * `requireProject` reads the scope off the wire, and a `?project_id=` that is
 * not an integer is a `ValidationError` — a `400` about the request, not a
 * `500` about the server.
 *
 * t255 is the ticket that proved the freeze is load-bearing rather than an
 * oversight, and it changed nothing here: the cost surveyor was writing an
 * `expected_metric` of its own invention (`{descricao, alvo, teto_ou_fator}`),
 * so every outcome it opened came back `422 invalid_expected_metric` from the
 * check below. The fix was on the lens's side — emit the shape this validator
 * already accepts — and not a second shape for this validator to learn.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import type { Database } from '../db/connection.ts';
import {
  classifyContracts,
  validateContracts,
  validateGraph,
  type GraphDocument,
} from '../domain/graph.ts';
import { hashSnapshot, proposalDedupeKey } from '../domain/hash.ts';
import { isExpectedMetric, validateExpectedMetric, verdictFor } from '../domain/hypothesis.ts';
import {
  applyOperations,
  validateOperation,
  ApplicationError,
  type Operation,
} from '../domain/operations.ts';
import { getGraph, getVersion } from '../repositories/graphs.ts';
import { metricsByVersion } from '../repositories/job.ts';
import {
  appendProposalEvidence,
  applyProposal,
  approveProposal,
  findPendingProposalByDedupeKey,
  getProposal,
  createProposal,
  latestProposalInForce,
  listProposals,
  proposalStatusColumn,
  recordVerdict,
  rejectProposal,
  rejectProposalByHuman,
  reactivateVersion,
  revertProposal,
  type Proposal,
} from '../repositories/proposals.ts';
import { getSkill } from '../repositories/skill.ts';
import { isObject } from '../util/is-object.ts';
import {
  ERROR_RESPONSE_SCHEMA,
  OPEN_OBJECT_SCHEMA,
  refusal,
  requireProject,
  withValidation,
} from './common.ts';

interface IdParam {
  Params: { id: string };
}

/**
 * A proposal's `:id` on the wire (t200, FR1).
 *
 * A STRING, and this one is load-bearing rather than merely tidy: `load()` at the
 * bottom of this file turns a non-numeric id into a `404` on purpose, and
 * `test/proposal-routes.test.ts` pins it (`/v1/proposals/nao-numerico` → 404).
 * Declaring `integer` here would hand the request to ajv first, which would
 * refuse it with a `400` in the framework's own shape and delete a documented
 * behaviour in the name of documenting it.
 */
const ID_PARAM_SCHEMA = {
  type: 'object',
  properties: { id: { type: 'string' } },
  required: ['id'],
} as const;

/**
 * `POST /proposals` — the three statuses the handler answers.
 *
 * The body is open, like every other on this surface: `create` below checks
 * `graph_id`, `target_version`, the hypothesis pair and the operations by hand,
 * one refusal code each, and a schema that pre-empted any of them would replace a
 * named `{error, …}` with ajv's own (t171, FR5).
 *
 * The `200` arrived with t246 and is the deduplication answer: a signal that
 * repeats a still-pending proposal strengthens it instead of cloning it, so the
 * body carries a proposal that already existed. `201` means a row was written,
 * `200` means one grew — and telling them apart is the only way a caller knows
 * which of the two happened (D21).
 */
const CREATE_PROPOSAL_SCHEMA = {
  body: OPEN_OBJECT_SCHEMA,
  response: {
    200: OPEN_OBJECT_SCHEMA,
    201: OPEN_OBJECT_SCHEMA,
    400: ERROR_RESPONSE_SCHEMA,
    // Since t412: the scope is resolved before the body is read, so a
    // `project_id` nothing answers to is refused here like anywhere else.
    404: ERROR_RESPONSE_SCHEMA,
  },
} as const;

/**
 * `POST /proposals/:id/approve` — the human gate's yes.
 *
 * The handler reads an optional `actor` off the body (t583), and a `400` is
 * that actor being an agent. Still no `body` entry, and that is deliberate: a
 * declared object schema refuses a POST with no body at all as
 * `400 invalid_body`, and callers post this route bodyless today (the
 * surveyor's t285 e2e does). The body is read leniently by hand instead. Same
 * for `/apply` below.
 */
const APPROVE_SCHEMA = {
  params: ID_PARAM_SCHEMA,
  response: {
    200: OPEN_OBJECT_SCHEMA,
    400: ERROR_RESPONSE_SCHEMA,
    404: ERROR_RESPONSE_SCHEMA,
    409: ERROR_RESPONSE_SCHEMA,
  },
} as const;

/**
 * `POST /proposals/:id/reject` and `POST /proposals/:id/revert`, which answer the
 * same four statuses: both demand a `reason` in the body (`400` when it is
 * missing) and both refuse a proposal that is in the wrong state (`409`).
 */
const REASONED_DECISION_SCHEMA = {
  params: ID_PARAM_SCHEMA,
  body: OPEN_OBJECT_SCHEMA,
  response: {
    200: OPEN_OBJECT_SCHEMA,
    400: ERROR_RESPONSE_SCHEMA,
    404: ERROR_RESPONSE_SCHEMA,
    409: ERROR_RESPONSE_SCHEMA,
  },
} as const;

/**
 * `POST /proposals/:id/apply` — the D15 flow, and the only route here whose `422`
 * is the gate's verdict on the document that would come out. The body carries
 * the optional `actor`, and is undeclared for the reason `/approve`'s is (t583).
 */
const APPLY_SCHEMA = {
  params: ID_PARAM_SCHEMA,
  response: {
    200: OPEN_OBJECT_SCHEMA,
    400: ERROR_RESPONSE_SCHEMA,
    404: ERROR_RESPONSE_SCHEMA,
    409: ERROR_RESPONSE_SCHEMA,
    422: ERROR_RESPONSE_SCHEMA,
  },
} as const;

/**
 * `POST /proposals/:id/outcome` — the experiment closes.
 *
 * The body stays open for the usual reason and for one more: its keys are
 * `execucao_id`/`depois`, the frozen hypothesis vocabulary this file's header
 * defends, and naming them in a schema would be the first place anyone renamed
 * them by accident.
 */
const OUTCOME_SCHEMA = {
  params: ID_PARAM_SCHEMA,
  body: OPEN_OBJECT_SCHEMA,
  response: {
    200: OPEN_OBJECT_SCHEMA,
    400: ERROR_RESPONSE_SCHEMA,
    404: ERROR_RESPONSE_SCHEMA,
    409: ERROR_RESPONSE_SCHEMA,
    422: ERROR_RESPONSE_SCHEMA,
  },
} as const;

/**
 * `GET /proposals` — the listing and its two optional filters.
 *
 * Both are untyped strings and neither is an enum: `list()` maps an unknown
 * `?status=` to a query that matches nothing, and `?veredito=` is the frozen
 * hypothesis vocabulary. An enum here would turn "matches nothing" into a `400`,
 * which is a different answer to the same request.
 */
const LIST_PROPOSALS_SCHEMA = {
  querystring: {
    type: 'object',
    properties: {
      // A STRING like its two neighbours, and for the same reason they are:
      // declaring `integer` hands the request to ajv, which would refuse a
      // malformed scope with the framework's own body instead of the
      // `validation_failed` every other route in this package answers.
      project_id: { type: 'string' },
      status: { type: 'string' },
      veredito: { type: 'string' },
    },
  },
  response: { 200: OPEN_OBJECT_SCHEMA, 404: ERROR_RESPONSE_SCHEMA },
} as const;

/** `GET /proposals/:id` — one proposal, or the `404` that says there is none. */
const READ_PROPOSAL_SCHEMA = {
  params: ID_PARAM_SCHEMA,
  response: {
    200: OPEN_OBJECT_SCHEMA,
    404: ERROR_RESPONSE_SCHEMA,
  },
} as const;

/**
 * Registers the proposal routes in the given scope (already carrying the /v1 prefix).
 *
 * @param app Fastify scope.
 * @param db Already open database; the routes never open their own (D1).
 */
export function registerProposals(app: FastifyInstance, db: Database): void {
  app.post('/proposals', { schema: CREATE_PROPOSAL_SCHEMA }, (request, reply) =>
    withValidation(reply, () => create(db, request, reply)),
  );

  /* ------------------------------------------------------------------------ */
  /* t165 — the human gate. The tela has offered `Aprovar`/`Rejeitar` since     */
  /* t111 against routes that did not exist; these are them.                    */
  /* ------------------------------------------------------------------------ */

  app.post<IdParam>('/proposals/:id/approve', { schema: APPROVE_SCHEMA }, (request, reply) =>
    withValidation(reply, () => approve(db, request, reply)),
  );
  app.post<IdParam>('/proposals/:id/reject', { schema: REASONED_DECISION_SCHEMA }, (request, reply) =>
    withValidation(reply, () => reject(db, request, reply)),
  );
  app.post<IdParam>('/proposals/:id/apply', { schema: APPLY_SCHEMA }, (request, reply) =>
    withValidation(reply, () => apply(db, request, reply)),
  );
  app.post<IdParam>('/proposals/:id/revert', { schema: REASONED_DECISION_SCHEMA }, (request, reply) =>
    withValidation(reply, () => revert(db, request, reply)),
  );

  /* ------------------------------------------------------------------------ */
  /* t112 — the next run closes the proposal. Route segments are code and were  */
  /* renamed to English with the rest of the surface (t127, FR3); the payload   */
  /* keys of THIS one stay Portuguese, because they are the frozen hypothesis   */
  /* vocabulary the file header explains (t226, FR5).                           */
  /* ------------------------------------------------------------------------ */

  app.post<IdParam>('/proposals/:id/outcome', { schema: OUTCOME_SCHEMA }, (request, reply) =>
    withValidation(reply, () => outcome(db, request, reply)),
  );

  app.get('/proposals', { schema: LIST_PROPOSALS_SCHEMA }, (request, reply) =>
    withValidation(reply, () => list(db, request, reply)),
  );
  app.get<IdParam>('/proposals/:id', { schema: READ_PROPOSAL_SCHEMA }, (request, reply) =>
    withValidation(reply, () => read(db, request, reply)),
  );
}

/**
 * Which lens is proposing, as the evidence declares it (t246, FR2).
 *
 * `evidence.lens` and not a top-level wire field, because that is where the cost
 * lens has carried it since t255 (`glossary-wire.md` §5.5) and where the flow
 * lens gained it with this ficha. A top-level field would have meant widening
 * `EntradaDeProposta` in the runner's client for a value the evidence already
 * holds.
 *
 * Anything that declares no lens — the tela's manual-edit proposals, whose
 * `MANUAL_EVIDENCE` carries none — reads `null`, and `null` is a bucket like any
 * other rather than an opt-out: "do not clone an identical repeat" applies to it
 * too, for free.
 *
 * @param evidence Whatever came in under `evidence`, unvalidated.
 * @returns The lens name, or `null` when there is no string there.
 */
function lensOf(evidence: unknown): string | null {
  if (!isObject(evidence)) return null;
  return typeof evidence.lens === 'string' ? evidence.lens : null;
}

/** `POST /proposals` — opens a hypothesis over a version that exists. */
async function create(db: Database, request: FastifyRequest, reply: FastifyReply): Promise<unknown> {
  // The scope first, and everything else inside it (t412, FR5). Before this the
  // three lookups below were unscoped, so `POST /v1/proposals?project_id=2`
  // could only ever answer `unknown_graph` — it was reading project 1's
  // lineages — and the row it wrote landed in project 1 regardless.
  const scope = requireProject(db, request, reply);
  if (scope.project === undefined) return scope.refusal;
  const project = scope.project;

  const body = isObject(request.body) ? request.body : {};

  const graphId = body.graph_id;
  if (typeof graphId !== 'string' || getGraph(db, graphId, project.id) === undefined) {
    return refusal(reply, 400, 'unknown_graph', undefined, { graph_id: graphId ?? null });
  }

  const targetVersion = body.target_version;
  const version =
    typeof targetVersion === 'string' ? getVersion(db, targetVersion, project.id) : undefined;
  if (version === undefined || version.graph_id !== graphId) {
    return refusal(
      reply,
      400,
      'unknown_target_version',
      'target_version has to exist and belong to graph_id',
      { target_version: targetVersion ?? null },
    );
  }

  if (body.evidence === undefined || body.expected_metric === undefined) {
    return refusal(
      reply,
      400,
      'missing_required_field',
      'a proposal is a hypothesis: evidence and expected_metric are required (D15, learning note)',
    );
  }

  const rawOperations = body.operations;
  if (!Array.isArray(rawOperations) || rawOperations.length === 0) {
    return refusal(reply, 400, 'invalid_operations', 'operations has to be a non-empty list');
  }

  // The report's own vocabulary is English since D20's third child (t228). What
  // stays is `indice`: it is this route's index into the list it received, not a
  // §3 term, and the glossary has no row for it.
  const problems = rawOperations
    .map((operation, indice) => ({ indice, ...validateOperation(operation) }))
    .filter((report) => !report.valid)
    .map((report) => ({ indice: report.indice, errors: report.errors }));
  if (problems.length > 0) {
    return refusal(reply, 400, 'invalid_operations', undefined, { operations: problems });
  }

  // The deduplication gate (t246, D21). It runs LAST, after every refusal above:
  // a body that is not a valid proposal is a `400` and never a repeat of
  // anything, and keying a request the route was going to refuse would let a
  // malformed call decide which proposal a later good one lands on.
  //
  // The key is computed HERE and only here. It is not read off the body, not
  // accepted from the client and not returned on the wire — the server stays the
  // authority over its own identity for a signal, exactly as it does over
  // `graph_version.id`.
  const dedupeKey = proposalDedupeKey(
    lensOf(body.evidence),
    targetVersion as string,
    rawOperations,
  );

  // Keyed INSIDE the project (FR2). The unique index this mirrors has been
  // `(project_id, dedupe_key)` since migration 0026, and a lookup wider than
  // the index it backs is how the same signal replayed in one project quietly
  // absorbed another project's still-pending proposal.
  const pending = findPendingProposalByDedupeKey(db, dedupeKey, project.id);
  if (pending !== undefined) {
    // 200, not 201: nothing was created. The evidence of the proposal that
    // already exists grows by one occurrence and everything else about it —
    // `expected_metric` above all — stays the hypothesis it was.
    reply.code(200);
    return { proposal: appendProposalEvidence(db, pending.id, body.evidence) };
  }

  const proposal = createProposal(db, {
    project_id: project.id,
    graph_id: graphId,
    target_version: targetVersion as string,
    operations: rawOperations as Operation[],
    evidence: body.evidence,
    expected_metric: body.expected_metric,
    dedupeKey,
  });

  reply.code(201);
  return { proposal };
}

/**
 * `POST /proposals/:id/approve` — the human gate says yes.
 *
 * Approving writes the decision and stops there. Applying is a second,
 * deliberate act — the safety ladder of principle 5 is that separation, and
 * collapsing the two here would be undoing it in the name of one click less.
 */
async function approve(
  db: Database,
  request: FastifyRequest<IdParam>,
  reply: FastifyReply,
): Promise<unknown> {
  const found = resolve(db, request, reply);
  if (found.proposal === undefined) return found.refusal;
  const proposal = found.proposal;

  const body = isObject(request.body) ? request.body : {};
  const agent = agentActorRefusal(reply, body);
  if (agent !== undefined) return agent;

  if (proposal.status !== 'pending') {
    return notPending(reply, proposal, 'approved');
  }

  return { proposal: approveProposal(db, proposal.id, body.actor) };
}

/** `POST /proposals/:id/reject` — the human gate says no, and says why. */
async function reject(
  db: Database,
  request: FastifyRequest<IdParam>,
  reply: FastifyReply,
): Promise<unknown> {
  const found = resolve(db, request, reply);
  if (found.proposal === undefined) return found.refusal;
  const proposal = found.proposal;

  const body = isObject(request.body) ? request.body : {};
  const agent = agentActorRefusal(reply, body);
  if (agent !== undefined) return agent;

  // Reason before status, like `revert`: a rejected proposal is negative
  // knowledge for the topographer, and "no" with no reason is the half of the
  // fact nobody can learn from.
  const reason = body.reason;
  if (typeof reason !== 'string' || reason.trim() === '') {
    return refusal(
      reply,
      400,
      'reason_required',
      'rejecting requires a reason: a rejected proposal is negative knowledge for the surveyor, and without the why it is not',
    );
  }

  if (proposal.status !== 'pending') {
    return notPending(reply, proposal, 'rejected');
  }

  return { proposal: rejectProposalByHuman(db, proposal.id, reason.trim(), body.actor) };
}

/** The pin of one node, as the graph document carries it (`{id, version, hash}`). */
interface NodePin {
  id?: unknown;
  version?: unknown;
  hash?: unknown;
}

/** A node's pin, or `undefined` when the node declares none. */
function pinOf(node: unknown): NodePin | undefined {
  if (!isObject(node)) return undefined;
  return isObject(node.skill_ref) ? (node.skill_ref as NodePin) : undefined;
}

/** Every node of a document, keyed by id — the two sides of the pin comparison. */
function nodesById(document: GraphDocument): Map<string, unknown> {
  const nodes = Array.isArray(document.nodes) ? document.nodes : [];
  const byId = new Map<string, unknown>();
  for (const node of nodes) {
    if (isObject(node) && typeof node.id === 'string') byId.set(node.id, node);
  }
  return byId;
}

/**
 * The first pin this proposal MOVES that the registry cannot resolve (t215, FR6).
 *
 * D22 puts it as one sentence: moving a node's pin to another version of the same
 * skill is a change to the map like any other (D15), and it is refused when the
 * hash does not exist in the registry. Until this ficha nothing enforced the
 * second half: `domain/graph.ts` only checks that
 * `skill_ref.{id,version,hash}` are non-empty strings, so a proposal could point
 * a node at content nobody ever registered and apply cleanly — the failure
 * surfaced much later, at dispatch, as a `SkillPinMismatchError` on a graph
 * somebody had already promoted.
 *
 * **What is judged is the pin that MOVED, and that scope is the decision here.**
 * A node whose `skill_ref` is byte-for-byte what the base version already carried
 * is not re-read: this gate exists to stop a change, not to re-litigate the past.
 * Re-judging every node would make the check retroactive, and retroactive is
 * exactly wrong — a graph registered before the registry carried its skills would
 * become unproposable forever, its whole lineage frozen by a rule that did not
 * exist when it was written. (The repository's own fixtures are that case:
 * `schema/examples/` pins ids like `cartografo/redigir-nota`, which `ID_PATTERN`
 * can never accept.) A node ADDED by the proposal is left out for the same
 * reason it is left out of `validateOperation`'s shape rules — `add_node` carries
 * a whole node, and demanding a registered pin there is a rule about what a graph
 * may contain, not about moving a pin, with its own ticket and its own migration
 * of the fixtures. What did not change here is that the runner still refuses an
 * unresolvable pin before it opens a session (D4).
 *
 * @param db Open handle — the reason this lives in the route and not in `domain/`.
 * @param projectId The proposal's own project: the registry the pin is judged in.
 * @param before The snapshot the proposal was written against.
 * @param after The candidate document, already through `validateGraph`.
 * @returns The refusal report, or `null` when every moved pin resolves.
 */
function unregisteredPin(
  db: Database,
  projectId: number,
  before: GraphDocument,
  after: GraphDocument,
): { error: string; code: string; message: string; target: unknown } | null {
  const previous = nodesById(before);

  for (const [nodeId, node] of nodesById(after)) {
    if (!previous.has(nodeId)) continue;

    const pin = pinOf(node);
    const was = pinOf(previous.get(nodeId));
    if (pin === undefined) continue;
    if (JSON.stringify(pin) === JSON.stringify(was)) continue;

    const { id, version, hash } = pin;
    if (typeof id !== 'string' || typeof version !== 'string' || typeof hash !== 'string') {
      // Shape is `validateGraph`'s job and it already passed, so this is a
      // snapshot from outside this API. It is still a pin nothing can resolve.
      return {
        error: 'unregistered_skill_pin',
        code: 'skill_pin_malformed',
        message: `node "${nodeId}" moves to a skill_ref that is not {id, version, hash}`,
        target: { node_id: nodeId, skill_ref: pin },
      };
    }

    const registered = getSkill(db, id, { version }, projectId);
    if (registered === null) {
      return {
        error: 'unregistered_skill_pin',
        code: 'skill_version_not_registered',
        message: `node "${nodeId}" moves to skill "${id}" version ${version}, which the registry does not carry — register the manifest before pointing a node at it (D22)`,
        target: { node_id: nodeId, skill_ref: pin },
      };
    }
    if (registered.hash !== hash) {
      return {
        error: 'unregistered_skill_pin',
        code: 'skill_pin_not_registered',
        message: `node "${nodeId}" moves to skill "${id}" version ${version} at ${hash}, but the registry carries ${registered.hash} — a pin the registry does not have is refused before it is written (D22)`,
        target: { node_id: nodeId, skill_ref: pin },
      };
    }
  }

  return null;
}

/**
 * The project a loaded proposal lives in — the one its reads are scoped to.
 *
 * A function and not a property access at each call site, on purpose:
 * `write-scope-guard.test.ts` (t417) text-sweeps every write handler for the
 * literal `project_id` to find routes that take a scope FROM THE CALLER, and
 * these three take none — they read it off a proposal `resolve()` already
 * loaded inside the declared project. Spelling the field once, here, keeps that
 * distinction visible to the sweep instead of enrolling them as scope-declaring.
 */
function projectOf(proposal: Proposal): number {
  return proposal.project_id;
}

/** `POST /proposals/:id/apply` — the D15 flow: apply ops, gate, write, move. */
async function apply(
  db: Database,
  request: FastifyRequest<IdParam>,
  reply: FastifyReply,
): Promise<unknown> {
  const found = resolve(db, request, reply);
  if (found.proposal === undefined) return found.refusal;
  const proposal = found.proposal;

  const body = isObject(request.body) ? request.body : {};
  const agent = agentActorRefusal(reply, body);
  if (agent !== undefined) return agent;

  // `aprovada`, not `pendente` (t165): a change to the graph passes a human
  // gate, and a proposal that skipped it has to fail loudly. The code is its
  // own — `proposal_not_pending` now describes approve/reject's precondition,
  // and reusing it here would say the wrong thing about which step is missing.
  if (proposal.status !== 'approved') {
    return refusal(
      reply,
      409,
      'proposal_not_approved',
      `only an approved proposal can be applied; this one is "${proposal.status}"`,
      { status: proposal.status },
    );
  }

  const graph = getGraph(db, proposal.graph_id, projectOf(proposal));
  if (graph === undefined) {
    return refusal(reply, 404, 'unknown_graph', undefined, { graph_id: proposal.graph_id });
  }

  if (graph.current_version_id !== proposal.target_version) {
    return refusal(
      reply,
      409,
      'stale_proposal',
      'the base moved since the proposal was written; redoing the diff is up to the surveyor',
      { target_version: proposal.target_version, current_version: graph.current_version_id },
    );
  }

  const target = getVersion(db, proposal.target_version, projectOf(proposal));
  if (target === undefined) {
    return refusal(reply, 404, 'unknown_graph_version', undefined, { id: proposal.target_version });
  }

  let document;
  try {
    document = applyOperations(target.snapshot, proposal.operations);
  } catch (error) {
    if (!(error instanceof ApplicationError)) throw error;
    // `code`/`target` come off `ApplicationError`, which already spells them in
    // English; what is stored in `result` is this same object, because the
    // column holds an opaque JSON blob and D20 gives its NAME — not its
    // content — to the database child.
    const report = {
      error: 'inapplicable_operation',
      code: error.code,
      message: error.message,
      target: error.target,
    };
    reply.code(422);
    return { ...report, proposal: rejectProposal(db, proposal.id, report) };
  }

  // The gate: soundness runs BEFORE any write, over the document that would
  // come out. If it fails, nothing enters the database beyond the status and
  // the report.
  const report = validateGraph(document);
  if (!report.valid) {
    reply.code(422);
    return {
      error: 'invalid_graph',
      ...report,
      proposal: rejectProposal(db, proposal.id, report),
    };
  }

  // The second gate, and the reason it is HERE: `validateGraph` is pure and
  // takes no `db`, so a pin is the one thing about a node it cannot check. This
  // is the only place in the apply path holding both the resulting document and
  // a database handle (t215, FR6).
  const unregistered = unregisteredPin(db, projectOf(proposal), target.snapshot, document);
  if (unregistered !== null) {
    reply.code(422);
    return {
      ...unregistered,
      proposal: rejectProposal(db, proposal.id, unregistered),
    };
  }

  // The hash IS the version's identity, so a result that is already a version
  // of this project is never written twice (t1594, FR13). Three cases:
  //
  // - it is the current version: the operations have no effect;
  // - it belongs to ANOTHER lineage: one row cannot belong to two, so refused;
  // - it is an earlier version of THIS lineage: the version is already
  //   written, so applying moves the pointer back to it and nothing else.
  const versionId = hashSnapshot(document);
  const existing = getVersion(db, versionId, projectOf(proposal));
  if (existing !== undefined) {
    if (versionId === proposal.target_version || existing.graph_id !== proposal.graph_id) {
      const noEffect =
        versionId === proposal.target_version
          ? {
              error: 'version_without_effect',
              message: 'the operations leave the current version unchanged',
              existing_version: versionId,
            }
          : {
              error: 'version_without_effect',
              message: `the operations produce a snapshot that already exists in another lineage ("${existing.graph_id}")`,
              existing_version: versionId,
              existing_graph_id: existing.graph_id,
            };
      reply.code(422);
      return { ...noEffect, proposal: rejectProposal(db, proposal.id, noEffect) };
    }

    const reactivated = reactivateVersion(db, { proposal, versionId, actor: body.actor });
    return {
      proposal: reactivated.proposal,
      graph: getGraph(db, proposal.graph_id, projectOf(proposal)),
      graph_version: reactivated.version,
    };
  }

  // The third gate's answer, recomputed over the document the operations
  // produced (t283). Unlike a fork, an applied proposal is a DIFFERENT document
  // from its target — that is the point of a proposal — so its target's stored
  // answer says nothing about it: a removed producer, a new node with an
  // unregistered pin and a swapped skill each move the verdict.
  //
  // It does not add a refusal. `unregisteredPin` above already refuses a pin the
  // diff MOVED, and a resolved-but-invalid result is written honestly as
  // `failed` instead of being turned away here: the enforcement point of this
  // ficha is `createJob`, and a second refusal path on this route is behaviour
  // nobody asked for.
  const contracts = validateContracts(document, (ref) => {
    const skill = getSkill(db, ref.id, { version: ref.version }, projectOf(proposal));
    return skill === null ? undefined : { input: skill.input, output: skill.output };
  });

  const written = applyProposal(db, {
    proposal,
    versionId,
    document,
    contracts: { state: classifyContracts(contracts), problems: contracts.problems },
    actor: body.actor,
  });
  const graphAfter = getGraph(db, proposal.graph_id, projectOf(proposal));
  return {
    proposal: written.proposal,
    graph: graphAfter,
    graph_version: written.version,
  };
}

/** `POST /proposals/:id/revert` — moves the pointer back, and records why. */
async function revert(
  db: Database,
  request: FastifyRequest<IdParam>,
  reply: FastifyReply,
): Promise<unknown> {
  const found = resolve(db, request, reply);
  if (found.proposal === undefined) return found.refusal;
  const proposal = found.proposal;

  const body = isObject(request.body) ? request.body : {};
  const agent = agentActorRefusal(reply, body);
  if (agent !== undefined) return agent;

  // Reason before status: it is the field the `graph_version.reverted` event
  // demands — and since t196 really carries into the log —, and it is the
  // evidence the topographer will cross with the telemetry of the abandoned
  // version. Reverting without saying why loses the useful half of the fact.
  const reason = body.reason;
  if (typeof reason !== 'string' || reason.trim() === '') {
    return refusal(
      reply,
      400,
      'reason_required',
      'reverting requires a reason: it is the evidence crossed with the telemetry of the abandoned version',
    );
  }

  if (proposal.status !== 'applied') {
    return refusal(
      reply,
      409,
      'proposal_not_applied',
      `only an applied proposal can be reverted; this one is "${proposal.status}"`,
      { status: proposal.status },
    );
  }

  const graph = getGraph(db, proposal.graph_id, projectOf(proposal));
  if (graph === undefined) {
    return refusal(reply, 404, 'unknown_graph', undefined, { graph_id: proposal.graph_id });
  }

  // Reverting is the exact counterpart of this proposal. If another version
  // came on top, the pointer would skip intermediate versions — free history
  // navigation is another thing, and it is out of this ticket.
  if (graph.current_version_id !== proposal.applied_version_id) {
    return refusal(
      reply,
      409,
      'stale_proposal',
      'the version this proposal applied is no longer the current one',
      {
        applied_version_id: proposal.applied_version_id,
        current_version: graph.current_version_id,
      },
    );
  }

  // A version can be put in force more than once since t1594 (a proposal may
  // return the lineage to an earlier version). Only the proposal that put the
  // current version in force MOST RECENTLY is its counterpart; reverting an
  // older one would skip the proposals applied after it.
  const inForce = graph.current_version_id;
  const latest =
    inForce === null
      ? undefined
      : latestProposalInForce(db, { projectId: projectOf(proposal), graphId: proposal.graph_id, versionId: inForce });
  if (latest !== undefined && latest !== proposal.id) {
    return refusal(
      reply,
      409,
      'stale_proposal',
      `proposal #${latest} put this version in force after this one did; revert that one first`,
      {
        applied_version_id: proposal.applied_version_id,
        current_version: graph.current_version_id,
        superseded_by_proposal_id: latest,
      },
    );
  }

  const reverted = revertProposal(db, { proposal, reason, actor: body.actor });
  const graphAfter = getGraph(db, proposal.graph_id, projectOf(proposal));
  return {
    proposal: reverted,
    graph: graphAfter,
  };
}

/** `POST /proposals/:id/outcome` — the next execution closes the experiment. */
async function outcome(
  db: Database,
  request: FastifyRequest<IdParam>,
  reply: FastifyReply,
): Promise<unknown> {
  const found = resolve(db, request, reply);
  if (found.proposal === undefined) return found.refusal;
  const proposal = found.proposal;

  // `execucao_id` and `depois` are the frozen hypothesis vocabulary (FR5): this
  // body is the other half of the `{veredito, antes, depois, execucao_id,
  // avaliado_em}` shape `domain/hypothesis.ts` owns, and t226 renames neither
  // side of it. The refusals below still speak the one envelope, and the ones
  // that echo a field of THIS body echo the name it was sent under.
  const body = isObject(request.body) ? request.body : {};
  const executionId = body.execucao_id;
  const after = body.depois;
  if (!Number.isInteger(executionId) || !Number.isFinite(after)) {
    return refusal(
      reply,
      400,
      'missing_required_field',
      'closing the experiment requires execucao_id (an integer) and depois (a number): whoever computes the metric is whoever calls',
    );
  }

  if (proposal.status !== 'applied') {
    return refusal(
      reply,
      409,
      'proposal_not_applied',
      `only an applied proposal has an experiment to close; this one is "${proposal.status}"`,
      { status: proposal.status },
    );
  }

  // Only the first call counts. Re-evaluating would be rewriting a hypothesis'
  // past, and the column holds ONE result, the one of the first next round.
  if (proposal.result !== null) {
    return refusal(
      reply,
      409,
      'proposal_already_reviewed',
      'the outcome of this hypothesis was already recorded by the first next execution',
      { result: proposal.result },
    );
  }

  const metric = proposal.expected_metric;
  if (!isExpectedMetric(metric)) {
    // Creation never validated this shape (out of scope here): an applied
    // proposal may perfectly well carry a metric nobody can read. Computing a
    // verdict over incomplete data is worse than not computing one.
    return refusal(
      reply,
      422,
      'invalid_expected_metric',
      'expected_metric has to have the shape {nome, direcao: "sobe"|"cai", de, para} for there to be a verdict',
      { details: validateExpectedMetric(metric).map((problem) => problem.message) },
    );
  }

  // "The next execution" has to be demonstrable from telemetry (t102's FR17),
  // not claimed in the body: with no job recorded under the version this
  // proposal applied, there is no next round to speak of.
  const appliedVersion = proposal.applied_version_id;
  const evidence =
    appliedVersion === null
      ? undefined
      : metricsByVersion(db, executionId as number, projectOf(proposal)).find(
          (row) => row.graph_version_id === appliedVersion,
        );
  if (evidence === undefined || evidence.jobs < 1) {
    return refusal(
      reply,
      422,
      'execution_without_evidence',
      'no work item of this execution ran under the version the proposal applied',
      // `execucao_id` echoes the field this body was sent under (FR5), so it is
      // the one context key here that is not English.
      { execucao_id: executionId, applied_version_id: appliedVersion },
    );
  }

  const written = recordVerdict(db, {
    proposal,
    executionId: executionId as number,
    after: after as number,
    verdict: verdictFor(metric, after as number),
    before: metric.de,
  });

  // The status stays `applied` on purpose: "piorou" is data, not an action.
  // Reverting is a human decision, through the revert route (README, principle 5).
  return { proposal: written };
}

/** `GET /proposals` — the listing, within one project and with its two filters. */
async function list(db: Database, request: FastifyRequest, reply: FastifyReply): Promise<unknown> {
  const scope = requireProject(db, request, reply);
  if (scope.project === undefined) return scope.refusal;

  const filter = request.query as { status?: string; veredito?: string };
  // `?status=` speaks the wire's five values and is translated back to the
  // column's; `?veredito=` is the frozen hypothesis vocabulary and is not (FR5).
  // A status nobody publishes matches nothing rather than everything: passing it
  // through unmapped would silently widen the query.
  const status = optionalFilter(filter.status);
  const proposals = listProposals(db, {
    project_id: scope.project.id,
    status: status === undefined ? undefined : (proposalStatusColumn(status) ?? status),
    veredito: optionalFilter(filter.veredito),
  });
  return { proposals };
}

/**
 * `GET /proposals/:id` — the detail read.
 *
 * The one the tela has assumed since t111
 * (`docs/spec/screen-proposal-inbox.md` §2) and that closing the gate finally
 * needed: whoever is about to approve reads ONE proposal, and the script that
 * closes the experiment reads the `expected_metric` of ONE proposal (t165,
 * FR5/FR9). Same row the listing returns, `rejection_reason` included.
 */
async function read(
  db: Database,
  request: FastifyRequest<IdParam>,
  reply: FastifyReply,
): Promise<unknown> {
  const found = resolve(db, request, reply);
  if (found.proposal === undefined) return found.refusal;
  const proposal = found.proposal;
  return { proposal };
}

/**
 * The refusal of a decision attributed to an agent (t583), or `undefined`.
 *
 * Approve, apply, reject and revert are the human gate of principle 5, and the
 * learning loop depends on the judge being outside the model — the same reason
 * the MCP server offers no tool for any of the four. Only `type === 'agent'` is
 * refused here; every other shape of `actor` passes through to
 * `validateEvent`, which is the one place a malformed actor is judged.
 *
 * It runs right after the proposal resolves and before any other check, so an
 * agent learns nothing about the proposal's state and nothing is written.
 *
 * @param reply Fastify reply, marked 400 when this refuses.
 * @param body The request body, already narrowed to an object.
 * @returns The refusal body, or `undefined` when the actor is acceptable.
 */
function agentActorRefusal(
  reply: FastifyReply,
  body: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const actor = body.actor;
  if (!isObject(actor) || actor.type !== 'agent') return undefined;
  return refusal(
    reply,
    400,
    'agent_actor_not_allowed',
    "a proposal decision cannot be attributed to an agent (principle 5): approve, apply, reject and revert are always a person's or the control plane's own decision",
    { actor },
  );
}

/**
 * The 409 that approve and reject share: this proposal already left `pending`.
 *
 * @param reply Fastify reply, marked 409.
 * @param proposal The proposal, still in its row form.
 * @param verb What could not be done to it, in the past participle.
 * @returns The refusal body.
 */
function notPending(
  reply: FastifyReply,
  proposal: Proposal,
  verb: string,
): Record<string, unknown> {
  return refusal(
    reply,
    409,
    'proposal_not_pending',
    `only a pending proposal can be ${verb}; this one is "${proposal.status}"`,
    { status: proposal.status },
  );
}

/** An absent or empty querystring filter means "no filter", not "empty". */
function optionalFilter(value: string | undefined): string | undefined {
  return value === undefined || value === '' ? undefined : value;
}

/**
 * Resolves a route's `:id` into a proposal OF THIS PROJECT.
 *
 * Two ways of not being there, one answer. A non-numeric id is a 404 and not a
 * 500 (the coercion hazard `ID_PARAM_SCHEMA` above guards), and since t412 a
 * perfectly numeric id naming a proposal of ANOTHER project is a 404 too: from
 * inside this project that row is not a row that exists.
 *
 * @param db Open database.
 * @param id The path segment, exactly as it arrived.
 * @param projectId The project the request resolved to.
 * @returns The proposal, or `undefined`.
 */
function load(db: Database, id: string, projectId: number): Proposal | undefined {
  const parsed = Number(id);
  if (!Number.isInteger(parsed)) return undefined;
  return getProposal(db, parsed, projectId);
}

/**
 * The two refusals every `:id` handler here opens with, resolved in one place.
 *
 * The ORDER is the contract and not a detail: the project is resolved first, so
 * a scope nothing answers to is `404 unknown_project` before any proposal is
 * read — "there is nothing here" and "there is no here" are different answers,
 * and giving the first for the second turns a typo into a wrong conclusion
 * (`routes/common.ts`, `requireProject`).
 *
 * Shaped like `ResolvedScope`, and for the same reason: a handler has to RETURN
 * the refusal body, so handing back a bare `undefined` would make all six call
 * sites rebuild it — which is how two spellings of one refusal appear.
 *
 * @param db Open database.
 * @param request The incoming request, carrying both the scope and the `:id`.
 * @param reply Fastify reply, already marked when this refuses.
 * @returns The proposal, or the body to hand back.
 */
function resolve(
  db: Database,
  request: FastifyRequest<IdParam>,
  reply: FastifyReply,
): { proposal?: Proposal; refusal?: unknown } {
  const scope = requireProject(db, request, reply);
  if (scope.project === undefined) return { refusal: scope.refusal };

  const proposal = load(db, request.params.id, scope.project.id);
  if (proposal === undefined) {
    return {
      refusal: refusal(reply, 404, 'unknown_proposal', undefined, { id: request.params.id }),
    };
  }
  return { proposal };
}
