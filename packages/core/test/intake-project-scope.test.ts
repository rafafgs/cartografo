/**
 * Intake resolves a draft's class and version in the draft's OWN project, and
 * `GET /v1/intake` lists exactly one project (t2831, D25).
 *
 * Classes and versions are stored per project, and `getClassBase`/`getVersion`
 * answer for the default project when nobody passes one. Every case here keeps
 * the same class NAME in the projects involved, because that is the only shape
 * in which reading the wrong partition goes unnoticed.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  PACKAGE_ROOT,
  requireArtifacts,
  request,
  resolvePinsOver,
  startControlPlane,
  type Job,
  type TestContext,
} from './support.ts';

const ARTIFACTS = ['src/routes/intake.ts', 'src/repositories/intake.ts'];

const MINIMAL_GRAPH = path.join(
  PACKAGE_ROOT,
  '..',
  '..',
  'schema',
  'examples',
  'graph-valid-minimal.json',
);

const DEFAULT_PROJECT_ID = 1;
const CLASS = 'intake-scope';

interface Draft {
  id: number;
  project_id: number;
  status: string;
}

interface ScopedJob extends Job {
  project_id: number;
  graph_version_id: string;
  entry_node_id: string;
}

interface Refusal {
  error: string;
  message?: string;
  class?: string;
  project_id?: number;
}

async function newProject(ctx: TestContext, name: string): Promise<number> {
  const response = await request<{ id: number }>(ctx, 'POST', '/v1/projects', { name });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body.id;
}

/** The minimal graph under {@link CLASS}; `entryNode` renames `redigir`. */
function document(entryNode: string): Record<string, unknown> {
  const text = readFileSync(MINIMAL_GRAPH, 'utf8').replaceAll('"redigir"', `"${entryNode}"`);
  return { ...(JSON.parse(text) as Record<string, unknown>), problem_class: CLASS };
}

/** Registers skills and graph inside one project and returns the version id. */
async function registerClassIn(
  ctx: TestContext,
  projectId: number,
  entryNode = 'redigir',
): Promise<string> {
  const graph = document(entryNode);
  await resolvePinsOver(graph, {
    get: (routePath) => request(ctx, 'GET', `${routePath}&project_id=${projectId}`),
    post: (routePath, body) =>
      request(ctx, 'POST', routePath, {
        ...(body as Record<string, unknown>),
        project_id: projectId,
      }),
  });

  const response = await request<{ graph_version: { id: string } }>(ctx, 'POST', '/v1/graphs', {
    ...graph,
    project_id: projectId,
  });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body.graph_version.id;
}

function draftBody(projectId?: number): Record<string, unknown> {
  return {
    class: CLASS,
    request: 'break the request into tickets',
    items: [
      { ref: 'a', title: 'first', depends_on: ['b'] },
      { ref: 'b', title: 'second' },
    ],
    ...(projectId === undefined ? {} : { project_id: projectId }),
  };
}

async function openDraft(ctx: TestContext, projectId?: number): Promise<Draft> {
  const response = await request<{ draft: Draft }>(ctx, 'POST', '/v1/intake', draftBody(projectId));
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body.draft;
}

/** Confirms a draft and asserts where every job was born. */
async function confirmOnto(
  ctx: TestContext,
  draft: Draft,
  expected: { projectId: number; versionId: string; entryNode: string },
): Promise<void> {
  const response = await request<{ jobs: ScopedJob[] }>(
    ctx,
    'POST',
    `/v1/intake/${draft.id}/confirmations`,
    {},
  );
  assert.equal(response.status, 201, JSON.stringify(response.body));
  assert.equal(response.body.jobs.length, 2);
  for (const job of response.body.jobs) {
    assert.equal(job.project_id, expected.projectId);
    assert.equal(job.graph_version_id, expected.versionId);
    assert.equal(job.entry_node_id, expected.entryNode);
  }
}

function countRows(ctx: TestContext, table: 'intake_draft' | 'job'): number {
  const row = ctx.db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get() as { total: number };
  return row.total;
}

async function listedIds(ctx: TestContext, query: string): Promise<number[]> {
  const response = await request<{ drafts: Draft[] }>(ctx, 'GET', `/v1/intake${query}`);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body.drafts.map((draft) => draft.id);
}

test('t2831 AT1 — a class registered only in project B takes a draft of B to jobs in B', async (t) => {
  requireArtifacts(...ARTIFACTS);
  const ctx = await startControlPlane(t);
  const b = await newProject(ctx, 'b');
  const versionId = await registerClassIn(ctx, b);

  const draft = await openDraft(ctx, b);
  assert.equal(draft.project_id, b);
  await confirmOnto(ctx, draft, { projectId: b, versionId, entryNode: 'redigir' });
});

test('t2831 AT2 — the default project’s class does not answer for project B', async (t) => {
  requireArtifacts(...ARTIFACTS);
  const ctx = await startControlPlane(t);
  const b = await newProject(ctx, 'b');
  await registerClassIn(ctx, DEFAULT_PROJECT_ID);

  const refused = await request<Refusal>(ctx, 'POST', '/v1/intake', draftBody(b));

  assert.equal(refused.status, 404, JSON.stringify(refused.body));
  assert.equal(refused.body.error, 'unknown_graph');
  assert.equal(refused.body.class, CLASS);
  assert.equal(refused.body.project_id, b);
  assert.equal(countRows(ctx, 'intake_draft'), 0);
});

test('t2831 AT3 — each draft is confirmed on its own project’s version', async (t) => {
  requireArtifacts(...ARTIFACTS);
  const ctx = await startControlPlane(t);
  const b = await newProject(ctx, 'b');
  const defaultVersion = await registerClassIn(ctx, DEFAULT_PROJECT_ID);
  const otherVersion = await registerClassIn(ctx, b, 'write-b');
  assert.notEqual(otherVersion, defaultVersion);

  const draftOfB = await openDraft(ctx, b);
  const draftOfDefault = await openDraft(ctx);

  await confirmOnto(ctx, draftOfB, { projectId: b, versionId: otherVersion, entryNode: 'write-b' });
  await confirmOnto(ctx, draftOfDefault, {
    projectId: DEFAULT_PROJECT_ID,
    versionId: defaultVersion,
    entryNode: 'redigir',
  });
});

test('t2831 AT4 — a pending draft whose project lacks the class is refused and stays pending', async (t) => {
  requireArtifacts(...ARTIFACTS);
  const ctx = await startControlPlane(t);
  const b = await newProject(ctx, 'b');
  await registerClassIn(ctx, DEFAULT_PROJECT_ID);

  // Written straight to the table: this is the draft the old lookup accepted,
  // which `POST /v1/intake` no longer produces.
  const timestamp = new Date().toISOString();
  const items = [
    {
      ref: 'a',
      title: 'opened before the upgrade',
      body: null,
      acceptance_criteria: null,
      fields: null,
      tier: null,
      depends_on: [],
    },
  ];
  const inserted = ctx.db
    .prepare(
      `INSERT INTO intake_draft (project_id, execution_id, class, request, items, status,
                                 created_jobs, created_at, updated_at)
       VALUES (?, NULL, ?, ?, ?, 'pending', NULL, ?, ?)`,
    )
    .run(b, CLASS, 'break it down', JSON.stringify(items), timestamp, timestamp);
  const draftId = Number(inserted.lastInsertRowid);

  const refused = await request<Refusal>(
    ctx,
    'POST',
    `/v1/intake/${draftId}/confirmations`,
    {},
  );

  assert.equal(refused.status, 404, JSON.stringify(refused.body));
  assert.equal(refused.body.error, 'unknown_graph');
  assert.equal(refused.body.class, CLASS);
  assert.equal(refused.body.project_id, b);
  assert.equal(countRows(ctx, 'job'), 0);
  const after = await request<{ draft: Draft }>(ctx, 'GET', `/v1/intake/${draftId}`);
  assert.equal(after.body.draft.status, 'pending');

  const discarded = await request<{ draft: Draft }>(
    ctx,
    'POST',
    `/v1/intake/${draftId}/discards`,
    {},
  );
  assert.equal(discarded.status, 200, JSON.stringify(discarded.body));
});

test('t2831 AT5 — GET /v1/intake lists one project, the default one unless another is named', async (t) => {
  requireArtifacts(...ARTIFACTS);
  const ctx = await startControlPlane(t);
  const b = await newProject(ctx, 'b');
  await registerClassIn(ctx, DEFAULT_PROJECT_ID);
  await registerClassIn(ctx, b);
  const mine = await openDraft(ctx);
  const theirs = await openDraft(ctx, b);

  for (const query of ['', '?project_id=', '?status=pending', `?class=${CLASS}`]) {
    assert.deepEqual(await listedIds(ctx, query), [mine.id], `GET /v1/intake${query}`);
  }
  assert.deepEqual(await listedIds(ctx, `?project_id=${b}`), [theirs.id]);
});

test('t2831 AT6 — listing an undeclared project is 404, never an empty list', async (t) => {
  requireArtifacts(...ARTIFACTS);
  const ctx = await startControlPlane(t);

  const refused = await request<Refusal>(ctx, 'GET', '/v1/intake?project_id=99');

  assert.equal(refused.status, 404, JSON.stringify(refused.body));
  assert.equal(refused.body.error, 'unknown_project');
  assert.equal(refused.body.message, 'no project answers to this scope');
  assert.equal(refused.body.project_id, 99);
});
