/**
 * Acceptance tests of the report of a job outside the default project (t2828,
 * AT1–AT7).
 *
 * Graph versions and skills are stored per project (D25), so the schema a
 * session's report is held to has to be resolved in its own job's project:
 * never skipped because project 1 does not hold the version, and never taken
 * from project 1's registry because it does.
 *
 * Everything is declared through the API, with `project_id` in the body: the
 * projects, the skills, the graphs and the jobs.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { manifestHash } from '../src/domain/manifest.ts';
import {
  PACKAGE_ROOT,
  loadEvents,
  request,
  startControlPlane,
  type TestContext,
} from './support.ts';

const EXAMPLES = path.resolve(PACKAGE_ROOT, '../../schema/examples');
const DEFAULT_PROJECT = 1;

type Doc = Record<string, unknown> & { nodes: Array<Record<string, unknown>> };

interface FinishAnswer {
  status: string;
  output: Record<string, unknown> | null;
  output_accepted: boolean;
  output_schema_error?: string[];
}

/** A closed schema that requires the one string property `name`. */
function requiring(name: string): Record<string, unknown> {
  return {
    type: 'object',
    required: [name],
    properties: { [name]: { type: 'string' } },
    additionalProperties: false,
  };
}

function example(name: string): Doc {
  return JSON.parse(readFileSync(path.join(EXAMPLES, name), 'utf8')) as Doc;
}

/** A one-node graph whose only node pins `draft@1.0.0`. */
function draftGraph(): Doc {
  const document = example('graph-valid-minimal.json');
  const node = document.nodes[0];
  node.skill_ref = { id: 'draft', version: '1.0.0', hash: `sha256:${'0'.repeat(64)}` };
  return {
    ...document,
    nodes: [node],
    edges: [],
    initial_node: 'redigir',
    final_nodes: ['redigir'],
  };
}

async function declareProject(ctx: TestContext, name: string): Promise<number> {
  const response = await request<{ id: number }>(ctx, 'POST', '/v1/projects', { name });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  assert.notEqual(response.body.id, DEFAULT_PROJECT);
  return response.body.id;
}

/** Registers `draft@1.0.0` in one project, with `output` as its contract. */
async function registerDraft(
  ctx: TestContext,
  projectId: number,
  output: Record<string, unknown>,
): Promise<void> {
  const manifest: Record<string, unknown> = {
    id: 'draft',
    version: '1.0.0',
    hash: '',
    role: 'work',
    description: 'drafts the note',
    input: { type: 'object' },
    output,
    preconditions: [],
    checks: [
      {
        id: 'note-exists',
        type: 'deterministic',
        description: 'The note exists.',
        command: 'true',
      },
    ],
    permissions: { filesystem: { read: [], write: [] }, network: { allowed: false } },
    instructions: 'Draft the note.',
    origin: { type: 'native' },
  };
  manifest.hash = manifestHash(manifest);
  const response = await request(ctx, 'POST', '/v1/skills', {
    ...manifest,
    project_id: projectId,
  });
  assert.equal(response.status, 201, JSON.stringify(response.body));
}

async function registerGraph(ctx: TestContext, projectId: number, document: Doc): Promise<string> {
  const response = await request<{ graph_version: { id: string } }>(ctx, 'POST', '/v1/graphs', {
    ...document,
    project_id: projectId,
  });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body.graph_version.id;
}

async function createJobOn(
  ctx: TestContext,
  projectId: number,
  versionId: string,
  nodeId = 'redigir',
): Promise<number> {
  const response = await request<{ id: number }>(ctx, 'POST', '/v1/jobs', {
    title: 'a note',
    entry_node_id: nodeId,
    graph_version_id: versionId,
    project_id: projectId,
  });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body.id;
}

/** A project of its own holding `draft@1.0.0` and a job on the one-node graph. */
async function jobInOwnProject(
  ctx: TestContext,
  output: Record<string, unknown> = requiring('a'),
): Promise<number> {
  const projectId = await declareProject(ctx, 'other');
  await registerDraft(ctx, projectId, output);
  return createJobOn(ctx, projectId, await registerGraph(ctx, projectId, draftGraph()));
}

async function openSession(ctx: TestContext, jobId: number, nodeId = 'redigir'): Promise<number> {
  const response = await request<{ id: number }>(ctx, 'POST', '/v1/sessions', {
    job_id: jobId,
    node_id: nodeId,
    engine: 'claude-code',
    working_dir: '/tmp/cartografo',
    prompt: 'do the step',
  });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body.id;
}

function finish(
  ctx: TestContext,
  sessionId: number,
  body: Record<string, unknown>,
): Promise<{ status: number; body: FinishAnswer }> {
  return request<FinishAnswer>(ctx, 'PATCH', `/v1/sessions/${String(sessionId)}/finish`, {
    status: 'completed',
    exit_code: 0,
    ...body,
  });
}

/** Opens a session on the job and closes it reporting `output`. */
async function report(
  ctx: TestContext,
  jobId: number,
  output: Record<string, unknown>,
  nodeId = 'redigir',
): Promise<{ id: number; answer: FinishAnswer }> {
  const id = await openSession(ctx, jobId, nodeId);
  const finished = await finish(ctx, id, { output });
  assert.equal(finished.status, 200, JSON.stringify(finished.body));
  return { id, answer: finished.body };
}

function assertRefusedNaming(answer: FinishAnswer, property: string): void {
  assert.equal(answer.output_accepted, false);
  assert.equal(answer.output, null);
  assert.ok(
    (answer.output_schema_error ?? []).some((problem) => problem.includes(`'${property}'`)),
    `the refusal names "${property}": ${JSON.stringify(answer.output_schema_error)}`,
  );
}

async function finishedEvent(ctx: TestContext, sessionId: number): Promise<Record<string, unknown>> {
  const { getEventsByEntity } = await loadEvents();
  const event = getEventsByEntity(ctx.db, 'session', sessionId).find(
    (candidate) => candidate.type === 'session.finished',
  );
  assert.ok(event !== undefined);
  return event.data as Record<string, unknown>;
}

function storedOutput(ctx: TestContext, sessionId: number): unknown {
  const row = ctx.db.prepare('SELECT output FROM session WHERE id = ?').get(sessionId) as {
    output: string | null;
  };
  return row.output === null ? null : JSON.parse(row.output);
}

test('t2828 AT1 — outside the default project a report missing a required key is refused', async (t) => {
  const ctx = await startControlPlane(t);
  const jobId = await jobInOwnProject(ctx);

  const { id, answer } = await report(ctx, jobId, {});
  assertRefusedNaming(answer, 'a');
  assert.equal(storedOutput(ctx, id), null);

  const data = await finishedEvent(ctx, id);
  assert.equal(data.output_accepted, false);
  assert.deepEqual(data.output_schema_error, answer.output_schema_error);
});

test('t2828 AT2 — the routing key is stripped before the check and is not stored', async (t) => {
  const ctx = await startControlPlane(t);
  const jobId = await jobInOwnProject(ctx);

  const { id, answer } = await report(ctx, jobId, { a: 'x', resultado: 'pass' });
  assert.equal(answer.output_accepted, true, JSON.stringify(answer.output_schema_error));
  assert.deepEqual(answer.output, { a: 'x' });
  assert.deepEqual(storedOutput(ctx, id), { a: 'x' });
  assert.deepEqual((await finishedEvent(ctx, id)).output, { a: 'x' });
});

test('t2828 AT3 — a close reporting nothing is held against the pinned schema', async (t) => {
  const ctx = await startControlPlane(t);
  const jobId = await jobInOwnProject(ctx);

  for (const status of ['completed', 'failed']) {
    const id = await openSession(ctx, jobId);
    const finished = await finish(ctx, id, { status });
    assert.equal(finished.status, 200, JSON.stringify(finished.body));
    assert.equal(finished.body.status, status);
    assertRefusedNaming(finished.body, 'a');
  }
});

test('t2828 AT4 — the same version hash is judged by each project’s own skill', async (t) => {
  const ctx = await startControlPlane(t);
  const b = await declareProject(ctx, 'b');
  await registerDraft(ctx, DEFAULT_PROJECT, requiring('x'));
  await registerDraft(ctx, b, requiring('a'));
  const versionId = await registerGraph(ctx, DEFAULT_PROJECT, draftGraph());
  assert.equal(await registerGraph(ctx, b, draftGraph()), versionId);
  const jobOfB = await createJobOn(ctx, b, versionId);
  const jobOfDefault = await createJobOn(ctx, DEFAULT_PROJECT, versionId);

  const own = await report(ctx, jobOfB, { a: 'x' });
  assert.equal(own.answer.output_accepted, true, JSON.stringify(own.answer.output_schema_error));
  assertRefusedNaming((await report(ctx, jobOfB, { x: 'x' })).answer, 'a');
  const inDefault = await report(ctx, jobOfDefault, { x: 'x' });
  assert.equal(inDefault.answer.output_accepted, true);
});

test('t2828 AT5 — two non-default projects judge the same version independently', async (t) => {
  const ctx = await startControlPlane(t);
  const b = await declareProject(ctx, 'b');
  const c = await declareProject(ctx, 'c');
  await registerDraft(ctx, b, requiring('a'));
  await registerDraft(ctx, c, requiring('c'));
  const versionId = await registerGraph(ctx, b, draftGraph());
  assert.equal(await registerGraph(ctx, c, draftGraph()), versionId);
  const jobOfB = await createJobOn(ctx, b, versionId);
  const jobOfC = await createJobOn(ctx, c, versionId);

  const own = await report(ctx, jobOfB, { a: 'x' });
  assert.equal(own.answer.output_accepted, true, JSON.stringify(own.answer.output_schema_error));
  assertRefusedNaming((await report(ctx, jobOfC, { a: 'x' })).answer, 'c');
});

test('t2828 AT6 — a subgraph node outside the default project answers to its contract', async (t) => {
  const ctx = await startControlPlane(t);
  const projectId = await declareProject(ctx, 'other');
  await registerGraph(ctx, projectId, example('graph-valid-minimal.json'));
  const caller = await registerGraph(ctx, projectId, example('graph-valid-subgraph.json'));
  const jobId = await createJobOn(ctx, projectId, caller, 'write-note');

  assertRefusedNaming((await report(ctx, jobId, {}, 'write-note')).answer, 'text');
});

test('t2828 AT7 — pending_artifacts is held against x-artifact in the job’s project', async (t) => {
  const ctx = await startControlPlane(t);
  const jobId = await jobInOwnProject(ctx);
  const id = await openSession(ctx, jobId);

  const refused = await finish(ctx, id, { output: { a: 'x' }, pending_artifacts: ['a'] });
  assert.equal(refused.status, 400, JSON.stringify(refused.body));
  const row = ctx.db.prepare('SELECT status FROM session WHERE id = ?').get(id) as {
    status: string;
  };
  assert.equal(row.status, 'open');

  const closed = await finish(ctx, id, { output: { a: 'x' } });
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
  assert.equal(closed.body.output_accepted, true);
});
