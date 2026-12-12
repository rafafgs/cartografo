/**
 * Acceptance tests for the answered-questions read being scoped (t1961, AT1-AT3).
 *
 * `buildSessionSpec` read the timeline in the dispatch's project and the
 * answered questions in NO project, which the server reads as project 1. A
 * session of project 2 to 5 was handed project 1's answers, filtered by the job
 * id of another project, so the list was empty and the prompt carried no block.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ControlPlaneClientError,
} from '../../src/controller/control-plane-client.ts';
import type { ControlPlaneCall } from '../../src/dispatch/control-plane-client.ts';
import type { Job } from '../../src/dispatch/options.ts';
import { buildSessionSpec } from '../../src/dispatch/session-spec.ts';

const HEADING = '## What you already asked, and what came back';

const JOB: Job = {
  id: 77,
  title: 'a job of the second project',
  current_node_id: 'draft',
  blocked: false,
  execution_id: 5,
};

const CONFIG = {
  workingDir: '/tmp/worktree',
  instructions: 'Write the note.',
  timeoutSeconds: 600,
  silenceSeconds: 120,
};

const QUESTION = {
  id: 9,
  job_id: JOB.id,
  question: 'Renumber the migration to 0003?',
  status: 'answered',
  answer: 'Keep 0002 and renumber only at the merge',
  answered_by: 'rafael',
  source: 'user',
  options: null,
};

/** The question's own project: the fake server answers it nowhere else. */
const QUESTION_PROJECT = 2;

interface Recorded {
  method: string;
  route: string;
}

/** A partitioned server: an absent `project_id` is project 1, like the real one. */
function partitioned(recorded: Recorded[]): ControlPlaneCall {
  return (<T>(route: string, method: string): Promise<T> => {
    recorded.push({ method, route });
    const url = new URL(route, 'http://control-plane.test');
    const project = Number(url.searchParams.get('project_id') ?? '1');
    if (url.pathname === `/v1/jobs/${JOB.id}/events`) {
      const events =
        project === QUESTION_PROJECT
          ? [
              {
                id: 1,
                type: 'input_request.created',
                entity: { type: 'input_request', id: QUESTION.id },
                data: { job_id: JOB.id },
              },
            ]
          : [];
      return Promise.resolve({ events } as T);
    }
    if (url.pathname === '/v1/input-requests') {
      return Promise.resolve({
        input_requests: project === QUESTION_PROJECT ? [QUESTION] : [],
      } as T);
    }
    return Promise.reject(new Error(`unexpected ${method} ${route}`));
  }) as ControlPlaneCall;
}

test('t1961 AT1 — every read of the spec carries the dispatch project, and the answered read is narrowed to the job', async () => {
  const recorded: Recorded[] = [];
  await buildSessionSpec(partitioned(recorded), JOB, null, { ...CONFIG, projectId: 2 });

  assert.ok(recorded.length >= 2, 'the builder reads the timeline and the answered questions');
  for (const { method, route } of recorded) {
    if (method !== 'GET') continue;
    assert.equal(
      new URL(route, 'http://x.test').searchParams.get('project_id'),
      '2',
      `${method} ${route} has to carry project_id=2`,
    );
  }

  const answered = recorded.find((entry) => entry.route.includes('/v1/input-requests'));
  assert.ok(answered !== undefined, 'the answered questions were read');
  const url = new URL(answered.route, 'http://x.test');
  assert.equal(url.pathname, '/v1/input-requests');
  assert.equal(url.searchParams.get('status'), 'answered');
  assert.equal(url.searchParams.get('job_id'), String(JOB.id));
  assert.equal(url.searchParams.get('project_id'), '2');
});

test('t1961 AT1 — with no project the reads add none (the legacy wiring is unchanged)', async () => {
  const recorded: Recorded[] = [];
  await buildSessionSpec(partitioned(recorded), JOB, null, CONFIG);

  for (const { route } of recorded) {
    assert.equal(route.includes('project_id'), false, `${route} must not gain a project`);
  }
});

test('t1961 AT2 — a job of project 2 gets the block of what it already asked', async () => {
  const scoped = await buildSessionSpec(partitioned([]), JOB, null, { ...CONFIG, projectId: 2 });
  assert.ok(scoped.prompt.includes(HEADING), `the heading is missing:\n${scoped.prompt}`);
  assert.ok(scoped.prompt.includes(QUESTION.question));
  assert.ok(scoped.prompt.includes(QUESTION.answer));

  // What the code did before this ticket: the timeline in project 2, the answers
  // in the server's default. The same fake gives no block, which is the report.
  const unscopedAnswers: ControlPlaneCall = (<T>(route: string, method: string): Promise<T> => {
    const asked = route.startsWith('/v1/input-requests')
      ? route.replace(/[?&]project_id=\d+/, '')
      : route;
    return partitioned([])<T>(asked, method);
  }) as ControlPlaneCall;
  const forgotten = await buildSessionSpec(unscopedAnswers, JOB, null, { ...CONFIG, projectId: 2 });
  assert.equal(forgotten.prompt.includes(HEADING), false, 'the fake really partitions the answers');
});

test('t1961 AT3 — a refused answered read is not turned into a prompt with no block', async () => {
  const refusing: ControlPlaneCall = (<T>(route: string, method: string): Promise<T> => {
    if (route.startsWith('/v1/input-requests')) {
      return Promise.reject(
        new ControlPlaneClientError(`${method} ${route} answered 404`, 404, {
          error: 'unknown_project',
        }),
      );
    }
    return Promise.resolve({ events: [] } as T);
  }) as ControlPlaneCall;

  await assert.rejects(
    buildSessionSpec(refusing, JOB, null, { ...CONFIG, projectId: 2 }),
    (error: unknown) => error instanceof ControlPlaneClientError && error.status === 404,
  );
});
