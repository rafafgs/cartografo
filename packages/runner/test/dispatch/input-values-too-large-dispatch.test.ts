/**
 * Acceptance tests for the input-values refusal through a REAL dispatch (t1905,
 * AT9–AT12), against a real control plane.
 *
 * A node on an agent engine whose rendered input values are over
 * `INPUT_VALUES_CAP_BYTES` used to open its session anyway, on a prompt cut at
 * the cap. Since t1905 the dispatch refuses before anything exists: no worktree,
 * no engine session, no session row and no input-files directory, and the job
 * is blocked with the closed-list code `input_values_too_large` and its data.
 *
 * One control plane for the whole file, the way `input-file-dispatch.test.ts`
 * boots it. The engine is a stub adapter that records `startSession`, and the
 * worktree manager records `acquire`, so "nothing was opened" is a count.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { bootCore, resolvePins } from '@cartografo/test-support';

import { ControlPlaneClientError } from '../../src/controller/control-plane-client.ts';
import type { ControlPlaneCall } from '../../src/dispatch/control-plane-client.ts';
import { createClaudeCodeDispatch } from '../../src/dispatch/dispatch.ts';
import { handlePreSessionFailure, PreSessionFailureTracker } from '../../src/dispatch/pre-session-retry.ts';
import * as inputValues from '../../src/dispatch/render-input-values.ts';
import type { WorktreeManager } from '../../src/dispatch/session-worktree.ts';
import type { EngineAdapter, SessionSpec } from '../../src/engine/types.ts';

const PACKAGE_ROOT = path.resolve(import.meta.dirname, '..', '..');
const NODE_ID = 'implementar';
const CAP = 65_536;

interface Work {
  id: number;
  current_node_id: string;
  blocked: boolean;
  block_reason: string | null;
  block_code: string | null;
  block_data: Record<string, unknown> | null;
}

interface EventRow {
  type: string;
  data: Record<string, unknown>;
}

async function api<T>(
  baseUrl: string,
  token: string,
  method: string,
  route: string,
  body?: unknown,
  expected = 200,
): Promise<T> {
  const response = await fetch(`${baseUrl}${route}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  assert.equal(response.status, expected, `${method} ${route} answered ${String(response.status)}: ${text}`);
  return (text === '' ? undefined : JSON.parse(text)) as T;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (typeof value === 'object' && value !== null) {
    const source = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(source).sort().map((key) => [key, canonical(source[key])]));
  }
  return value;
}

/** The registry recomputes this pin at `POST /v1/skills` (D4). */
function manifestHash(manifest: Record<string, unknown>): string {
  const subset = {
    instructions: manifest.instructions,
    input: manifest.input,
    output: manifest.output,
    checks: manifest.checks,
    permissions: manifest.permissions,
    budgets: manifest.budgets,
    command: manifest.command,
  };
  return `sha256:${createHash('sha256').update(JSON.stringify(canonical(subset)), 'utf8').digest('hex')}`;
}

function fixture(file: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path.join(PACKAGE_ROOT, 'test', 'fixtures', file), 'utf8')) as Record<string, unknown>;
}

/** An agent skill whose declared input selects `dossier` and nothing else. */
function collectSkill(): Record<string, unknown> {
  const skill: Record<string, unknown> = {
    ...fixture('skill-do-crossing.json'),
    id: 't1905-collect',
    description: 'Reads the dossier the previous node collected.',
    input: { type: 'object', properties: { dossier: {} } },
    instructions: '# Read the dossier\n\nRead the dossier below and write what you found.',
  };
  skill.hash = manifestHash(skill);
  return skill;
}

function graphFor(className: string, skill: Record<string, unknown>): Record<string, unknown> {
  const document = fixture('graph-traversal.json');
  const nodes = (document.nodes as Array<Record<string, unknown>>).map((node) =>
    node.id === NODE_ID
      ? { ...node, skill_ref: { id: skill.id, version: skill.version, hash: skill.hash } }
      : node,
  );
  return { ...document, problem_class: className, nodes };
}

interface RecordingAdapter extends EngineAdapter {
  readonly started: SessionSpec[];
}

/** A `claude-code` adapter that records every start and ends `completed`. */
function recordingAdapter(): RecordingAdapter {
  const started: SessionSpec[] = [];
  return {
    started,
    engineName: 'claude-code',
    startSession: (spec, listener) => {
      started.push(spec);
      queueMicrotask(() => {
        for (const line of ['Read it.', '```resultado', JSON.stringify({ nota: 'read' }), '```']) {
          listener.onOutput(line);
        }
        listener.onFinished('completed', 0);
      });
      return Promise.resolve('stub-session');
    },
    getStatus: () => Promise.resolve('completed'),
    cancel: () => Promise.resolve(),
    capabilities: () => ({}),
    verifyCli: () => Promise.resolve({ available: true, version: 'stub', authenticated: true }),
  } as RecordingAdapter;
}

interface RecordingWorktrees extends WorktreeManager {
  readonly acquisitions: number[];
}

function recordingWorktrees(dir: string): RecordingWorktrees {
  const acquisitions: number[] = [];
  return {
    acquisitions,
    acquire: (jobId) => {
      acquisitions.push(jobId);
      mkdirSync(dir, { recursive: true });
      return Promise.resolve({ path: dir, branch: `ticket-${String(jobId)}` });
    },
    release: (_worktree, outcome) => Promise.resolve({ kept: outcome.keep }),
  };
}

/** A string that makes `{ dossier }` measure exactly `bytes` once fenced. */
function dossierOf(bytes: number): string {
  const overhead = Buffer.byteLength(JSON.stringify({ dossier: '' }, null, 2), 'utf8');
  return 'd'.repeat(bytes - overhead);
}

const OVER_CAP = { dossier: 'd'.repeat(80_000) };

test('t1905 — an over-cap input is refused before the session, through a real dispatch', async (parent) => {
  const { url: baseUrl, token: bootToken } = await bootCore(parent);
  const token = bootToken ?? '';
  let sequence = 19050;

  const skill = collectSkill();
  await api(baseUrl, token, 'POST', '/v1/skills', fixture('skill-do-crossing.json'), 201);
  await api(baseUrl, token, 'POST', '/v1/skills', fixture('skill-check-crossing.json'), 201);
  await api(baseUrl, token, 'POST', '/v1/skills', skill, 201);

  const area = mkdtempSync(path.join(tmpdir(), 'cartografo-t1905-'));
  parent.after(() => {
    rmSync(area, { recursive: true, force: true });
  });

  async function newJob(): Promise<Work> {
    sequence += 1;
    const document = graphFor(`t1905-${String(sequence)}`, skill);
    await resolvePins(baseUrl, token, document);
    const registered = await api<{ graph_version: { id: string } }>(baseUrl, token, 'POST', '/v1/graphs', document, 201);
    return await api<Work>(
      baseUrl,
      token,
      'POST',
      '/v1/jobs',
      {
        title: `a node handed a large dossier (${String(sequence)})`,
        entry_node_id: NODE_ID,
        execution_id: sequence,
        graph_version_id: registered.graph_version.id,
      },
      201,
    );
  }

  interface Harness {
    adapter: RecordingAdapter;
    worktrees: RecordingWorktrees;
    inputFilesRoot: string;
    dispatch: (jobId: number) => Promise<{ blocked: boolean; reason?: string }>;
  }

  function harness(input: Record<string, unknown>, doFetch?: typeof fetch): Harness {
    sequence += 1;
    const adapter = recordingAdapter();
    const worktrees = recordingWorktrees(path.join(area, `tree-${String(sequence)}`));
    const inputFilesRoot = path.join(area, `input-files-${String(sequence)}`);
    const dispatch = createClaudeCodeDispatch({
      urlBase: baseUrl,
      token,
      engines: { 'claude-code': { adapter, decodeSessionText: (lines) => lines.join('\n') } },
      worktrees,
      timeoutSeconds: 60,
      resolveInput: () => Promise.resolve(input),
      inputFilesRoot,
      ...(doFetch === undefined ? {} : { doFetch }),
    }) as (jobId: number) => Promise<{ blocked: boolean; reason?: string }>;
    return { adapter, worktrees, inputFilesRoot, dispatch };
  }

  const readJob = async (id: number): Promise<Work> => await api<Work>(baseUrl, token, 'GET', `/v1/jobs/${String(id)}`);
  const sessionsOf = async (id: number): Promise<unknown[]> =>
    (await api<{ sessions: unknown[] }>(baseUrl, token, 'GET', `/v1/sessions?job_id=${String(id)}`)).sessions;
  const blockEventsOf = async (id: number): Promise<EventRow[]> =>
    (await api<{ events: EventRow[] }>(baseUrl, token, 'GET', `/v1/jobs/${String(id)}/events`)).events.filter(
      (event) => event.type === 'job.blocked',
    );

  await parent.test('AT9 — the dispatch blocks with code and data, and leaves nothing behind', async () => {
    const job = await newJob();
    const run = harness(OVER_CAP);

    const outcome = await run.dispatch(job.id);

    assert.equal(outcome.blocked, true);
    assert.ok((outcome.reason ?? '').length > 0);
    assert.deepEqual(run.adapter.started, [], 'no engine session was started');
    assert.deepEqual(run.worktrees.acquisitions, [], 'no worktree was acquired');
    assert.deepEqual(await sessionsOf(job.id), [], 'no POST /v1/sessions happened');
    assert.equal(existsSync(run.inputFilesRoot), false, 'no input-files directory was created');

    const read = await readJob(job.id);
    assert.equal(read.blocked, true);
    assert.equal(read.block_code, 'input_values_too_large');
    const data = read.block_data ?? {};
    assert.equal(data.node_id, NODE_ID);
    assert.equal(data.skill_id, skill.id);
    assert.ok(typeof data.measured_bytes === 'number' && data.measured_bytes > CAP, String(data.measured_bytes));
    assert.equal(data.cap_bytes, CAP);
    const largest = data.largest_keys as Array<{ key: string; bytes: number }>;
    assert.equal(largest[0]?.key, 'dossier');
    for (const fact of [NODE_ID, String(skill.id), 'dossier']) {
      assert.ok((read.block_reason ?? '').includes(fact), `the reason names ${fact}: ${String(read.block_reason)}`);
    }

    const [event] = await blockEventsOf(job.id);
    assert.ok(event !== undefined, 'a job.blocked event was written');
    assert.equal(event.data.code, 'input_values_too_large');
    assert.deepEqual(event.data.data, read.block_data);
  });

  await parent.test('AT10 — exactly at the cap opens the session, with the whole value in the prompt', async () => {
    const job = await newJob();
    const dossier = dossierOf(CAP);
    assert.equal(Buffer.byteLength(JSON.stringify({ dossier }, null, 2), 'utf8'), CAP);
    const run = harness({ dossier });

    await run.dispatch(job.id);

    assert.equal(run.adapter.started.length, 1, 'the session was opened');
    const [spec] = run.adapter.started;
    assert.ok(spec !== undefined);
    const text = `${spec.instructions}\n${spec.prompt}`;
    assert.ok(text.includes(dossier), 'the whole value reached the prompt');
    assert.ok(!text.includes('Cut at the prompt limit'), 'and nothing says it was cut');
  });

  await parent.test('AT11 — unblocked with the same input, it blocks again with the same data', async () => {
    const job = await newJob();
    const run = harness(OVER_CAP);

    assert.equal((await run.dispatch(job.id)).blocked, true);
    const first = await readJob(job.id);

    await api(baseUrl, token, 'POST', `/v1/jobs/${String(job.id)}/unblocks`, { reason: 'try again' });
    assert.equal((await readJob(job.id)).blocked, false);

    assert.equal((await run.dispatch(job.id)).blocked, true);
    const second = await readJob(job.id);
    assert.equal(second.block_code, 'input_values_too_large');
    assert.deepEqual(second.block_data, first.block_data, 'the same input measures the same');
    assert.deepEqual(run.adapter.started, [], 'no session on either attempt');
    assert.deepEqual(run.worktrees.acquisitions, []);
  });

  await parent.test('AT11 — repeated refusals never count toward the retry ceiling', async () => {
    const codes: unknown[] = [];
    const call: ControlPlaneCall = <T>(route: string, method: string, body?: unknown): Promise<T> => {
      assert.equal(method, 'POST');
      assert.ok(route.endsWith('/blocks'), route);
      codes.push((body as { code?: unknown }).code);
      return Promise.resolve(undefined as T);
    };
    const tracker = new PreSessionFailureTracker();
    const job = { id: 77, current_node_id: NODE_ID, graph_version_id: 'sha256:v1' };
    const error = new inputValues.InputValuesTooLargeError({
      nodeId: NODE_ID,
      skillId: 'collect',
      measuredBytes: 80_013,
      largestKeys: [{ key: 'dossier', bytes: 80_002 }],
    });

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const reason = await handlePreSessionFailure(error, job, call, tracker, 1);
      assert.ok(reason !== null, 'every attempt is blocked');
    }
    assert.deepEqual(codes, ['input_values_too_large', 'input_values_too_large', 'input_values_too_large']);
  });

  await parent.test('AT12 — a refused block post is not swallowed', async () => {
    const refused = new ControlPlaneClientError('POST /blocks answered 503', 503, { error: 'unavailable' });
    const call: ControlPlaneCall = <T>(): Promise<T> => Promise.reject(refused);
    const error = new inputValues.InputValuesTooLargeError({
      nodeId: NODE_ID,
      skillId: 'collect',
      measuredBytes: 80_013,
      largestKeys: [{ key: 'dossier', bytes: 80_002 }],
    });

    await assert.rejects(
      () =>
        handlePreSessionFailure(
          error,
          { id: 78, current_node_id: NODE_ID, graph_version_id: 'sha256:v1' },
          call,
          new PreSessionFailureTracker(),
          1,
        ),
      (thrown: unknown) => thrown === refused,
    );
  });

  await parent.test('AT12 — through the dispatch, a refused block post rejects and opens nothing', async () => {
    const job = await newJob();
    const doFetch: typeof fetch = (input, init) => {
      const method = init?.method ?? 'GET';
      if (method === 'POST' && /\/v1\/jobs\/\d+\/blocks$/.test(String(input))) {
        return Promise.resolve(
          new Response(JSON.stringify({ error: 'unavailable' }), {
            status: 503,
            headers: { 'content-type': 'application/json' },
          }),
        );
      }
      return fetch(input, init);
    };
    const run = harness(OVER_CAP, doFetch);

    await assert.rejects(() => run.dispatch(job.id));

    assert.deepEqual(run.adapter.started, [], 'no engine session was started');
    assert.deepEqual(run.worktrees.acquisitions, [], 'no worktree was acquired');
    assert.deepEqual(await sessionsOf(job.id), []);
    assert.equal((await readJob(job.id)).blocked, false, 'the job is still unblocked');
  });
});
