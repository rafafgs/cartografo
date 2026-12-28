/**
 * Job routes (t102, FR4–FR9).
 *
 * The writes are plural sub-resources (`/transitions`, `/blocks`, `/unblocks`)
 * instead of a `PATCH` with a state field: each one corresponds to a distinct
 * FACT of the log, and one route per fact is what stops somebody from
 * "correcting" a job's position in the graph without leaving a trace. `PATCH` is
 * left only for what really is content editing (FR7).
 *
 * This family is where D20's split showed most plainly, and `routes/common.ts`
 * still tells the story: what a GET RETURNS went English with t226 and what the
 * four writes ACCEPT followed with t227, because those bodies go straight into
 * `validateEvent` and `job.created`'s contract belongs to D20's second child.
 * Since t286 nothing translates on the way out either — `repositories/job.ts`
 * hands back the object `/v1` publishes, so these handlers return it as it is.
 *
 * ## The scope, on the READS only (t410, D25)
 *
 * The four GETs resolve `project_id` before they touch the table, with the same
 * `requireProject` of `routes/common.ts` that `routes/graphs.ts` and
 * `routes/skills.ts` already call: absent means project 1, a project nobody
 * declared is a `404 unknown_project`, and a job of another project answers the
 * same `404 not_found` a nonexistent id gets. `job` has carried `project_id`
 * since migration `0003` and nothing read it back until then, which is why the
 * board of every project showed on one screen.
 *
 * ## What the two job GETs publish, without doing anything (t415)
 *
 * `GET /jobs` and `GET /jobs/:id` carry two more fields since RF-30 —
 * `state`, one of six words for what the job is doing right now, and
 * `state_since`, the instant it started doing it. Neither is a column and
 * neither is assembled here: `repositories/job.ts` derives both while it builds
 * the projection, off the log, the lease table and the job's graph version, and
 * these handlers return the object as they always have. The cost of the board
 * did not change shape either — the resolution is batched for the whole list,
 * and `test/jobs.test.ts`'s AT17 counts the statements to prove it.
 *
 * The four WRITES below are deliberately left alone. Scoping a mutation is a
 * different risk — a wrong scope there refuses or misdirects a live transition
 * instead of merely widening a read — and it is the write-side slice of the
 * same split. `POST /jobs` is the one write this ticket touched, and not to
 * scope it: it already took `project_id` off its own body, and what changed is
 * that the graph version it names is now resolved in THAT project.
 */

import type { FastifyInstance } from 'fastify';

import type { Database } from '../db/connection.ts';
import { buildConversation, type Conversation } from '../domain/conversation.ts';
import {
  buildNodeInput,
  type ProjectedSnapshot,
  type ReplacedKeys,
} from '../domain/context.ts';
import { listArtifactsForJob } from '../repositories/artifacts.ts';
import { integerFromQuery } from '../repositories/common.ts';
import {
  ALREADY_COMPLETED,
  EXTERNAL_CALL_OUTCOMES,
  completeExternalCall,
  createExternalCallIntent,
  listExternalCalls,
  type ExternalCallOutcome,
} from '../repositories/external-calls.ts';
import { getVersion } from '../repositories/graphs.ts';
import { listInputRequests } from '../repositories/input-request.ts';
import {
  CrossProjectVersionReferenceError,
  GraphVersionNotReadyError,
  JobCompletedError,
  ParentCancelledError,
  TransitionRefusedError,
  UnknownDependencyError,
  UnknownParentJobError,
  UnknownProjectError,
  blockJob,
  cancelJob,
  getJob,
  createJob,
  jobContextSeed,
  jobTraversal,
  unblockJob,
  amendJob,
  jobTimeline,
  listJobs,
  transitionJob,
  type Job,
} from '../repositories/job.ts';
import { effectiveOutput, listSessions } from '../repositories/session.ts';
import { getSkill } from '../repositories/skill.ts';
import { isObject } from '../util/is-object.ts';
import {
  withValidation,
  refusal,
  requireProject,
  routeId,
  notFound,
  ERROR_RESPONSE_SCHEMA,
  OPEN_OBJECT_SCHEMA,
} from './common.ts';

/**
 * Contract of `POST /jobs` in the public document (t171, FR4; t283).
 *
 * The body schema is deliberately open so ajv refuses nothing `createJob`
 * accepts today, and `withValidation` stays the only judge of a BODY — it is
 * what turns a `ValidationError` into the `400`. The `409` is not a body
 * verdict at all: it is the state of the graph version the body names, which is
 * why it is caught around `withValidation` rather than inside it.
 */
const CREATE_JOB_SCHEMA = {
  body: OPEN_OBJECT_SCHEMA,
  response: {
    201: OPEN_OBJECT_SCHEMA,
    400: ERROR_RESPONSE_SCHEMA,
    // t636: the parent a child names does not exist in its project; t638: nor
    // does a job `depends_on` names.
    404: ERROR_RESPONSE_SCHEMA,
    // t283: the body was fine and the version it names exists — what refuses is
    // that version's contract state, which is a conflict and not a bad request.
    409: ERROR_RESPONSE_SCHEMA,
  },
} as const;

/** The snapshot of a job's version; `null` when it has none or it does not resolve. */
function snapshotOf(
  db: Database,
  versionId: string | null,
  projectId: number,
): ProjectedSnapshot | null {
  return versionId === null ? null : (getVersion(db, versionId, projectId)?.snapshot ?? null);
}

/**
 * What each opted-in node of a version replaces, for both projections (t2827).
 *
 * Only a node with `contract.replaces_earlier_report` costs a lookup. The pin is
 * resolved by `(id, version)` in the project of the job: the registry is per
 * project, and the default one would answer nothing for a job of another. A pin
 * that resolves nothing leaves its node out, so its reports merge plainly.
 *
 * @param db Open database.
 * @param snapshot The job's version; `null` for a job with no graph behind it.
 * @param projectId Project the request resolved to.
 * @returns The declared keys, by node id.
 */
function replacedKeysOf(
  db: Database,
  snapshot: ProjectedSnapshot | null,
  projectId: number,
): ReplacedKeys {
  const keys = new Map<string, string[]>();
  for (const node of snapshot?.nodes ?? []) {
    if (!isObject(node.contract) || node.contract.replaces_earlier_report !== true) continue;
    const pin = node.skill_ref;
    if (!isObject(pin) || typeof pin.id !== 'string' || typeof pin.version !== 'string') continue;
    const properties = getSkill(db, pin.id, { version: pin.version }, projectId)?.output.properties;
    if (isObject(properties)) keys.set(node.id, Object.keys(properties));
  }
  return keys;
}

/**
 * The five reads behind `GET /jobs/:id/context` (t253, FR6; t270).
 *
 * The MERGE is `domain/context.ts`, pure and unit-tested without a server; what
 * lives here is only which rows feed it, which is a routing decision:
 *
 * - the job itself, for `input.job` and for the class's own field values;
 * - the version's snapshot, for the class's `project` object and for each
 *   node's `contract.produces` — plus, for a node whose report replaces its
 *   earlier one, the keys its pinned skill declares (t2827). A version that no
 *   longer resolves is read as no graph at all — the same posture `hasArrived`
 *   and `requireFieldsOfNode` already take in `repositories/job.ts`;
 * - the job's COMPLETED sessions of this round. Only `completed`, because an
 *   incomplete session's report is not a fact about the graph, and only this
 *   round, because a previous execution's traversal is a different journey;
 * - the answered escalations of the job — the same set `buildSessionSpec`
 *   already fetches to render the prompt, now exposed structurally too;
 * - the job's own walk through the graph, off `job.transitioned` (t270). Fifth
 *   since this ficha, and a read of its own rather than a widening of the seed:
 *   it is a scan of the log, and the seed is a single row of a projection.
 *
 * A `null` walk means the job vanished between the seed and this read, which
 * cannot happen inside one request — the seed already confirmed it exists. It
 * degrades to "standing where it was born" rather than asserting, because a
 * total function is cheaper to reason about than one more invariant nobody can
 * see fail.
 *
 * ## Which of the five take the scope (t410, FR9)
 *
 * Three of them: the seed, the version and the traversal. `listSessions` and
 * `listInputRequests` do not, and it is not an omission — both are called with
 * a `job_id` the SEED has already confirmed belongs to the resolved project,
 * and neither table carries a `project_id` of its own (they inherit the
 * partition through that foreign key, `docs/spec/entities-versioning.md` §1).
 * A scope parameter there would be a second copy of a judgement already made.
 *
 * @param db Open database.
 * @param id Job id.
 * @param projectId Project the request resolved to.
 * @returns The assembled `input`, or `null` when the job does not exist in that
 *   project.
 */
function nodeInputOf(
  db: Database,
  id: number,
  projectId: number,
): Record<string, unknown> | null {
  const seed = jobContextSeed(db, id, projectId);
  if (seed === null) return null;

  const snapshot = snapshotOf(db, seed.graph_version_id, projectId);

  const sessions = listSessions(db, {
    job_id: id,
    ...(seed.execution_id === null ? {} : { execution_id: seed.execution_id }),
  });

  return buildNodeInput({
    job: seed.job,
    snapshot,
    replacedKeys: replacedKeysOf(db, snapshot, projectId),
    outputs: sessions
      .filter((session) => session.status === 'completed')
      .map((session) => ({
        node_id: session.node_id,
        // A pending artifact never reaches the next node as a path (t1339).
        output: effectiveOutput(db, session),
        finished_at: session.finished_at,
        session_id: session.id,
      })),
    // `pergunta` and `resposta` are the skill manifest's frozen vocabulary
    // (`domain/context.ts`) — a different spelling that merely LOOKS like the
    // two fields t286 renamed on the right. `kind` and `context` are the row's
    // own, handed over as stored (t1866): the asker's `context` is never parsed
    // or cut here, so a graph can pair an answer with its question by data.
    answered: listInputRequests(db, { status: 'answered', job_id: id }).map((request) => ({
      id: String(request.id),
      pergunta: request.question,
      resposta: request.answer ?? '',
      kind: request.kind,
      context: request.context,
    })),
    traversal: jobTraversal(db, id, projectId) ?? {
      nodes_visited: [],
      entered_at: seed.created_at,
    },
  });
}

/* -------------------------------------------------------------------------- */
/* t370 — the record of a call to an external MCP server (FR6).                */
/* -------------------------------------------------------------------------- */

/** The fields an intent body has to carry, each a `400` when it does not. */
const INTENT_FIELDS = [
  'node_id',
  'name',
  'server',
  'tool',
  'arguments_sha256',
  'started_at',
] as const;

/** What a body refusal carries: which field, and one sentence about it. */
interface FieldRefusal {
  field: string;
  message: string;
}

/** A non-empty string, or the refusal that names the field. */
function requiredText(
  body: Record<string, unknown>,
  field: string,
): { value: string } | { refusal: FieldRefusal } {
  const value = body[field];
  if (typeof value !== 'string' || value.trim() === '') {
    return { refusal: { field, message: `${field} has to be a non-empty string` } };
  }
  return { value };
}

/**
 * Reads an intent body — the shape with no `call_id`.
 *
 * `direction` defaults to `'input'` and is the one field that may be absent:
 * this ticket's only writer fetches, t371's will send, and a default that
 * matched the only behaviour there is beats a required field every caller sets
 * to the same value. `arguments_summary` may be absent too and reads `''`: a
 * call with no arguments summarises to nothing, which is not a malformed body.
 */
function readIntent(
  body: Record<string, unknown>,
): { intent: Parameters<typeof createExternalCallIntent>[2] } | { refusal: FieldRefusal } {
  const read: Record<string, string> = {};
  for (const field of INTENT_FIELDS) {
    const value = requiredText(body, field);
    if ('refusal' in value) return value;
    read[field] = value.value;
  }

  const direction = body.direction ?? 'input';
  if (direction !== 'input' && direction !== 'output') {
    return { refusal: { field: 'direction', message: 'direction is `input` or `output`' } };
  }

  const summary = body.arguments_summary ?? '';
  if (typeof summary !== 'string') {
    return { refusal: { field: 'arguments_summary', message: 'arguments_summary is text' } };
  }

  return {
    intent: {
      node_id: read.node_id,
      direction,
      name: read.name,
      server: read.server,
      tool: read.tool,
      arguments_sha256: read.arguments_sha256,
      // Truncated HERE and never on the caller's word that it already did
      // (RF-37): a summary is a summary because this side made it one.
      arguments_summary: summary,
      started_at: read.started_at,
    },
  };
}

/** Reads a completion body — the shape carrying `call_id`. */
function readCompletion(
  body: Record<string, unknown>,
):
  | { callId: number; completion: Parameters<typeof completeExternalCall>[3] }
  | { refusal: FieldRefusal } {
  const callId = body.call_id;
  if (!Number.isInteger(callId)) {
    return { refusal: { field: 'call_id', message: 'call_id has to be an integer' } };
  }

  const finishedAt = requiredText(body, 'finished_at');
  if ('refusal' in finishedAt) return finishedAt;

  const outcome = body.outcome;
  if (typeof outcome !== 'string' || !EXTERNAL_CALL_OUTCOMES.includes(outcome as ExternalCallOutcome)) {
    // The list moved out of the schema and into the repository with t371
    // (`0034_external_call_outcomes.sql`), so this refusal is now the ONLY thing
    // standing between the caller and the column. It names the whole vocabulary
    // rather than the two it used to, because a refusal that lists the wrong
    // half of the options is worse than one that lists none.
    return {
      refusal: {
        field: 'outcome',
        message: `outcome is one of: ${EXTERNAL_CALL_OUTCOMES.join(', ')}`,
      },
    };
  }

  const summary = body.result_summary ?? null;
  if (summary !== null && typeof summary !== 'string') {
    return { refusal: { field: 'result_summary', message: 'result_summary is text or null' } };
  }

  return {
    callId: callId as number,
    completion: {
      finished_at: finishedAt.value,
      outcome: outcome as ExternalCallOutcome,
      result_summary: summary,
    },
  };
}

/**
 * The five reads behind `GET /jobs/:id/conversation` (t360, FR5; t2827).
 *
 * Same division of labour as {@link nodeInputOf}: the MERGE is
 * `domain/conversation.ts`, pure and testable without a server, and what lives
 * here is only which rows feed it.
 *
 * - the job itself, for the scope check and for the terminal flag. It is the
 *   one read that can answer "this job is not yours", so it goes first and
 *   nothing below runs without it;
 * - the timeline, for the ORDER of the questions. `input_request.answered`
 *   carries no `job_id`, so the answers cannot come from here;
 * - both slices of the input-request queue, for the answers and for the one
 *   question still open;
 * - the job's sessions, for the draft and for whether one is running;
 * - the version's snapshot, for which node replaces its earlier report and in
 *   which bucket (t2827) — the same answer {@link nodeInputOf} is given.
 *
 * ## Which of them take the scope
 *
 * Three: the job, the timeline and the version. `listInputRequests` and
 * `listSessions` do not, for the reason `nodeInputOf` already writes down — both are called with a
 * `job_id` the job read has already confirmed belongs to the resolved project,
 * and a scope parameter there would be a second copy of a judgement already
 * made.
 *
 * @param db Open database.
 * @param id Job id.
 * @param projectId Project the request resolved to.
 * @returns The conversation, or `null` when the job does not exist in that
 *   project.
 */
function conversationOf(db: Database, id: number, projectId: number): Conversation | null {
  const job = getJob(db, id, projectId);
  if (job === null) return null;

  const snapshot = snapshotOf(db, job.graph_version_id, projectId);

  return buildConversation({
    events: jobTimeline(db, id, projectId) ?? [],
    answered: listInputRequests(db, { status: 'answered', job_id: id }),
    pending: listInputRequests(db, { status: 'pending', job_id: id }),
    sessions: listSessions(db, { job_id: id }),
    done: job.completed,
    snapshot,
    replacedKeys: replacedKeysOf(db, snapshot, projectId),
  });
}

/**
 * Registers the job routes in the `/v1` scope.
 *
 * @param app Already prefixed scope.
 * @param db Open database.
 */
export function registerJobs(app: FastifyInstance, db: Database): void {
  app.post('/jobs', { schema: CREATE_JOB_SCHEMA }, async (request, reply) => {
    try {
      return await withValidation(reply, () => {
        const job = createJob(db, (request.body ?? {}) as Record<string, unknown>);
        reply.code(201);
        return job;
      });
    } catch (error) {
      // `withValidation` re-throws anything that is not a `ValidationError`, and
      // correctly so — none of these three is a verdict about the body. All of
      // them travel in the same envelope, with their context as SIBLING fields,
      // so a client that reads one of the codes reads all of them.
      //
      // The scope names no project at all (t417, FR2). A 404 and not a 409,
      // because this is an ABSENCE and not a conflict — and byte for byte the
      // body `requireProject` gives `GET /v1/jobs?project_id=99`, so the two
      // halves of the same partition answer the same words to the same mistake.
      if (error instanceof UnknownProjectError) {
        // The code is spelled out rather than read off `error.code`, which
        // holds the same value: `test/write-scope-guard.test.ts` sweeps this
        // source for the literal, and a route that hides its answer behind a
        // property is a route the guard cannot vouch for.
        return refusal(reply, 404, 'unknown_project', 'no project answers to this scope', {
          project_id: error.projectId,
        });
      }
      // The parent a child names (t636, FR3). An unknown parent and a parent of
      // another project are the same body, byte for byte: the boundary is never
      // distinguishable from an absence, so nothing of the id is echoed.
      if (error instanceof UnknownParentJobError) {
        return refusal(reply, 404, error.code, error.message);
      }
      // A dependency `depends_on` names (t638, FR1): the same posture as the
      // parent above — absent and another project's are one body.
      if (error instanceof UnknownDependencyError) {
        return refusal(reply, 404, error.code, error.message);
      }
      if (error instanceof ParentCancelledError) {
        return refusal(reply, 409, error.code, error.message, {
          parent_job_id: error.parentJobId,
        });
      }
      // The version resolves, but in another project (t410, FR7): the request
      // is reaching across a partition, which is a conflict and never a silent
      // accept. A hash that resolves in NO project is untouched by this branch
      // and stays the ungated free-text case of t283.
      if (error instanceof CrossProjectVersionReferenceError) {
        return refusal(reply, 409, error.code, error.message, {
          graph_version_id: error.graphVersionId,
          project_id: error.projectId,
        });
      }
      // The state refusal of t283: the report rides along because "why is it not
      // checked" is the actionable half — it names the pins to register.
      if (!(error instanceof GraphVersionNotReadyError)) throw error;
      return refusal(reply, 409, error.code, error.message, {
        graph_version_id: error.graphVersionId,
        contracts: error.contracts,
      });
    }
  });

  app.get('/jobs', async (request, reply) =>
    withValidation(reply, () => {
      const scope = requireProject(db, request, reply);
      if (scope.project === undefined) return scope.refusal;

      const executionId = integerFromQuery(
        'execution_id',
        (request.query as { execution_id?: string }).execution_id,
      );
      const found = listJobs(db, { execution_id: executionId }, scope.project.id);
      return { jobs: found };
    }),
  );

  app.get('/jobs/:id', async (request, reply) =>
    withValidation(reply, () => {
      const scope = requireProject(db, request, reply);
      if (scope.project === undefined) return scope.refusal;

      // A job of another project answers the SAME `404` a nonexistent id gets
      // (t410, FR2): a boundary a client can tell apart from an absence is a
      // boundary that reports which ids are taken elsewhere.
      const job = getJob(db, routeId(request.params), scope.project.id);
      return job === null ? notFound(reply, 'job') : job;
    }),
  );

  /**
   * The `input` the job's current node resolves its placeholders against (t253).
   *
   * A GET and not a field of `GET /jobs/:id`: it is assembled out of five reads
   * and it is asked for exactly once per dispatch, by the runner — the same
   * reasoning `GET /sessions/:id/transcript` writes for the one other derived
   * payload of this API. The envelope key is `input` because that is the name
   * the manifest format gives it, and it is what `{{input.<path>}}` resolves
   * against.
   *
   * There is no 409 and no empty-answer case: a job with no graph, with no
   * completed session and with nothing answered projects an object with `job`,
   * an empty `project` and an empty `perguntas_respondidas` — which is the
   * honest answer, not a refusal. Only an id that names nothing is a 404.
   */
  app.get('/jobs/:id/context', async (request, reply) =>
    withValidation(reply, () => {
      const scope = requireProject(db, request, reply);
      if (scope.project === undefined) return scope.refusal;

      const input = nodeInputOf(db, routeId(request.params), scope.project.id);
      return input === null ? notFound(reply, 'job') : { input };
    }),
  );

  /**
   * The same job's escalations, read as the conversation they are (t360, FR5).
   *
   * A GET beside `/context` and for the same reason: it is assembled out of
   * five reads and it answers one page's whole question. What it is NOT is a
   * second door onto the input-request queue — `GET /v1/input-requests` still
   * owns that, spelling and all. This one is the interview's own shape: the
   * closed turns in log order, the one question still open, the draft the last
   * session reported, and whether anything is running.
   *
   * A job that never asked anything projects empty turns, a `null` pending and
   * a `null` draft — the honest answer for a job of any class at all, which is
   * why nothing here checks that the job is an interview. Only an id that names
   * nothing, or names a job of another project, is a 404.
   */
  app.get('/jobs/:id/conversation', async (request, reply) =>
    withValidation(reply, () => {
      const scope = requireProject(db, request, reply);
      if (scope.project === undefined) return scope.refusal;

      const conversation = conversationOf(db, routeId(request.params), scope.project.id);
      return conversation === null ? notFound(reply, 'job') : conversation;
    }),
  );

  app.get('/jobs/:id/events', async (request, reply) =>
    withValidation(reply, () => {
      const scope = requireProject(db, request, reply);
      if (scope.project === undefined) return scope.refusal;

      // The envelope key is English; each event inside keeps its own shape, which
      // is the taxonomy's and therefore D20's second child.
      const events = jobTimeline(db, routeId(request.params), scope.project.id);
      return events === null ? notFound(reply, 'job') : { events };
    }),
  );

  /**
   * Every artifact of every session of this job, newest first (t368, RF-39).
   *
   * The same scoping shape as the other three GETs above it: the job's own
   * project is resolved first, and a job of another project answers the same
   * `404` an unknown id gets (`listArtifactsForJob`, t410's convention).
   */
  app.get('/jobs/:id/artifacts', async (request, reply) =>
    withValidation(reply, () => {
      const scope = requireProject(db, request, reply);
      if (scope.project === undefined) return scope.refusal;

      const artifacts = listArtifactsForJob(db, routeId(request.params), scope.project.id);
      return artifacts === null ? notFound(reply, 'job') : { artifacts };
    }),
  );

  /**
   * The writes that only change the projection of an existing job.
   *
   * The amendment (`PATCH`) is the one route in the package that answers `422`
   * to an unusable body instead of `400` (t157, FR2): it edits CONTENT of an
   * entity that already exists, and the distinction between "I could not read
   * this request" and "I read it and the content is not acceptable" is worth
   * making where the content is the whole point. The `post` sub-resources keep
   * the `400` convention of every other route.
   */
  const write = (
    routePath: string,
    method: 'post' | 'patch',
    apply: (id: number, body: Record<string, unknown>) => Job | null,
  ): void => {
    app[method](routePath, async (request, reply) =>
      withValidation(
        reply,
        () => {
          const updated = apply(
            routeId(request.params),
            (request.body ?? {}) as Record<string, unknown>,
          );
          return updated === null ? notFound(reply, 'job') : updated;
        },
        method === 'patch' ? 422 : 400,
      ),
    );
  };

  /**
   * The record of one call to an external MCP server (t370, FR6; RF-37).
   *
   * ONE route for both phases, told apart by the body: no `call_id` opens the
   * intent (`201`), and a `call_id` closes that row (`200`). Two routes would
   * have been two lines in `RUNNER_SURFACE` for one act, and the raw ticket's
   * own criterion — "the runner allowlist gains exactly the external-calls
   * route" — is a design constraint worth honouring: an allowlist grows one
   * decision at a time, and this is one decision.
   *
   * Left unscoped by `requireProject`, following this file's own documented
   * split: the four writes above are deliberately unscoped because a job id
   * already resolves to exactly one project through its own row, and scoping a
   * mutation is the write-side slice of a different ticket.
   */
  app.post('/jobs/:id/external-calls', async (request, reply) =>
    withValidation(reply, () => {
      const body = isObject(request.body) ? request.body : {};
      const jobId = routeId(request.params);

      if (!('call_id' in body)) {
        const read = readIntent(body);
        if ('refusal' in read) {
          return refusal(reply, 400, 'invalid_body', read.refusal.message, {
            field: read.refusal.field,
          });
        }

        const created = createExternalCallIntent(db, jobId, read.intent);
        if (created === null) return notFound(reply, 'job');

        reply.code(201);
        return { external_call: created };
      }

      const read = readCompletion(body);
      if ('refusal' in read) {
        return refusal(reply, 400, 'invalid_body', read.refusal.message, {
          field: read.refusal.field,
        });
      }

      const completed = completeExternalCall(db, read.callId, jobId, read.completion);
      // A call of ANOTHER job answers the same `404` an unknown id gets: a
      // boundary a client can tell apart from an absence is a boundary that
      // reports which ids are taken elsewhere (t411, t422).
      if (completed === null) return notFound(reply, 'external call');
      if (completed === ALREADY_COMPLETED) {
        return refusal(
          reply,
          409,
          'external_call_already_completed',
          'this call already has an outcome; the first answer stands',
          { call_id: read.callId },
        );
      }

      return { external_call: completed };
    }),
  );

  /**
   * What was called for one job, in order (t370, FR6).
   *
   * Scoped with `requireProject` exactly like the job family's other GETs, and
   * operator-only by omission: this dispatch never reads its own call history
   * back, and t371 is the first runner-side reader — it adds its own allowlist
   * line the day it needs one, on the one-route-at-a-time discipline t166 and
   * t401 already set.
   *
   * A row with `outcome: null` and `finished_at: null` well after `started_at`
   * is a call nobody closed: the reader concludes "unknown", and nothing in
   * this system ever wrote that word down.
   */
  app.get('/jobs/:id/external-calls', async (request, reply) =>
    withValidation(reply, () => {
      const scope = requireProject(db, request, reply);
      if (scope.project === undefined) return scope.refusal;

      const id = routeId(request.params);
      // The JOB is what carries the partition (D25), so it is what the scope is
      // applied to; the listing below inherits it through the foreign key.
      if (getJob(db, id, scope.project.id) === null) return notFound(reply, 'job');

      // Three filters, added by t371, and they are the whole of RF-35's
      // mechanism: "has this job already delivered THIS output of THIS node?" is
      // the question the runner asks before every attempt, and it is the exact
      // shape `idx_external_call_lookup` was declared for. Absent means every
      // row, which is what the operator page still asks for.
      const query = request.query as { node_id?: string; name?: string; direction?: string };

      return {
        external_calls: listExternalCalls(db, id, {
          ...(query.node_id === undefined ? {} : { node_id: query.node_id }),
          ...(query.name === undefined ? {} : { name: query.name }),
          ...(query.direction === undefined ? {} : { direction: query.direction }),
        }),
      };
    }),
  );

  /**
   * Cancels a job for good, cascading to its open children (t636, FR10).
   *
   * Outside the `write` helper above because it has one refusal that helper
   * cannot speak: `409 job_completed` for a job that has already arrived. An
   * unknown id is the same `404 not_found` the sibling writes give, and a job
   * already cancelled answers `200` with its unchanged projection — the
   * cancellation happened once, and asking again is not an error.
   *
   * Operator-only by omission from the runner allowlist (`auth.ts`): a runner
   * reports what it did, it does not decide that work stops.
   */
  app.post('/jobs/:id/cancellations', async (request, reply) => {
    try {
      return await withValidation(reply, () => {
        const body = isObject(request.body) ? request.body : {};
        const cancelled = cancelJob(db, routeId(request.params), body);
        return cancelled === null ? notFound(reply, 'job') : cancelled;
      });
    } catch (error) {
      if (!(error instanceof JobCompletedError)) throw error;
      return refusal(reply, 409, error.code, error.message, { job_id: error.jobId });
    }
  });

  /**
   * Moves a job along an edge of its graph version.
   *
   * Outside the `write` helper for the same reason as the cancellations above:
   * `409 transition_not_an_edge` and `409 job_cancelled` (t1715) are refusals
   * that helper cannot speak. There is no way to force either.
   */
  app.post('/jobs/:id/transitions', async (request, reply) => {
    try {
      return await withValidation(reply, () => {
        const body = (request.body ?? {}) as Record<string, unknown>;
        const moved = transitionJob(db, routeId(request.params), body);
        return moved === null ? notFound(reply, 'job') : moved;
      });
    } catch (error) {
      if (!(error instanceof TransitionRefusedError)) throw error;
      return refusal(reply, 409, error.code, error.message, error.context);
    }
  });

  write('/jobs/:id/blocks', 'post', (id, body) => blockJob(db, id, body));
  write('/jobs/:id/unblocks', 'post', (id, body) => unblockJob(db, id, body));
  write('/jobs/:id', 'patch', (id, body) => amendJob(db, id, body));
}
