/**
 * A node whose report replaces its earlier one, over the real server (t2827).
 *
 * The walk is the adopter's: `draft` reports, `check` sends it back, `draft`
 * reports again without a key it no longer has, and `read` must not be shown the
 * first round's value. Skills and graph are registered through the API, because
 * which keys are "declared" is read out of the registry, in the job's project.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import test from 'node:test';

import { manifestHash } from '../src/domain/manifest.ts';
import { createArtifact } from '../src/repositories/artifacts.ts';
import {
  createJob,
  request,
  startControlPlane,
  type HttpResponse,
  type Session,
  type TestContext,
} from './support.ts';

const DEFAULT_PROJECT = 1;

const text = { type: 'string' };

/** What `draft` declares unless a case says otherwise: `b` may be left out. */
const DRAFT_OUTPUT = {
  type: 'object',
  required: ['a'],
  properties: { a: text, b: text, file: { type: 'string', 'x-artifact': true } },
};

/** Registers one skill and returns its pin. */
async function registerSkill(
  ctx: TestContext,
  id: string,
  output: Record<string, unknown>,
  projectId: number,
): Promise<{ id: string; version: string; hash: string }> {
  const manifest: Record<string, unknown> = {
    id,
    version: '1.0.0',
    hash: '',
    role: 'work',
    description: `The "${id}" step of the rework loop.`,
    input: { type: 'object' },
    output,
    preconditions: [],
    checks: [{ id: 'c', type: 'deterministic', description: 'A check.', command: 'true' }],
    permissions: { filesystem: { read: [], write: [] }, network: { allowed: false } },
    instructions: 'Do the step.',
    origin: { type: 'native' },
  };
  const hash = manifestHash(manifest);
  const answer = await request(ctx, 'POST', '/v1/skills', {
    ...manifest,
    hash,
    project_id: projectId,
  });
  assert.equal(answer.status, 201, JSON.stringify(answer.body));
  return { id, version: '1.0.0', hash };
}

interface LoopOptions {
  /** Extra keys of `draft`'s contract; the default is the opt-in on bucket `draft`. */
  contract?: Record<string, unknown>;
  output?: Record<string, unknown>;
  projectId?: number;
}

interface GraphAnswer {
  graph_version?: { id: string };
  structure?: { errors: Array<{ code: string }> };
  contracts?: { problems: Array<{ code: string }> };
}

/** Registers `draft` → `check` → (`fail`: `draft` | `pass`: `read`). */
async function postLoop(
  ctx: TestContext,
  options: LoopOptions = {},
): Promise<HttpResponse<GraphAnswer>> {
  const {
    contract = { produces: 'draft', replaces_earlier_report: true },
    output = DRAFT_OUTPUT,
    projectId = DEFAULT_PROJECT,
  } = options;
  const open = { type: 'object' };

  const nodes: Array<Record<string, unknown>> = [];
  for (const [id, nodeType, skillOutput, extra] of [
    ['draft', 'work', output, contract],
    ['check', 'gate', open, {}],
    ['read', 'work', open, {}],
  ] as Array<[string, string, Record<string, unknown>, Record<string, unknown>]>) {
    nodes.push({
      id,
      role: 'worker',
      node_type: nodeType,
      skill_ref: await registerSkill(ctx, id, skillOutput, projectId),
      contract: {
        input_schema: open,
        output_schema: open,
        checks: [{ type: 'deterministic', command: 'true' }],
        ...extra,
      },
    });
  }

  return request<GraphAnswer>(ctx, 'POST', '/v1/graphs', {
    problem_class: 'rework-loop',
    lineage: { type: 'base' },
    metadata: { schema_version: '1.0.0' },
    nodes,
    edges: [
      { from: 'draft', to: 'check', condition: 'always' },
      { from: 'check', to: 'draft', condition: 'fail' },
      { from: 'check', to: 'read', condition: 'pass' },
    ],
    initial_node: 'draft',
    final_nodes: ['read'],
    custom_fields: [],
    project_id: projectId,
  });
}

/** A job standing on `draft` of a freshly registered loop. */
async function loopJob(ctx: TestContext, options: LoopOptions = {}): Promise<number> {
  const graph = await postLoop(ctx, options);
  assert.equal(graph.status, 201, JSON.stringify(graph.body));
  const job = await createJob(ctx, {
    title: 'a draft',
    entry_node_id: 'draft',
    graph_version_id: graph.body.graph_version?.id,
    project_id: options.projectId ?? DEFAULT_PROJECT,
  });
  return job.id;
}

/** Runs one session of `node` and closes it with `body`. */
async function runSession(
  ctx: TestContext,
  jobId: number,
  node: string,
  body: Record<string, unknown>,
): Promise<number> {
  const opened = await request<Session>(ctx, 'POST', '/v1/sessions', {
    job_id: jobId,
    node_id: node,
    engine: 'claude-code',
    working_dir: '/tmp/cartografo',
    prompt: 'do the step',
  });
  assert.equal(opened.status, 201, JSON.stringify(opened.body));
  const closed = await request<{ output: unknown }>(
    ctx,
    'PATCH',
    `/v1/sessions/${String(opened.body.id)}/finish`,
    body,
  );
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
  if (body.status === 'completed') {
    assert.notEqual(closed.body.output, null, 'the report was accepted');
  }
  return opened.body.id;
}

/** A completed session of `node` that reported `output`. */
function report(
  ctx: TestContext,
  jobId: number,
  node: string,
  output: Record<string, unknown>,
  pending: string[] = [],
): Promise<number> {
  return runSession(ctx, jobId, node, {
    status: 'completed',
    exit_code: 0,
    output,
    pending_artifacts: pending,
  });
}

async function move(ctx: TestContext, jobId: number, to: string): Promise<void> {
  const answer = await request(ctx, 'POST', `/v1/jobs/${String(jobId)}/transitions`, {
    to_node_id: to,
  });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
}

/** `check` sends the job back to `draft`. */
async function sendBack(ctx: TestContext, jobId: number): Promise<void> {
  await move(ctx, jobId, 'check');
  await report(ctx, jobId, 'check', { verdict: 'fail' });
  await move(ctx, jobId, 'draft');
}

/** `check` lets the job through to `read`. */
async function letThrough(ctx: TestContext, jobId: number): Promise<void> {
  await move(ctx, jobId, 'check');
  await report(ctx, jobId, 'check', { verdict: 'pass' });
  await move(ctx, jobId, 'read');
}

/** `input.draft` of the node the job is standing on. */
async function draftOf(
  ctx: TestContext,
  jobId: number,
  projectId = DEFAULT_PROJECT,
): Promise<unknown> {
  const answer = await request<{ input: Record<string, unknown> }>(
    ctx,
    'GET',
    `/v1/jobs/${String(jobId)}/context?project_id=${String(projectId)}`,
  );
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  return answer.body.input.draft;
}

test('t2827 AT1 — after a rework, a key the new report leaves out is gone on the next node', async (t) => {
  const ctx = await startControlPlane(t);
  const jobId = await loopJob(ctx);

  await report(ctx, jobId, 'draft', { a: 'first', b: 'stale' });
  await sendBack(ctx, jobId);

  await runSession(ctx, jobId, 'draft', { status: 'failed', exit_code: 1 });
  assert.deepEqual(
    await draftOf(ctx, jobId),
    { a: 'first', b: 'stale' },
    'a session that did not complete removes nothing',
  );

  await report(ctx, jobId, 'draft', { a: 'second' });
  await letThrough(ctx, jobId);

  assert.deepEqual(await draftOf(ctx, jobId), { a: 'second' });
  assert.deepEqual(await draftOf(ctx, jobId), { a: 'second' }, 'and a second read says the same');
});

test('t2827 AT2 — without the opt-in the earlier value stays (guard)', async (t) => {
  const ctx = await startControlPlane(t);
  const jobId = await loopJob(ctx, { contract: { produces: 'draft' } });

  await report(ctx, jobId, 'draft', { a: 'first', b: 'stale' });
  await sendBack(ctx, jobId);
  await report(ctx, jobId, 'draft', { a: 'second' });
  await letThrough(ctx, jobId);

  assert.deepEqual(await draftOf(ctx, jobId), { a: 'second', b: 'stale' });
});

test('t2827 AT3 — a declaration that could not replace anything is a 422 at registration', async (t) => {
  const ctx = await startControlPlane(t);

  const noBucket = await postLoop(ctx, { contract: { replaces_earlier_report: true } });
  assert.equal(noBucket.status, 422, JSON.stringify(noBucket.body));
  assert.ok(
    noBucket.body.structure?.errors.some((error) => error.code === 'replaces_without_bucket'),
    JSON.stringify(noBucket.body),
  );

  const other = await startControlPlane(t);
  const nothing = await postLoop(other, { output: { type: 'object' } });
  assert.equal(nothing.status, 422, JSON.stringify(nothing.body));
  assert.ok(
    nothing.body.contracts?.problems.some(
      (problem) => problem.code === 'replaces_without_declared_output',
    ),
    JSON.stringify(nothing.body),
  );
});

test('t2827 AT4 — the declared keys are read in the project of the job', async (t) => {
  const ctx = await startControlPlane(t);
  const project = await request<{ id: number }>(ctx, 'POST', '/v1/projects', { name: 'factory' });
  assert.equal(project.status, 201, JSON.stringify(project.body));
  const projectId = project.body.id;
  assert.notEqual(projectId, DEFAULT_PROJECT);
  const jobId = await loopJob(ctx, { projectId });

  await report(ctx, jobId, 'draft', { a: 'first', b: 'stale' });
  await sendBack(ctx, jobId);
  await report(ctx, jobId, 'draft', { a: 'second' });
  await letThrough(ctx, jobId);

  assert.deepEqual(await draftOf(ctx, jobId, projectId), { a: 'second' });
});

test('t2827 AT5 — a pending artifact never shows the earlier round, and settles to the new one', async (t) => {
  const ctx = await startControlPlane(t);
  const jobId = await loopJob(ctx);

  /** Stores a file for `sessionId` and settles its pending `file` with it. */
  const settle = async (sessionId: number, content: string): Promise<number> => {
    const store = {
      put: async (source: Buffer) => {
        const sha256 = createHash('sha256').update(source).digest('hex');
        return { ref: `fake-${sha256}`, sha256, size: source.length };
      },
      open: () => Readable.from([]),
      exists: () => true,
    } as unknown as Parameters<typeof createArtifact>[3];
    const artifact = await createArtifact(
      ctx.db,
      sessionId,
      { name: 'file', mediaType: 'text/plain', buffer: Buffer.from(content) },
      store,
    );
    assert.ok(artifact !== null);
    const answer = await request(
      ctx,
      'POST',
      `/v1/sessions/${String(sessionId)}/artifact-settlements`,
      { name: 'file', artifact_id: artifact.id },
    );
    assert.ok(answer.status === 200 || answer.status === 201, JSON.stringify(answer.body));
    return artifact.id;
  };

  const first = await report(ctx, jobId, 'draft', { a: 'first', file: 'out/f.txt' }, ['file']);
  const firstArtifact = await settle(first, 'first');
  assert.deepEqual(await draftOf(ctx, jobId), { a: 'first', file: String(firstArtifact) });

  await sendBack(ctx, jobId);
  const second = await report(ctx, jobId, 'draft', { a: 'second', file: 'out/f.txt' }, ['file']);
  assert.deepEqual(await draftOf(ctx, jobId), { a: 'second' });

  const secondArtifact = await settle(second, 'second');
  assert.notEqual(secondArtifact, firstArtifact);
  assert.deepEqual(await draftOf(ctx, jobId), { a: 'second', file: String(secondArtifact) });
});

test('t2827 AT6 — the conversation drops the map key the second report leaves out', async (t) => {
  const ctx = await startControlPlane(t);
  const jobId = await loopJob(ctx, {
    output: {
      type: 'object',
      required: ['graph'],
      properties: { graph: { type: 'object' }, skills: { type: 'array' } },
    },
  });
  const conversationDraft = async (): Promise<unknown> => {
    const answer = await request<{ draft: unknown }>(
      ctx,
      'GET',
      `/v1/jobs/${String(jobId)}/conversation`,
    );
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    return answer.body.draft;
  };

  await report(ctx, jobId, 'draft', { graph: { nodes: [] }, skills: [{ id: 'one' }] });
  assert.deepEqual(await conversationDraft(), { graph: { nodes: [] }, skills: [{ id: 'one' }] });

  await sendBack(ctx, jobId);
  await report(ctx, jobId, 'draft', { graph: { nodes: [{ id: 'one' }] } });
  assert.deepEqual(await conversationDraft(), { graph: { nodes: [{ id: 'one' }] } });
});
