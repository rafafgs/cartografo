/**
 * Acceptance tests for the report that is not valid JSON, end to end (t1580,
 * AT7–AT11).
 *
 * The incident (data-engineering-factory#66): an `objectify` session completed
 * and printed its whole entry, with one comma missing. The runner read "no
 * report", the control plane refused the empty object against the pinned
 * skill's schema, and the job blocked on the first occurrence with a reason that
 * sent the operator to the node's contract. Since t1580 such a session is a
 * failed attempt of its node: closed `failed` with `failure_kind:
 * "invalid_report"`, retried on the next tick, and blocked by the control
 * plane's streak cap only when the attempts run out.
 *
 * Against a real control plane, booted once for the file. The engine is a stub
 * adapter that prints the lines each case hands it, and every request the
 * dispatch makes goes through a recording `fetch`, so what is asserted about the
 * runner's writes is exactly what it sent.
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { bootCore, resolvePins } from '@cartografo/test-support';

import { createClaudeCodeDispatch, DispatchError } from '../../src/dispatch/dispatch.ts';
import { decodeShellSessionText } from '../../src/dispatch/session-text.ts';
import type { WorktreeManager } from '../../src/dispatch/session-worktree.ts';
import type { EngineAdapter } from '../../src/engine/types.ts';

const FIXTURES = path.resolve(import.meta.dirname, '..', 'fixtures');

interface Work {
  id: number;
  current_node_id: string;
  blocked: boolean;
  block_reason: string | null;
  completed: boolean;
}

interface SessionRow {
  id: number;
  status: string;
}

interface EventRow {
  type: string;
  data: Record<string, unknown>;
}

/** One call the dispatch made, as the recording `fetch` saw it. */
interface Traced {
  method: string;
  route: string;
  body: unknown;
}

function fixtureJson(name: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path.join(FIXTURES, name), 'utf8')) as Record<string, unknown>;
}

/** A session that closes with `body` inside its `resultado` fence. */
function linesWith(body: string): string[] {
  return ['I read the request and produced the entry.', '```resultado', body, '```'];
}

/** A session that reports `report`, valid JSON. */
function reporting(report: Record<string, unknown>): string[] {
  return linesWith(JSON.stringify(report));
}

/** The issue's shape: the whole report, one comma missing. */
const MALFORMED = linesWith('{"nota": "the twin was read"\n "part": {"id": 7}}');

/** An adapter that ends `completed` after printing whatever `next()` hands it. */
function stubAdapter(next: () => string[]): EngineAdapter {
  return {
    engineName: 'claude-code',
    startSession: (_spec, listener) => {
      const lines = next();
      queueMicrotask(() => {
        for (const line of lines) listener.onOutput(line);
        listener.onFinished('completed', 0);
      });
      return Promise.resolve('stub-session');
    },
    getStatus: () => Promise.resolve('completed'),
    cancel: () => Promise.resolve(),
    capabilities: () => ({}),
    verifyCli: () => Promise.resolve({ available: true, version: 'stub', authenticated: true }),
  } as EngineAdapter;
}

/** A worktree manager handing out one scratch directory and recording every release. */
function recordingWorktrees(dir: string, releases: boolean[]): WorktreeManager {
  return {
    acquire: (jobId) => {
      mkdirSync(dir, { recursive: true });
      return Promise.resolve({ path: dir, branch: `ticket-${String(jobId)}` });
    },
    release: (_worktree, outcome) => {
      releases.push(outcome.keep);
      return Promise.resolve({ kept: outcome.keep });
    },
  };
}

/** A `fetch` that records every request and hands it to the real control plane. */
function tracing(baseUrl: string): { doFetch: typeof fetch; calls: Traced[] } {
  const calls: Traced[] = [];
  const doFetch: typeof fetch = (input, init) => {
    const raw = init?.body;
    calls.push({
      method: init?.method ?? 'GET',
      route: String(input).slice(baseUrl.length),
      body: typeof raw === 'string' ? (JSON.parse(raw) as unknown) : undefined,
    });
    return fetch(input, init);
  };
  return { doFetch, calls };
}

function finishes(calls: Traced[]): Array<Record<string, unknown>> {
  return calls
    .filter((call) => call.method === 'PATCH' && /^\/v1\/sessions\/\d+\/finish$/.test(call.route))
    .map((call) => call.body as Record<string, unknown>);
}

/** The writes a reclassified session must never make. */
function forbiddenWrites(calls: Traced[]): Traced[] {
  return calls.filter(
    (call) =>
      call.method === 'POST' &&
      (/\/blocks$/.test(call.route) ||
        /\/transitions$/.test(call.route) ||
        call.route === '/v1/input-requests'),
  );
}

test('t1580 — a report that is not valid JSON is a failed attempt, retried under the cap', async (parent) => {
  const { url: baseUrl, token } = await bootCore(parent);
  let sequence = 15800;

  const area = mkdtempSync(path.join(tmpdir(), 'cartografo-t1580-'));
  parent.after(() => {
    rmSync(area, { recursive: true, force: true });
  });

  async function api<T>(method: string, route: string, body?: unknown, expected = 200): Promise<T> {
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

  // The real `do-crossing` manifest, so `implementar` and `publicar` pin a skill
  // whose `output` requires `nota` — the schema a refused report is held to.
  await api('POST', '/v1/skills', fixtureJson('skill-do-crossing.json'), 201);

  /** A job on `entry`, on a graph of its own. */
  async function jobOn(entry: string): Promise<Work> {
    sequence += 1;
    const document = { ...fixtureJson('graph-traversal.json'), problem_class: `t1580-${String(sequence)}` };
    await resolvePins(baseUrl, token, document);
    const registered = await api<{ graph_version: { id: string } }>('POST', '/v1/graphs', document, 201);
    return await api<Work>(
      'POST',
      '/v1/jobs',
      {
        title: `a job whose report may not parse (${String(sequence)})`,
        entry_node_id: entry,
        execution_id: sequence,
        graph_version_id: registered.graph_version.id,
      },
      201,
    );
  }

  /** One dispatcher over a queue of session texts, with its trace and releases. */
  function bench(queue: string[][]) {
    const { doFetch, calls } = tracing(baseUrl);
    const releases: boolean[] = [];
    const dispatch = createClaudeCodeDispatch({
      urlBase: baseUrl,
      token,
      doFetch,
      engines: {
        'claude-code': {
          adapter: stubAdapter(() => {
            const next = queue.shift();
            assert.ok(next !== undefined, 'a session was opened that the case did not plan');
            return next;
          }),
          decodeSessionText: decodeShellSessionText,
        },
      },
      worktrees: recordingWorktrees(path.join(area, `tree-${String(sequence)}`), releases),
      resolveInput: () => Promise.resolve({ pedido: 'read the twin', producao: { nota: 'read' } }),
      timeoutSeconds: 60,
    });
    return { dispatch, calls, releases };
  }

  const jobNow = async (id: number): Promise<Work> => await api<Work>('GET', `/v1/jobs/${String(id)}`);

  const sessionsOf = async (id: number): Promise<SessionRow[]> =>
    (await api<{ sessions: SessionRow[] }>('GET', `/v1/sessions?job_id=${String(id)}`)).sessions;

  const eventsOf = async (id: number): Promise<EventRow[]> =>
    (await api<{ events: EventRow[] }>('GET', `/v1/jobs/${String(id)}/events`)).events;

  const pendingQuestionsOf = async (id: number): Promise<unknown[]> =>
    (
      await api<{ input_requests: Array<{ job_id: number }> }>('GET', '/v1/input-requests?status=pending')
    ).input_requests.filter((question) => question.job_id === id);

  /** Dispatches once and expects the invalid-report `DispatchError`. */
  async function rejectsAsInvalidReport(dispatch: (jobId: number) => Promise<unknown>, jobId: number) {
    await assert.rejects(dispatch(jobId), (error: unknown) => {
      assert.ok(error instanceof DispatchError, `expected DispatchError, got: ${String(error)}`);
      assert.equal(error.status, 'failed');
      assert.match(error.message, /not valid JSON/, error.message);
      return true;
    });
  }

  const queue: string[][] = [];
  const shared = bench(queue);
  const issueJob = await jobOn('implementar');

  await parent.test('AT7 — the issue’s case: one failed closure, no write on top, the job stays put', async () => {
    queue.push(MALFORMED);
    await rejectsAsInvalidReport(shared.dispatch, issueJob.id);

    const closed = finishes(shared.calls);
    assert.equal(closed.length, 1, 'exactly one /finish');
    assert.equal(closed[0].status, 'failed');
    assert.equal(closed[0].failure_kind, 'invalid_report');
    assert.ok(typeof closed[0].error === 'string' && closed[0].error.length > 0, 'the parse error rides with it');
    assert.equal(closed[0].exit_code, 0, 'the exit code is the engine’s');
    assert.equal(closed[0].transcript, MALFORMED.join('\n'), 'the transcript is sent');
    assert.ok(!('output' in closed[0]), 'no output');
    assert.ok(!('pending_artifacts' in closed[0]), 'no pending artifacts');

    assert.deepEqual(forbiddenWrites(shared.calls), [], 'no block, transition or question');
    assert.deepEqual(shared.releases, [true], 'the tree was released with keep: true');

    const job = await jobNow(issueJob.id);
    assert.equal(job.current_node_id, 'implementar');
    assert.equal(job.blocked, false, 'below the cap the job stays a candidate');

    const [session] = await sessionsOf(issueJob.id);
    assert.equal(session.status, 'failed');
  });

  await parent.test('AT8 — the next attempts carry the job to the end, with no block', async () => {
    queue.push(reporting({ nota: 'the twin was read' }));
    assert.deepEqual(await shared.dispatch(issueJob.id), { blocked: false });
    assert.equal((await jobNow(issueJob.id)).current_node_id, 'conferir');

    queue.push(reporting({ resultado: 'aprovado', outcome: 'aprovado', evidencia: 'read saida.md' }));
    assert.deepEqual(await shared.dispatch(issueJob.id), { blocked: false });
    assert.equal((await jobNow(issueJob.id)).current_node_id, 'publicar');

    queue.push(reporting({ nota: 'published' }));
    assert.deepEqual(await shared.dispatch(issueJob.id), { blocked: false });

    const job = await jobNow(issueJob.id);
    assert.equal(job.completed, true);
    assert.equal(job.blocked, false);
    assert.ok(
      !(await eventsOf(issueJob.id)).some((event) => event.type === 'job.blocked'),
      'no job.blocked event on the whole walk',
    );
  });

  await parent.test('AT9 — three malformed sessions in a row: the control plane blocks once, on the third', async () => {
    const job = await jobOn('implementar');
    const { dispatch, calls } = bench([MALFORMED, MALFORMED, MALFORMED]);

    await rejectsAsInvalidReport(dispatch, job.id);
    assert.equal((await jobNow(job.id)).blocked, false, 'one is not the cap');
    await rejectsAsInvalidReport(dispatch, job.id);
    assert.equal((await jobNow(job.id)).blocked, false, 'neither is two');
    await rejectsAsInvalidReport(dispatch, job.id);

    const blocked = await jobNow(job.id);
    assert.equal(blocked.blocked, true, 'the third reached the cap');
    assert.equal(blocked.current_node_id, 'implementar');
    const reason = blocked.block_reason ?? '';
    assert.ok(reason.includes('was not valid JSON'), reason);
    const closed = finishes(calls);
    assert.equal(closed.length, 3);
    assert.ok(reason.includes(String(closed[2].error)), `the parse message is quoted: ${reason}`);
    assert.ok(reason.includes('Running the node again is the remedy'), reason);
    assert.doesNotMatch(reason, /contract/, reason);
    assert.doesNotMatch(reason, /REFUSED/, reason);

    const blocks = (await eventsOf(job.id)).filter((event) => event.type === 'job.blocked');
    assert.equal(blocks.length, 1, 'blocked once');
    assert.deepEqual(forbiddenWrites(calls), [], 'the runner posted no block of its own');
  });

  await parent.test('AT10 — a gate with two exits and a malformed block raises no question', async () => {
    const job = await jobOn('conferir');
    const { dispatch, calls } = bench([linesWith('{"resultado": "aprovado"\n "evidencia": "read it"}')]);

    await rejectsAsInvalidReport(dispatch, job.id);

    assert.deepEqual(forbiddenWrites(calls), [], 'no routing question, no block');
    assert.deepEqual(await pendingQuestionsOf(job.id), []);
    const now = await jobNow(job.id);
    assert.equal(now.current_node_id, 'conferir');
    assert.equal(now.blocked, false);
  });

  await parent.test('AT11 — valid JSON that fails the pinned schema still blocks on the first dispatch', async () => {
    const job = await jobOn('implementar');
    const { dispatch } = bench([reporting({ summary: 'no nota here' })]);

    const outcome = await dispatch(job.id);
    assert.deepEqual(outcome, { blocked: false });

    const now = await jobNow(job.id);
    assert.equal(now.blocked, true);
    const reason = now.block_reason ?? '';
    assert.ok(reason.includes('REFUSED its report'), reason);
    assert.ok(reason.includes('review the contract of the node'), reason);

    const [session] = await sessionsOf(job.id);
    assert.equal(session.status, 'completed');
  });
});
