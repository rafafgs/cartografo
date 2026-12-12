/**
 * End-to-end test: a session of the second project is told what it already asked
 * (t1961, AT6).
 *
 * The project-1 version is t106 in `dispatch.test.ts`: a question, an answer, a
 * re-dispatch, and the prompt read back from the fake engine's record. This one
 * runs the same cycle in project 2 against a real control plane, which is where
 * the bug lived: the dispatch read the answered questions in NO project, the
 * server read that as project 1, and the block never reached the prompt.
 *
 * English per D18.
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { bootCore } from '@cartografo/test-support';

import { Controller } from '../../src/controller/controller.ts';
import { ControlPlaneClient } from '../../src/controller/control-plane-client.ts';
import { createClaudeCodeDispatch } from '../../src/dispatch/dispatch.ts';
import { decodeClaudeCodeSessionText } from '../../src/dispatch/session-text.ts';
import { ClaudeCodeAdapter } from '../../src/engine/claude-code-adapter.ts';
import { buildCommand } from '../../src/engine/command.ts';
import { authorizeGlobalFetch } from '../authorized-fetch.ts';

const FAKE_ENGINE = fileURLToPath(new URL('../fixtures/fake-engine.mjs', import.meta.url));
const HEADING = '## What you already asked, and what came back';

interface Question {
  id: number;
  job_id: number;
  question: string;
}

interface TestHook {
  after: (fn: () => void | Promise<void>) => void;
}

async function api<T>(
  baseUrl: string,
  method: string,
  route: string,
  body?: unknown,
  expected = 200,
): Promise<T> {
  const response = await fetch(`${baseUrl}${route}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  assert.equal(response.status, expected, `${method} ${route} answered ${String(response.status)}: ${text}`);
  return (text === '' ? undefined : JSON.parse(text)) as T;
}

function asking(question: string): string {
  return JSON.stringify([
    { stream: 'stdout', text: 'One thing the ticket does not settle, so I am asking:' },
    { stream: 'stdout', text: '```input-request' },
    {
      stream: 'stdout',
      text: JSON.stringify({
        question,
        context: 'the numbering space is shared',
        options: ['Renumber', 'Keep'],
        recommendation: 'Keep',
        default: 'Keep',
      }),
    },
    { stream: 'stdout', text: '```' },
  ]);
}

const QUIET = JSON.stringify([
  { stream: 'stdout', text: 'The answer was already in the prompt; I went with it.' },
]);

/** One dispatch of the fake engine, recording the argv it was handed. */
function dispatchFor(
  baseUrl: string,
  projectId: number,
  workDir: string,
  lines: string,
  record: string,
) {
  const adapter = new ClaudeCodeAdapter({
    commandBuilder: (spec) => ({
      command: process.execPath,
      args: [FAKE_ENGINE, ...buildCommand(spec).args],
    }),
    graceMs: 300,
  });
  return createClaudeCodeDispatch({
    urlBase: baseUrl,
    projectId,
    engines: { 'claude-code': { adapter, decodeSessionText: decodeClaudeCodeSessionText } },
    worktrees: {
      acquire: (jobId: number) => {
        mkdirSync(workDir, { recursive: true });
        return Promise.resolve({ path: workDir, branch: `ticket-${String(jobId)}` });
      },
      release: () => Promise.resolve({ kept: false }),
    },
    timeoutSeconds: 60,
    envOverrides: { FAKE_ENGINE_RECORD: record, FAKE_ENGINE_LINES: lines },
  } as Parameters<typeof createClaudeCodeDispatch>[0]);
}

function controllerFor(client: ControlPlaneClient, projectId: number, dispatch: ReturnType<typeof dispatchFor>) {
  return new Controller({
    client,
    runnerId: 'runner-t1961',
    projectId,
    runnerCap: 1,
    projectCap: 4,
    ttlSeconds: 30,
    dispatch: async (jobId) => dispatch(jobId),
  });
}

function promptOf(record: string): string {
  const argv = (JSON.parse(readFileSync(record, 'utf8')) as { argv: string[] }).argv;
  return argv[argv.length - 1] ?? '';
}

/**
 * Runs the cycle in one project: a job asks, a person answers, the job is a
 * candidate again. Returns what the second session was told.
 */
async function cycle(
  t: TestHook,
  baseUrl: string,
  client: ControlPlaneClient,
  projectId: number,
  questionText: string,
  answerText: string,
  executionId: number,
): Promise<{ jobId: number; question: Question; secondPrompt: string; workDir: string }> {
  const workDir = mkdtempSync(path.join(tmpdir(), `cartografo-t1961-p${String(projectId)}-`));
  t.after(() => rmSync(workDir, { recursive: true, force: true }));
  const scope = `project_id=${String(projectId)}`;

  const job = await api<{ id: number }>(
    baseUrl,
    'POST',
    '/v1/jobs',
    {
      title: `a job of project ${String(projectId)}`,
      project_id: projectId,
      entry_node_id: 'implementar',
      execution_id: executionId,
    },
    201,
  );

  const asks = controllerFor(
    client,
    projectId,
    dispatchFor(baseUrl, projectId, workDir, asking(questionText), path.join(workDir, 'first.json')),
  );
  const first = await asks.tick();
  assert.ok(first !== null && first.jobId === job.id, 'the job was dispatched and asked');

  const pending = await api<{ input_requests: Question[] }>(
    baseUrl,
    'GET',
    `/v1/input-requests?status=pending&job_id=${String(job.id)}&${scope}`,
  );
  assert.equal(pending.input_requests.length, 1);
  const question = pending.input_requests[0] as Question;

  await api(baseUrl, 'PATCH', `/v1/input-requests/${String(question.id)}/answer?${scope}`, {
    answer: answerText,
    answered_by: 'rafael',
    project_id: projectId,
  });

  const record = path.join(workDir, 'second.json');
  const knows = controllerFor(client, projectId, dispatchFor(baseUrl, projectId, workDir, QUIET, record));
  const second = await knows.tick();
  assert.ok(second !== null && second.jobId === job.id, 'the answered job is a candidate again');

  return { jobId: job.id, question, secondPrompt: promptOf(record), workDir };
}

test('t1961 AT6 — a session of project 2 is told what it asked, and nothing of project 3', async (t) => {
  const { url, token } = await bootCore(t);
  authorizeGlobalFetch(t, { baseUrl: url, token });

  const second = (await api<{ id: number }>(url, 'POST', '/v1/projects', { name: 'second' }, 201)).id;
  const third = (await api<{ id: number }>(url, 'POST', '/v1/projects', { name: 'third' }, 201)).id;
  assert.deepEqual([second, third], [2, 3]);

  const client = new ControlPlaneClient({ urlBase: url });
  await client.registerRunner('runner-t1961', 'the one that dispatches for real');

  // Project 3 answers a question of its own first; project 2 must never see it.
  const other = await cycle(
    t, url, client, third,
    'Which of the third project’s tables is renamed?',
    'The one called third_table', 31,
  );
  assert.ok(other.secondPrompt.includes(HEADING), 'control: project 3 is told its own');

  const mine = await cycle(
    t, url, client, second,
    'Renumber the migration to 0003?',
    'Keep 0002 and renumber only at the merge', 21,
  );
  assert.ok(mine.secondPrompt.includes(HEADING), `the heading is missing:\n${mine.secondPrompt}`);
  assert.ok(mine.secondPrompt.includes('Renumber the migration to 0003?'));
  assert.ok(mine.secondPrompt.includes('Keep 0002 and renumber only at the merge'));
  assert.equal(mine.secondPrompt.includes('third_table'), false, 'project 3 stays in project 3');
  assert.equal(mine.secondPrompt.includes('third project'), false);

  // Knowing the answer, the second session asked nothing new.
  const asked = await api<{ input_requests: Question[] }>(
    url, 'GET', `/v1/input-requests?project_id=${String(second)}`,
  );
  assert.equal(asked.input_requests.length, 1);

  // A runner restart: a dispatch built from scratch gets the same block.
  const record = path.join(mine.workDir, 'restart.json');
  const restarted = controllerFor(
    client, second, dispatchFor(url, second, mine.workDir, QUIET, record),
  );
  const again = await restarted.tick();
  assert.ok(again !== null && again.jobId === mine.jobId, 'the same job is dispatched again');
  assert.equal(promptOf(record), mine.secondPrompt, 'the prompt is rebuilt from the log, the same');
});

test('t1961 AT6 — the same flow in project 1 passes unchanged (control)', async (t) => {
  const { url, token } = await bootCore(t);
  authorizeGlobalFetch(t, { baseUrl: url, token });

  const client = new ControlPlaneClient({ urlBase: url });
  await client.registerRunner('runner-t1961', 'the one that dispatches for real');

  const mine = await cycle(
    t, url, client, 1,
    'Renumber the migration to 0003?',
    'Keep 0002 and renumber only at the merge', 11,
  );
  assert.ok(mine.secondPrompt.includes(HEADING));
  assert.ok(mine.secondPrompt.includes('Renumber the migration to 0003?'));
  assert.ok(mine.secondPrompt.includes('Keep 0002 and renumber only at the merge'));
});
