/**
 * Acceptance tests of the hooks of a job outside the default project (t2830,
 * AT1–AT8).
 *
 * Graph versions and hook secrets are stored per project (D25), so what a job's
 * transition or block queues has to be read from its own job's project: never
 * skipped because project 1 does not hold the version or the secret, and never
 * signed with project 1's key because it does.
 *
 * Everything is declared through the API, with `project_id` in the body: the
 * projects, the secrets, the graphs and the jobs. The rows are read straight
 * from `hook_delivery`, and neither `status` nor `attempts` is asserted: the
 * running dispatcher may attempt them.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  PACKAGE_ROOT,
  request,
  resolvePinsOver,
  startControlPlane,
  type TestContext,
} from './support.ts';

const DOCUMENT_PATH = path.resolve(
  PACKAGE_ROOT,
  '../../schema/examples/graph-valid-with-hooks.json',
);
const DEFAULT_PROJECT = 1;

const REVIEW = {
  hook_id: 'avisar-revisao',
  url: 'https://exemplo.invalid/ganchos/revisao',
  secretName: 'gancho-revisao',
};
const BLOCK = {
  hook_id: 'avisar-bloqueio',
  url: 'https://exemplo.invalid/ganchos/bloqueio',
  secretName: 'gancho-bloqueio',
};

type Hook = typeof REVIEW;

interface Delivery {
  hook_id: string;
  project_id: number;
  url: string;
  secret: string;
}

/** The key one project registers under one name: different for every pair. */
function secretOf(projectId: number, hook: Hook): string {
  return `key-of-project-${String(projectId)}-${hook.secretName}`;
}

/** The row `hook` must leave behind for a job of `projectId`. */
function deliveryOf(projectId: number, hook: Hook): Delivery {
  return {
    hook_id: hook.hook_id,
    project_id: projectId,
    url: hook.url,
    secret: secretOf(projectId, hook),
  };
}

async function declareProject(ctx: TestContext, name: string): Promise<number> {
  const response = await request<{ id: number }>(ctx, 'POST', '/v1/projects', { name });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  assert.notEqual(response.body.id, DEFAULT_PROJECT);
  return response.body.id;
}

async function registerSecrets(ctx: TestContext, projectId: number): Promise<void> {
  for (const hook of [REVIEW, BLOCK]) {
    const response = await request(ctx, 'PUT', `/v1/hook-secrets/${hook.secretName}`, {
      value: secretOf(projectId, hook),
      project_id: projectId,
    });
    assert.equal(response.status, 201, JSON.stringify(response.body));
  }
}

/** Registers the example document, and the capabilities it pins, in one project. */
async function registerGraph(ctx: TestContext, projectId: number): Promise<string> {
  // Read afresh each time: resolving the pins rewrites the document in place.
  const document = JSON.parse(readFileSync(DOCUMENT_PATH, 'utf8')) as Record<string, unknown>;
  await resolvePinsOver(document, {
    get: (routePath) => request(ctx, 'GET', `${routePath}&project_id=${String(projectId)}`),
    post: (routePath, body) =>
      request(ctx, 'POST', routePath, {
        ...(body as Record<string, unknown>),
        project_id: projectId,
      }),
  });
  const response = await request<{ graph_version: { id: string } }>(ctx, 'POST', '/v1/graphs', {
    ...document,
    project_id: projectId,
  });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body.graph_version.id;
}

async function createJobOn(ctx: TestContext, projectId: number, versionId: string): Promise<number> {
  const response = await request<{ id: number }>(ctx, 'POST', '/v1/jobs', {
    title: 'a note',
    entry_node_id: 'redigir',
    graph_version_id: versionId,
    project_id: projectId,
  });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body.id;
}

/** A project of its own holding the graph, its secrets and one job at `redigir`. */
async function jobInOwnProject(
  ctx: TestContext,
): Promise<{ projectId: number; jobId: number }> {
  const projectId = await declareProject(ctx, 'b');
  await registerSecrets(ctx, projectId);
  const jobId = await createJobOn(ctx, projectId, await registerGraph(ctx, projectId));
  return { projectId, jobId };
}

async function moveToReview(ctx: TestContext, jobId: number): Promise<void> {
  const response = await request(ctx, 'POST', `/v1/jobs/${String(jobId)}/transitions`, {
    to_node_id: 'revisar',
  });
  assert.equal(response.status, 200, JSON.stringify(response.body));
}

async function block(ctx: TestContext, jobId: number): Promise<void> {
  const response = await request(ctx, 'POST', `/v1/jobs/${String(jobId)}/blocks`, {
    reason: 'stopped',
  });
  assert.equal(response.status, 200, JSON.stringify(response.body));
}

function deliveries(ctx: TestContext, jobId: number): Delivery[] {
  return ctx.db
    .prepare(
      'SELECT hook_id, project_id, url, secret FROM hook_delivery WHERE job_id = ? ORDER BY id',
    )
    .all(jobId) as Delivery[];
}

test('t2830 AT1 — a transition outside the default project queues its hook', async (t) => {
  const ctx = await startControlPlane(t);
  const { projectId, jobId } = await jobInOwnProject(ctx);

  await moveToReview(ctx, jobId);

  assert.deepEqual(deliveries(ctx, jobId), [deliveryOf(projectId, REVIEW)]);
});

test('t2830 AT2 — a block through the API outside the default project queues its hook', async (t) => {
  const ctx = await startControlPlane(t);
  const { projectId, jobId } = await jobInOwnProject(ctx);

  await block(ctx, jobId);

  assert.deepEqual(deliveries(ctx, jobId), [deliveryOf(projectId, BLOCK)]);
});

test('t2830 AT3 — a failure-streak block outside the default project queues its hook', async (t) => {
  const ctx = await startControlPlane(t);
  const { projectId, jobId } = await jobInOwnProject(ctx);

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const opened = await request<{ id: number }>(ctx, 'POST', '/v1/sessions', {
      job_id: jobId,
      node_id: 'redigir',
      engine: 'claude-code',
      working_dir: '/tmp/cartografo',
      prompt: 'do the step',
    });
    assert.equal(opened.status, 201, JSON.stringify(opened.body));
    const closed = await request(ctx, 'PATCH', `/v1/sessions/${String(opened.body.id)}/finish`, {
      status: 'failed',
      exit_code: 1,
    });
    assert.equal(closed.status, 200, JSON.stringify(closed.body));
  }

  const job = await request<{ blocked: boolean }>(
    ctx,
    'GET',
    `/v1/jobs/${String(jobId)}?project_id=${String(projectId)}`,
  );
  assert.equal(job.body.blocked, true, JSON.stringify(job.body));
  assert.deepEqual(deliveries(ctx, jobId), [deliveryOf(projectId, BLOCK)]);
});

test('t2830 AT4 — the same version and secret names sign with each project’s own value', async (t) => {
  const ctx = await startControlPlane(t);
  const projects = [
    DEFAULT_PROJECT,
    await declareProject(ctx, 'b'),
    await declareProject(ctx, 'c'),
  ];
  const versions: string[] = [];
  for (const projectId of projects) {
    await registerSecrets(ctx, projectId);
    versions.push(await registerGraph(ctx, projectId));
  }
  assert.deepEqual(versions, [versions[0], versions[0], versions[0]]);

  for (const projectId of projects) {
    const jobId = await createJobOn(ctx, projectId, versions[0]);
    await moveToReview(ctx, jobId);
    assert.deepEqual(deliveries(ctx, jobId), [deliveryOf(projectId, REVIEW)]);
  }
});

test('t2830 AT5 — a secret only the default project holds is not borrowed', async (t) => {
  const ctx = await startControlPlane(t);
  const b = await declareProject(ctx, 'b');
  await registerSecrets(ctx, DEFAULT_PROJECT);
  const versionId = await registerGraph(ctx, DEFAULT_PROJECT);
  assert.equal(await registerGraph(ctx, b), versionId);

  const jobOfB = await createJobOn(ctx, b, versionId);
  await moveToReview(ctx, jobOfB);
  assert.deepEqual(deliveries(ctx, jobOfB), []);

  const jobOfDefault = await createJobOn(ctx, DEFAULT_PROJECT, versionId);
  await moveToReview(ctx, jobOfDefault);
  assert.deepEqual(deliveries(ctx, jobOfDefault), [deliveryOf(DEFAULT_PROJECT, REVIEW)]);
});

test('t2830 AT6 — a secret only the job’s project holds is found', async (t) => {
  const ctx = await startControlPlane(t);
  const b = await declareProject(ctx, 'b');
  const versionId = await registerGraph(ctx, DEFAULT_PROJECT);
  assert.equal(await registerGraph(ctx, b), versionId);
  await registerSecrets(ctx, b);

  const jobId = await createJobOn(ctx, b, versionId);
  await moveToReview(ctx, jobId);

  assert.deepEqual(deliveries(ctx, jobId), [deliveryOf(b, REVIEW)]);
});

test('t2830 AT7 — a secret revoked in the job’s project does not fall back', async (t) => {
  const ctx = await startControlPlane(t);
  const b = await declareProject(ctx, 'b');
  await registerSecrets(ctx, DEFAULT_PROJECT);
  await registerSecrets(ctx, b);
  const versionId = await registerGraph(ctx, DEFAULT_PROJECT);
  assert.equal(await registerGraph(ctx, b), versionId);

  const revoked = await request(
    ctx,
    'DELETE',
    `/v1/hook-secrets/${REVIEW.secretName}?project_id=${String(b)}`,
  );
  assert.equal(revoked.status, 200, JSON.stringify(revoked.body));

  const jobId = await createJobOn(ctx, b, versionId);
  await moveToReview(ctx, jobId);

  assert.deepEqual(deliveries(ctx, jobId), []);
});

test('t2830 AT8 — a second block queues a second delivery, signed the same way', async (t) => {
  const ctx = await startControlPlane(t);
  const { projectId, jobId } = await jobInOwnProject(ctx);

  await block(ctx, jobId);
  await block(ctx, jobId);

  assert.deepEqual(deliveries(ctx, jobId), [
    deliveryOf(projectId, BLOCK),
    deliveryOf(projectId, BLOCK),
  ]);
  const events = ctx.db
    .prepare('SELECT event_id FROM hook_delivery WHERE job_id = ?')
    .all(jobId) as Array<{ event_id: number }>;
  assert.equal(new Set(events.map((row) => row.event_id)).size, 2);
});
