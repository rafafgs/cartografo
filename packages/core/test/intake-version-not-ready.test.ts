/**
 * A confirmation over a version that is not `checked` is refused exactly as
 * `POST /v1/jobs` refuses it (t2851).
 *
 * `createJob` is the single gate, and this route reaches it through
 * `confirmDraft`. What these cases pin is the answer: the same `409` body,
 * nothing written, and a draft that stays `pending` and can be confirmed once
 * the class's version is ready.
 */

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import type { GraphDocument } from '../src/domain/graph.ts';
import { insertVersion, movePointer } from '../src/repositories/graphs.ts';
import {
  PACKAGE_ROOT,
  countEvents,
  requireArtifacts,
  request,
  resolvePins,
  startControlPlane,
  type Job,
  type TestContext,
} from './support.ts';

const ARTIFACTS = ['src/routes/intake.ts', 'src/repositories/job.ts'];

const FACTORY = path.join(PACKAGE_ROOT, '..', '..', 'factory-graphs', 'software-development');

interface Draft {
  id: number;
  status: string;
  created_jobs: unknown;
}

interface Refusal {
  error: string;
  message?: string;
  graph_version_id?: string;
  contracts?: { state: string; problems: Array<{ code: string }> };
}

interface Version {
  id: string;
  contracts: { state: string };
}

function factoryGraph(): Record<string, unknown> {
  return JSON.parse(readFileSync(path.join(FACTORY, 'graph.json'), 'utf8')) as Record<
    string,
    unknown
  >;
}

/** Registers a document as it is and returns the version it became. */
async function registerGraph(
  ctx: TestContext,
  document: Record<string, unknown>,
  projectId?: number,
): Promise<Version> {
  const response = await request<{ graph_version: Version }>(ctx, 'POST', '/v1/graphs', {
    ...document,
    ...(projectId === undefined ? {} : { project_id: projectId }),
  });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body.graph_version;
}

/** Opens a two-item draft of the factory class, the second item waiting on the first. */
async function openDraft(ctx: TestContext, projectId?: number): Promise<Draft> {
  const response = await request<{ draft: Draft }>(ctx, 'POST', '/v1/intake', {
    class: factoryGraph().problem_class,
    request: 'break the request into tickets',
    items: [
      { ref: 'a', title: 'first' },
      { ref: 'b', title: 'second', depends_on: ['a'] },
    ],
    ...(projectId === undefined ? {} : { project_id: projectId }),
  });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body.draft;
}

function confirm<T = Refusal>(ctx: TestContext, draft: Draft) {
  return request<T>(ctx, 'POST', `/v1/intake/${draft.id}/confirmations`, {});
}

function countRows(ctx: TestContext, table: 'job' | 'job_dependency'): number {
  const row = ctx.db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get() as { total: number };
  return row.total;
}

/**
 * Confirms a draft that must be refused, and asserts the refusal left nothing
 * behind: no job, no dependency, no event, and the draft still `pending`.
 */
async function assertRefused(
  ctx: TestContext,
  draft: Draft,
  expected: { code: string; state: string; versionId: string },
): Promise<Refusal> {
  const events = countEvents(ctx);

  const refused = await confirm(ctx, draft);

  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(refused.body.error, expected.code);
  assert.equal(refused.body.graph_version_id, expected.versionId);
  assert.equal(refused.body.contracts?.state, expected.state);
  assert.deepEqual(Object.keys(refused.body).sort(), [
    'contracts',
    'error',
    'graph_version_id',
    'message',
  ]);

  assert.equal(countRows(ctx, 'job'), 0);
  assert.equal(countRows(ctx, 'job_dependency'), 0);
  assert.equal(countEvents(ctx), events);
  const after = await request<{ draft: Draft }>(ctx, 'GET', `/v1/intake/${draft.id}`);
  assert.equal(after.body.draft.status, 'pending');
  assert.equal(after.body.draft.created_jobs, null);

  return refused.body;
}

/** Asserts `POST /v1/jobs`, naming the same version, answers this very body. */
async function assertSameAsJobRoute(ctx: TestContext, refusal: Refusal): Promise<void> {
  const response = await request<Refusal>(ctx, 'POST', '/v1/jobs', {
    title: 'a job named on the same version',
    entry_node_id: factoryGraph().initial_node,
    graph_version_id: refusal.graph_version_id,
  });
  assert.equal(response.status, 409, JSON.stringify(response.body));
  assert.deepEqual(refusal, response.body);
}

/** The factory graph without its skills, and a draft refused over it. */
async function refusedUnchecked(
  ctx: TestContext,
): Promise<{ draft: Draft; versionId: string; refusal: Refusal }> {
  const version = await registerGraph(ctx, factoryGraph());
  assert.equal(version.contracts.state, 'unchecked');

  const draft = await openDraft(ctx);
  const refusal = await assertRefused(ctx, draft, {
    code: 'graph_version_unchecked',
    state: 'unchecked',
    versionId: version.id,
  });
  return { draft, versionId: version.id, refusal };
}

test('t2851 AT1 — a confirmation over an unchecked version is refused as POST /v1/jobs refuses it', async (t) => {
  requireArtifacts(...ARTIFACTS);
  const ctx = await startControlPlane(t);

  const { draft, refusal } = await refusedUnchecked(ctx);

  assert.ok(
    refusal.contracts?.problems.some((problem) => problem.code === 'skill_ref_unresolved'),
    JSON.stringify(refusal.contracts),
  );
  await assertSameAsJobRoute(ctx, refusal);
  assert.deepEqual((await confirm(ctx, draft)).body, refusal);
});

test('t2851 AT2 — a confirmation over a failed version is refused with its own code', async (t) => {
  requireArtifacts(...ARTIFACTS);
  const ctx = await startControlPlane(t);

  // `failed` is a state a version only ever reaches after registration, so it is
  // written through the repository, as the t283 case of `jobs.test.ts` does.
  const document = await resolvePins(ctx, factoryGraph());
  const registered = await registerGraph(ctx, document);
  const graphId = (
    ctx.db.prepare('SELECT graph_id FROM graph_version WHERE id = ?').get(registered.id) as {
      graph_id: string;
    }
  ).graph_id;
  const versionId = `sha256:${'d'.repeat(64)}`;
  insertVersion(ctx.db, {
    id: versionId,
    graph_id: graphId,
    parent_version: registered.id,
    snapshot: document as unknown as GraphDocument,
    source: 'manual',
    proposal_id: null,
    created_at: new Date().toISOString(),
    contracts: {
      state: 'failed',
      problems: [
        {
          code: 'unproduced_input',
          node_id: 'develop',
          key: 'text',
          message: 'node "develop" requires the input path "text", which nothing supplies',
          produced_elsewhere_by: [],
        },
      ],
    },
  });
  movePointer(ctx.db, graphId, versionId);

  const draft = await openDraft(ctx);
  const refusal = await assertRefused(ctx, draft, {
    code: 'graph_version_contracts_failed',
    state: 'failed',
    versionId,
  });

  assert.deepEqual(
    refusal.contracts?.problems.map((problem) => problem.code),
    ['unproduced_input'],
  );
  await assertSameAsJobRoute(ctx, refusal);
});

test('t2851 AT3 — the refused draft is confirmed once the missing manifests are registered', async (t) => {
  requireArtifacts(...ARTIFACTS);
  const ctx = await startControlPlane(t);
  const { draft, versionId } = await refusedUnchecked(ctx);

  const skills = path.join(FACTORY, 'skills');
  for (const file of readdirSync(skills)) {
    const manifest = JSON.parse(readFileSync(path.join(skills, file), 'utf8')) as unknown;
    const posted = await request(ctx, 'POST', '/v1/skills', manifest);
    assert.equal(posted.status, 201, `${file}: ${JSON.stringify(posted.body)}`);
  }

  const confirmed = await confirm<{ jobs: Job[] }>(ctx, draft);

  assert.equal(confirmed.status, 201, JSON.stringify(confirmed.body));
  assert.equal(confirmed.body.jobs.length, 2);
  for (const job of confirmed.body.jobs) assert.equal(job.graph_version_id, versionId);
});

test('t2851 AT4 — the version judged is the one of the draft’s own project', async (t) => {
  requireArtifacts(...ARTIFACTS);
  const ctx = await startControlPlane(t);
  const project = await request<{ id: number }>(ctx, 'POST', '/v1/projects', { name: 'second' });
  assert.equal(project.status, 201, JSON.stringify(project.body));
  const version = await registerGraph(ctx, factoryGraph(), project.body.id);
  assert.equal(version.contracts.state, 'unchecked');

  const draft = await openDraft(ctx, project.body.id);

  await assertRefused(ctx, draft, {
    code: 'graph_version_unchecked',
    state: 'unchecked',
    versionId: version.id,
  });
});
