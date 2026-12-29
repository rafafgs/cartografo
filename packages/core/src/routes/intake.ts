/**
 * Intake routes (t122): from a request to a breakdown of tickets on the graph.
 *
 * Two phases, and the boundary between them is the whole feature. `POST /intake`
 * only PROPOSES a breakdown; `POST /intake/:id/confirmations` is the human gate
 * (README, principle 5) that turns the proposal into travellers. Between the two
 * the draft can be amended or discarded, and nothing outside `intake_rascunho`
 * has heard about it.
 *
 * The confirmation is a plural sub-resource, like the job's `/transitions` and
 * `/blocks`, and for the same reason: it corresponds to a distinct FACT, not to
 * a field somebody could flip. `PATCH` is left for what really is editing the
 * draft's content.
 *
 * How the breakdown is PRODUCED out of the request in natural language is out of
 * scope: `items` arrives already decomposed, whoever wrote it. This route
 * dispatches no session and knows no engine.
 *
 * Since t226 the request and response field names are English
 * (`docs/spec/glossary-wire.md` §1), and since t227 so is the one exception
 * that survived it: `POST /intake/:id/confirmations` writes EVENTS through
 * `confirmDraft`, so its body carries `actor` and its `type`/`ref` — the event
 * envelope, D20's second child.
 *
 * The `items` a draft carries pass through byte for byte, keys included — and
 * since t255 those keys are English too (§1.1/§1.4). What used to be written
 * here, that they are `domain/intake.ts`'s format and the glossary maps none of
 * them, was t226 declaring a boundary D20 never drew: an item of the body of
 * `POST /v1/intake` is a field of the JSON of this API, which is the first thing
 * D20's text names.
 */

import type { FastifyInstance, FastifyReply } from 'fastify';

import type { Database } from '../db/connection.ts';
import { validateItems } from '../domain/intake.ts';
import { DEFAULT_PROJECT, resolveActor } from '../repositories/common.ts';
import { getClassBase, getVersion } from '../repositories/graphs.ts';
import {
  amendDraft,
  confirmDraft,
  createDraft,
  discardDraft,
  draftStatusColumn,
  getDraft,
  listDrafts,
  INTAKE_ACTOR,
  type Draft,
} from '../repositories/intake.ts';
import { GraphVersionNotReadyError } from '../repositories/job.ts';
import { getProject } from '../repositories/projects.ts';
import { isObject } from '../util/is-object.ts';
import { refusal, withValidation } from './common.ts';

interface IdParam {
  Params: { id: string };
}

function isFilledText(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

/**
 * The draft named by the route's `:id`, if there is one.
 *
 * An `:id` that is not an integer names no draft either, and comes back as the
 * same `undefined`: whoever asked for `/intake/abc` gets the 404 they deserve,
 * not a 500 from the driver.
 */
function load(db: Database, raw: string): Draft | undefined {
  const id = Number(raw);
  if (!Number.isInteger(id)) return undefined;
  return getDraft(db, id) ?? undefined;
}

/**
 * Registers the intake routes in the given scope (already carrying the /v1 prefix).
 *
 * @param app Fastify scope.
 * @param db Already open database; the routes never open their own (D1).
 */
export function registerIntake(app: FastifyInstance, db: Database): void {
  /** The 404 of a draft that does not exist, and of an unusable `:id`. */
  const unknownDraft = (reply: FastifyReply, raw: string): Record<string, unknown> =>
    refusal(reply, 404, 'unknown_draft', undefined, { id: raw });

  /** The 409 of anything that only holds while the draft is pending. */
  const notPending = (reply: FastifyReply, draft: Draft): Record<string, unknown> => {
    const { status } = draft;
    return refusal(
      reply,
      409,
      'draft_not_pending',
      `only a pending draft accepts this operation; this one is "${status}"`,
      { status },
    );
  };

  app.post('/intake', async (request, reply) => {
    const body = isObject(request.body) ? request.body : {};

    if (!isFilledText(body.class) || !isFilledText(body.request)) {
      return refusal(reply, 400, 'missing_required_field', '"class" and "request" are required texts', {
        class: body.class ?? null,
      });
    }

    const projectId = body.project_id;
    if (projectId !== undefined && projectId !== null && !Number.isInteger(projectId)) {
      return refusal(reply, 400, 'invalid_field', '"project_id" has to be an integer');
    }

    // The scope has to name a project that EXISTS (t417, FR4), and the check is
    // here — at the point of origin — rather than only at the confirmation
    // gate: `confirmDraft` hands `draft.project_id` straight to `createJob`, so
    // a draft born under a phantom project is this ticket's own defect waiting
    // one HTTP call. Same body as every other scope refusal of this API.
    const scope = (projectId as number | undefined | null) ?? DEFAULT_PROJECT;
    if (getProject(db, scope) === undefined) {
      return refusal(reply, 404, 'unknown_project', 'no project answers to this scope', {
        project_id: scope,
      });
    }

    // The class has to name a lineage that already exists IN THE DRAFT'S PROJECT
    // (D25): suggesting a class by similarity (D8) and graph variants (D13) are
    // out of scope, so without an exact match there is no entry node to be born on.
    const graph = getClassBase(db, body.class, scope);
    if (graph === undefined) {
      return refusal(reply, 404, 'unknown_graph', `class "${body.class}" has no base graph registered`, {
        class: body.class,
        project_id: scope,
      });
    }

    const report = validateItems(body.items);
    if (!report.valid) {
      return refusal(reply, 400, 'invalid_items', undefined, { problems: report.problems });
    }
    const executionId = body.execution_id;
    if (executionId !== undefined && executionId !== null && !Number.isInteger(executionId)) {
      return refusal(reply, 400, 'invalid_field', '"execution_id" has to be an integer');
    }

    const created = createDraft(db, {
      project_id: scope,
      execution_id: (executionId as number | undefined | null) ?? null,
      class: body.class,
      request: body.request,
      items: report.items,
    });

    reply.code(201);
    return { draft: created };
  });

  app.get('/intake', async (request, reply) => {
    const query = (request.query ?? {}) as Record<string, string | undefined>;

    // A listing is of exactly one project (D25), the default one when none is
    // named, and a project nobody declared is refused rather than shown empty.
    let projectId = DEFAULT_PROJECT;
    if (query.project_id !== undefined && query.project_id !== '') {
      projectId = Number(query.project_id);
      if (!Number.isInteger(projectId)) {
        return refusal(reply, 400, 'invalid_field', '"project_id" has to be an integer');
      }
    }
    if (getProject(db, projectId) === undefined) {
      return refusal(reply, 404, 'unknown_project', 'no project answers to this scope', {
        project_id: projectId,
      });
    }

    const status =
      query.status === undefined ? undefined : (draftStatusColumn(query.status) ?? query.status);
    const found = listDrafts(db, {
      status,
      class: query.class,
      project_id: projectId,
    });
    return { drafts: found };
  });

  app.get<IdParam>('/intake/:id', async (request, reply) => {
    const found = load(db, request.params.id);
    if (found === undefined) return unknownDraft(reply, request.params.id);
    return { draft: found };
  });

  app.patch<IdParam>('/intake/:id', async (request, reply) => {
    const draft = load(db, request.params.id);
    if (draft === undefined) return unknownDraft(reply, request.params.id);
    if (draft.status !== 'pending') return notPending(reply, draft);

    const body = isObject(request.body) ? request.body : {};
    const report = validateItems(body.items);
    if (!report.valid) {
      return refusal(reply, 400, 'invalid_items', undefined, { problems: report.problems });
    }

    const amended = amendDraft(db, draft.id, report.items);
    if (amended === null) return notPending(reply, getDraft(db, draft.id) ?? draft);
    return { draft: amended };
  });

  app.post<IdParam>('/intake/:id/discards', async (request, reply) => {
    const draft = load(db, request.params.id);
    if (draft === undefined) return unknownDraft(reply, request.params.id);
    if (draft.status !== 'pending') return notPending(reply, draft);

    const discarded = discardDraft(db, draft.id);
    if (discarded === null) return notPending(reply, getDraft(db, draft.id) ?? draft);
    return { draft: discarded };
  });

  // The only intake route that writes an EVENT, and therefore the only one whose
  // body reaches `validateEvent`: `withValidation` is what turns the refusal of a
  // malformed `actor` into the 400 every other route of this API answers with,
  // instead of letting the domain validator's message escape as a 500 (t139).
  app.post<IdParam>('/intake/:id/confirmations', async (request, reply) => {
    try {
      return await withValidation(reply, () => {
        const draft = load(db, request.params.id);
        if (draft === undefined) return unknownDraft(reply, request.params.id);
        if (draft.status !== 'pending') return notPending(reply, draft);

        // Before the class lookup, so that a draft of an undeclared project (an
        // import, a restored dump) is told that, and not that its class is
        // missing (t417, FR3). The code is a literal because
        // `test/write-scope-guard.test.ts` sweeps this source for it.
        if (getProject(db, draft.project_id) === undefined) {
          return refusal(reply, 404, 'unknown_project', 'no project answers to this scope', {
            project_id: draft.project_id,
          });
        }

        // The pointer is read HERE, at confirmation time, and not when the draft was
        // opened: between proposing a breakdown and accepting it the class may have
        // gained a version, and the travellers belong to the one that holds now.
        // Both reads are of the draft's own project (D25), with no fallback.
        const graph = getClassBase(db, draft.class, draft.project_id);
        const version =
          graph?.current_version_id === null || graph?.current_version_id === undefined
            ? undefined
            : getVersion(db, graph.current_version_id, draft.project_id);
        if (graph === undefined || version === undefined) {
          return refusal(
            reply,
            404,
            'unknown_graph',
            `class "${draft.class}" has no graph version in force`,
            { class: draft.class, project_id: draft.project_id },
          );
        }

        // `actor` is the EVENT envelope's actor, checked by `validateEvent`
        // inside `confirmDraft` (t226, FR2; English since t227). What comes back
        // is what `/v1` publishes, with nothing in between (t286).
        const body = isObject(request.body) ? request.body : {};
        const confirmation = confirmDraft(db, {
          draft,
          initial_node: version.snapshot.initial_node,
          graph_version_id: version.id,
          actor: resolveActor(body.actor, INTAKE_ACTOR),
        });

        reply.code(201);
        // Named key by key rather than returned whole: `Confirmation` is a return
        // value and this is a response body, and a field added to the first should
        // not reach `/v1` because nobody stopped it (t286).
        return { draft: confirmation.draft, jobs: confirmation.jobs };
      });
    } catch (error) {
      // `createJob` is the only gate on a version that is not `checked` (t283);
      // this answers its refusal as `POST /v1/jobs` does, and `confirmDraft`'s
      // transaction has already rolled back. The codes are literals rather than
      // `error.code` because `test/spec-intake-http-codes.test.ts` resolves the
      // spec's table against them.
      if (!(error instanceof GraphVersionNotReadyError)) throw error;
      const context = { graph_version_id: error.graphVersionId, contracts: error.contracts };
      return error.code === 'graph_version_unchecked'
        ? refusal(reply, 409, 'graph_version_unchecked', error.message, context)
        : refusal(reply, 409, 'graph_version_contracts_failed', error.message, context);
    }
  });
}
