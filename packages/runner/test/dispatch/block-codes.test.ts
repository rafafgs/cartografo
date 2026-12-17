/**
 * Acceptance tests of the block code, runner half (t1716, AT13–AT22).
 *
 * Every producer of a block in this package is driven here, and every body it
 * posts has to carry a code of `RUNNER_BLOCK_CODES` and exactly the keys of
 * that code. The last tests close the list from both ends: the codes seen have
 * to be the whole list, and no new place may build the `/blocks` route.
 *
 * The cases run in file order and fill {@link seen}, which AT21 reads.
 */

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import { ControlPlaneClient, ControlPlaneClientError } from '../../src/controller/control-plane-client.ts';
import type { Job as ClientJob } from '../../src/controller/control-plane-client.ts';
import { createChildrenWatcher } from '../../src/controller/watch-children.ts';
import * as blocks from '../../src/dispatch/blocks.ts';
import { CommandLineTooLongError } from '../../src/dispatch/command-line-limit.ts';
import type { ControlPlaneCall } from '../../src/dispatch/control-plane-client.ts';
import { createClaudeCodeDispatch } from '../../src/dispatch/dispatch.ts';
import * as preSession from '../../src/dispatch/pre-session-failure.ts';
import * as inputValues from '../../src/dispatch/render-input-values.ts';
import { handlePreSessionFailure, PreSessionFailureTracker } from '../../src/dispatch/pre-session-retry.ts';
import {
  SkillNotRegisteredError,
  SkillPinMismatchError,
  UnresolvedPlaceholderError,
} from '../../src/dispatch/render-skill-instructions.ts';
import { UnknownEngineError } from '../../src/dispatch/resolve-engine.ts';
import { ExecutorEnvironmentError } from '../../src/dispatch/resolve-executor-environment.ts';
import type { WorktreeManager } from '../../src/dispatch/session-worktree.ts';
import { CAPABILITY_REFUSAL_PREFIX } from '../../src/engine/capability.ts';
import { PERMISSION_REFUSAL_PREFIX } from '../../src/engine/claude-code-adapter.ts';
import { SessionStartError, type EngineAdapter, type SessionListener } from '../../src/engine/types.ts';
import { ExternalInputResolutionError } from '../../src/mcp/resolve-external-inputs.ts';

const PACKAGE_ROOT = path.resolve(import.meta.dirname, '..', '..');
const LIST_PATH = 'src/dispatch/block-codes.ts';

const RUNNER_CODES = [
  'question_at_never_node',
  'routing_at_never_node',
  'uncommitted_work',
  'engine_refusal',
  'output_schema_refused',
  'main_line_advance_failed',
  'artifact_refused',
  'external_output_failed',
  'artifact_upload_exhausted',
  'skill_input_unresolved',
  'skill_not_registered',
  'skill_pin_mismatch',
  'engine_unknown',
  'permission_policy_refused',
  'capability_unmapped',
  'command_line_too_long',
  'input_values_too_large',
  'graph_version_missing',
  'executor_environment_failed',
  'external_input_failed',
  'pre_session_retries_exhausted',
  'subgraph_refused',
  'child_stuck',
];

/** Every code some producer posted, across the cases below. */
const seen = new Set<string>();

const spool = mkdtempSync(path.join(tmpdir(), 'cartografo-t1716-spool-'));
after(() => rmSync(spool, { recursive: true, force: true }));

interface Posted {
  reason: string;
  code: string;
  data: Record<string, unknown> | null;
}

/** Reads one posted body, holding it to the shape every runner block has. */
function posted(body: unknown): Posted {
  const block = body as Posted & { actor: unknown };
  assert.deepEqual(Object.keys(block).sort(), ['actor', 'code', 'data', 'reason']);
  assert.deepEqual(block.actor, { type: 'system', ref: 'runner' });
  assert.equal(typeof block.reason, 'string');
  assert.ok(RUNNER_CODES.includes(block.code), `not a runner code: ${String(block.code)}`);
  seen.add(block.code);
  return { reason: block.reason, code: block.code, data: block.data };
}

function recorder(): { blocks: unknown[]; call: ControlPlaneCall } {
  const recorded: unknown[] = [];
  const call = async <T>(route: string, method: string, body?: unknown): Promise<T> => {
    assert.equal(`${method} ${route}`, 'POST /v1/jobs/7/blocks');
    recorded.push(body);
    return undefined as T;
  };
  return { blocks: recorded, call };
}

const JOB = Object.freeze({ id: 7, current_node_id: 'review', graph_version_id: 'sha256:v1' });

test('AT13 — RUNNER_BLOCK_CODES is exactly the 23 runner codes', async () => {
  assert.ok(existsSync(path.join(PACKAGE_ROOT, LIST_PATH)), `artifact does not exist yet: packages/runner/${LIST_PATH}`);
  const { RUNNER_BLOCK_CODES } = (await import(new URL(`../../${LIST_PATH}`, import.meta.url).href)) as {
    RUNNER_BLOCK_CODES: readonly string[];
  };
  assert.equal(RUNNER_CODES.length, 23);
  assert.deepEqual([...RUNNER_BLOCK_CODES].sort(), [...RUNNER_CODES].sort());
});

const FIXED: Array<[string, (call: ControlPlaneCall) => Promise<unknown>, Record<string, unknown>, string]> = [
  [
    'uncommitted_work',
    (call) => blocks.blockForUncommittedWork(call, JOB, '/tmp/trees/job-7', 31),
    {
      node_id: 'review',
      session_id: 31,
      worktree_path: '/tmp/trees/job-7',
      uncommitted: null,
      uncommitted_total: null,
      session_commits: null,
    },
    'left uncommitted work in `/tmp/trees/job-7`',
  ],
  [
    'engine_refusal',
    (call) => blocks.blockForEngineRefusal(call, JOB, 'reasoning_extraction', 32),
    {
      node_id: 'review',
      session_id: 32,
      failure_kind: 'engine_refusal',
      refusal_category: 'reasoning_extraction',
    },
    'the engine REFUSED the request',
  ],
  [
    'output_schema_refused',
    (call) => blocks.blockForOutputSchemaRefusal(call, JOB, 33, ['/text is required']),
    { node_id: 'review', session_id: 33, problems: ['/text is required'] },
    'the control plane REFUSED its report',
  ],
  [
    'main_line_advance_failed',
    (call) => blocks.blockForMainLineAdvanceFailure(call, JOB, 'the bench diverged', 34, 'abc123'),
    { node_id: 'review', session_id: 34, merge_commit: 'abc123' },
    'the bench diverged',
  ],
  [
    'artifact_refused',
    (call) => blocks.blockForArtifactRefusal(call, JOB, 35, ['no such file']),
    { node_id: 'review', session_id: 35, problems: ['no such file'] },
    'could NOT be taken out of its worktree',
  ],
  [
    'external_output_failed',
    (call) =>
      blocks.blockForExternalOutputFailure(
        call,
        JOB,
        { name: 'report', server: 'drive', tool: 'upload' },
        'read-only folder',
        36,
      ),
    { node_id: 'review', session_id: 36, output_name: 'report', server: 'drive', tool: 'upload' },
    'read-only folder',
  ],
  [
    'artifact_upload_exhausted',
    (call) =>
      blocks.blockForArtifactUploadExhausted(call, JOB, {
        sessionId: 37,
        nodeId: 'review',
        names: ['dossier'],
        attempts: 5,
        lastError: 'store down',
        spoolDir: '/tmp/spool',
      }),
    { node_id: 'review', session_id: 37, names: ['dossier'], attempts: 5 },
    'and the runner retries the upload alone',
  ],
];

test('AT14 — each function with one fixed code posts it with exactly its keys', async () => {
  for (const [code, produce, data, fragment] of FIXED) {
    const { blocks: recorded, call } = recorder();
    const returned = await produce(call);

    assert.equal(recorded.length, 1, code);
    const block = posted(recorded[0]);
    assert.equal(block.code, code);
    assert.deepEqual(block.data, data, code);
    assert.ok(block.reason.includes(fragment), `${code}: ${block.reason}`);
    if (typeof returned === 'string') assert.equal(block.reason, returned, code);
  }
});

test('AT14 — an engine refusal with no category carries a null one', async () => {
  const { blocks: recorded, call } = recorder();
  await blocks.blockForEngineRefusal(call, JOB, undefined, 32);
  assert.equal(posted(recorded[0]).data?.refusal_category, null);
});

function startError(message: string, code?: string): SessionStartError {
  return new SessionStartError(message, code === undefined ? undefined : { cause: { code } });
}

/**
 * The t1905 error, built when a case reads it rather than when the file loads:
 * a constructor that does not exist yet fails the cases that need it, not the
 * whole file.
 */
function inputValuesTooLarge(): Error {
  return new inputValues.InputValuesTooLargeError({
    nodeId: 'review',
    skillId: 'collect',
    measuredBytes: 80013,
    largestKeys: [{ key: 'x', bytes: 80002 }],
  });
}

/** An entry's error, or the thunk that builds it. */
function errorOf(raw: unknown): unknown {
  return typeof raw === 'function' ? (raw as () => unknown)() : raw;
}

const CLASSIFIED: Array<[string, unknown, Record<string, unknown>]> = [
  [
    'skill_input_unresolved',
    new UnresolvedPlaceholderError('review', 'collect', ['a.b', 'c']),
    { node_id: 'review', skill_id: 'collect', paths: ['a.b', 'c'] },
  ],
  [
    'skill_not_registered',
    new SkillNotRegisteredError('review', 'collect'),
    { node_id: 'review', skill_id: 'collect' },
  ],
  [
    'skill_pin_mismatch',
    new SkillPinMismatchError('review', 'collect', 'sha256:a', 'sha256:b'),
    { node_id: 'review', skill_id: 'collect', declared_hash: 'sha256:a', registered_hash: 'sha256:b' },
  ],
  [
    'engine_unknown',
    new UnknownEngineError('gemini', 'review', ['claude-code', 'codex']),
    { node_id: 'review', engine: 'gemini', known_engines: ['claude-code', 'codex'] },
  ],
  [
    'permission_policy_refused',
    startError(`${PERMISSION_REFUSAL_PREFIX}domain-scoped network`),
    { node_id: 'review' },
  ],
  [
    'capability_unmapped',
    startError(`${CAPABILITY_REFUSAL_PREFIX}codex advanced (set CODEX_MODEL_ADVANCED)`),
    { node_id: 'review', engine: 'codex', capability: 'advanced', variable: 'CODEX_MODEL_ADVANCED' },
  ],
  [
    'capability_unmapped',
    startError(`${CAPABILITY_REFUSAL_PREFIX}codex enormous`),
    { node_id: 'review', engine: 'codex', capability: 'enormous', variable: null },
  ],
  [
    'command_line_too_long',
    new CommandLineTooLongError({
      nodeId: 'review',
      skillId: 'collect',
      platform: 'linux',
      measured: 200000,
      limit: 131072,
      unit: 'bytes',
      position: 2,
      placeholders: ['dossier'],
    }),
    { node_id: 'review', platform_code: null, measured: 200000, limit: 131072 },
  ],
  [
    'command_line_too_long',
    startError('could not start "sh"', 'E2BIG'),
    { node_id: 'review', platform_code: 'E2BIG', measured: null, limit: null },
  ],
  [
    'input_values_too_large',
    inputValuesTooLarge,
    {
      node_id: 'review',
      skill_id: 'collect',
      measured_bytes: 80013,
      cap_bytes: 65536,
      largest_keys: [{ key: 'x', bytes: 80002 }],
    },
  ],
  [
    'graph_version_missing',
    new ControlPlaneClientError('unknown_graph_version', 404, {}),
    { node_id: 'review', graph_version_id: 'sha256:v1' },
  ],
  [
    'executor_environment_failed',
    new ExecutorEnvironmentError('the bench could not be read', 'git -C /b rev-parse main', 'fatal: nope'),
    { node_id: 'review', command: 'git -C /b rev-parse main' },
  ],
  [
    'external_input_failed',
    new ExternalInputResolutionError({
      nodeId: 'review',
      name: 'ledger',
      server: 'drive',
      tool: 'read',
      reason: 'tool_not_found',
    } as ConstructorParameters<typeof ExternalInputResolutionError>[0]),
    { node_id: 'review', input_name: 'ledger', server: 'drive', tool: 'read', failure: 'tool_not_found' },
  ],
];

test('AT15 — the classifier answers the code and keys of every cause, and it is what gets posted', async () => {
  const { classifyPreSessionBlock, classifyPreSessionFailure } = preSession;

  for (const [code, raw, data] of CLASSIFIED) {
    const error = errorOf(raw);
    const block = classifyPreSessionBlock(error, JOB);
    assert.ok(block !== null, code);
    assert.equal(block.code, code);
    assert.deepEqual(block.data, data, code);
    assert.equal(block.reason, classifyPreSessionFailure(error, JOB), code);

    const { blocks: recorded, call } = recorder();
    const reason = await handlePreSessionFailure(error, JOB, call, new PreSessionFailureTracker(), 5);
    assert.equal(reason, block.reason, code);
    assert.deepEqual(posted(recorded[0]), { reason: block.reason, code, data }, code);
  }

  for (const error of [
    new Error('boom'),
    new ControlPlaneClientError('down', 503, null),
    startError('could not start "claude"', 'ENOENT'),
    new ExecutorEnvironmentError('x', 'git status', '', {
      exitCode: null,
      errno: 'ENOMEM',
      signal: null,
    } as ConstructorParameters<typeof ExecutorEnvironmentError>[3]),
    null,
  ]) {
    assert.equal(classifyPreSessionFailure(error, JOB), null);
    assert.equal(classifyPreSessionBlock(error, JOB), null);
  }
});

test('t1905 AT8 — the input_values_too_large reason names what to fix', () => {
  const block = preSession.classifyPreSessionBlock(inputValuesTooLarge(), JOB);
  assert.ok(block !== null);
  assert.equal(block.code, 'input_values_too_large');
  const { reason } = block;
  for (const fact of ['review', 'collect', '`x`', 'No session was opened']) {
    assert.ok(reason.includes(fact), `the reason names ${fact}: ${reason}`);
  }
  assert.ok(/80[,.]?013/.test(reason), `the reason names the measured bytes: ${reason}`);
  assert.ok(/65[,.]?536/.test(reason), `the reason names the cap: ${reason}`);
});

test('AT16 — below the ceiling nothing is posted; at it, the retries are named', async () => {
  const { blocks: recorded, call } = recorder();
  const tracker = new PreSessionFailureTracker();
  const error = new Error('the read never came back');

  assert.equal(await handlePreSessionFailure(error, JOB, call, tracker, 2), null);
  assert.deepEqual(recorded, [], 'below the ceiling there is no block');

  const reason = await handlePreSessionFailure(error, JOB, call, tracker, 2);
  assert.deepEqual(posted(recorded[0]), {
    reason: reason as string,
    code: 'pre_session_retries_exhausted',
    data: { node_id: 'review', attempts: 2 },
  });
});

/* -------------------------------------------------------------------------- */
/* Through a whole dispatch, against a fake control plane                      */
/* -------------------------------------------------------------------------- */

const SESSION_ID = 4242;

interface Scenario {
  node?: Record<string, unknown>;
  edges?: Array<{ from: string; to: string; condition: string }>;
  lines?: string[];
  end?: (listener: SessionListener) => void;
  dirtyTree?: boolean;
  advanceMainLine?: (commit: string) => Promise<void>;
  /** What `PATCH /v1/sessions/:id/finish` answers; accepted by default. */
  finishAnswer?: unknown;
}

/** One dispatch of job 1 on node `build`; answers the blocks it posted. */
async function dispatched(scenario: Scenario): Promise<Posted[]> {
  const recorded: unknown[] = [];
  const job = {
    id: 1,
    title: 'a job',
    current_node_id: 'build',
    graph_version_id: 'sha256:g',
    execution_id: 1,
    blocked: false,
    children: [],
  };
  const snapshot = {
    nodes: [{ id: 'build', node_type: 'work', ...scenario.node }, { id: 'ship' }, { id: 'back' }],
    edges: scenario.edges ?? [{ from: 'build', to: 'ship', condition: 'always' }],
    initial_node: 'build',
    final_nodes: ['ship', 'back'],
  };
  const answer = (status: number, body: unknown): Response =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  const doFetch = (async (url: string | URL, init?: RequestInit): Promise<Response> => {
    const { pathname } = new URL(String(url));
    const method = init?.method ?? 'GET';
    const route = `${method} ${pathname}`;
    if (route === 'GET /v1/jobs/1') return answer(200, job);
    if (route.startsWith('GET /v1/graph-versions/')) {
      return answer(200, { graph_version: { id: 'sha256:g', snapshot } });
    }
    if (route === 'GET /v1/jobs/1/events') return answer(200, { events: [] });
    if (route === 'GET /v1/input-requests') return answer(200, { input_requests: [] });
    if (route === 'GET /v1/jobs/1/external-calls') return answer(200, { external_calls: [] });
    if (route === 'POST /v1/jobs/1/external-calls') return answer(201, { id: 1 });
    if (route === 'POST /v1/sessions') return answer(201, { id: SESSION_ID });
    if (method === 'PATCH') return answer(200, scenario.finishAnswer ?? { output_accepted: true });
    if (route === 'POST /v1/jobs/1/blocks') {
      recorded.push(JSON.parse(String(init?.body)));
      return answer(200, job);
    }
    if (method === 'POST') return answer(201, { id: 9 });
    return answer(500, { error: `the fake has no route for ${route}` });
  }) as typeof fetch;

  const adapter = {
    engineName: 'claude-code',
    startSession: (_spec: unknown, listener: SessionListener) => {
      queueMicrotask(() => {
        for (const line of scenario.lines ?? []) listener.onOutput(line);
        if (scenario.end === undefined) listener.onFinished('completed', 0);
        else scenario.end(listener);
      });
      return Promise.resolve('stub');
    },
    getStatus: () => Promise.resolve('completed'),
    cancel: () => Promise.resolve(),
    capabilities: () => ({}),
  } as unknown as EngineAdapter;

  const worktrees: WorktreeManager = {
    acquire: () => Promise.resolve({ path: spool, branch: 'ticket-1' }),
    release: () => Promise.resolve({ kept: scenario.dirtyTree === true }),
  };

  const dispatch = createClaudeCodeDispatch({
    urlBase: 'http://control-plane.test',
    token: 'test-token',
    engines: { 'claude-code': { adapter, decodeSessionText: (lines) => lines.join('\n') } },
    worktrees,
    doFetch,
    resolveInput: () => Promise.resolve({}),
    artifactSpoolRoot: path.join(spool, 'artifacts'),
    ...(scenario.advanceMainLine === undefined ? {} : { advanceMainLine: scenario.advanceMainLine }),
  });
  try {
    await dispatch(1);
  } catch (error) {
    // An engine that failed ends the dispatch in a `DispatchError`; the blocks
    // already posted are what these cases read.
    assert.equal((error as Error).name, 'DispatchError', String(error));
  }
  return recorded.map(posted);
}

const result = (report: Record<string, unknown>): string[] => ['```resultado', JSON.stringify(report), '```'];

const TWO_WAYS = [
  { from: 'build', to: 'ship', condition: 'pass' },
  { from: 'build', to: 'back', condition: 'fail' },
];

test('AT17 — a question and a missing route at a never node post their own codes', async () => {
  const asked = await dispatched({
    node: { escalation_policy: 'never' },
    lines: [
      '```input-request',
      JSON.stringify({ kind: 'question', question: 'which one?', auto_approvable: false }),
      '```',
    ],
  });
  assert.equal(asked.length, 1);
  assert.equal(asked[0].code, 'question_at_never_node');
  assert.deepEqual(asked[0].data, { node_id: 'build', session_id: SESSION_ID, question: 'which one?' });
  assert.ok(asked[0].reason.includes('which one?'), asked[0].reason);

  const routed = await dispatched({
    node: { escalation_policy: 'never' },
    edges: TWO_WAYS,
    lines: result({ resultado: 'maybe' }),
  });
  assert.equal(routed.length, 1);
  assert.equal(routed[0].code, 'routing_at_never_node');
  assert.deepEqual(routed[0].data, {
    node_id: 'build',
    session_id: SESSION_ID,
    observed_result: 'maybe',
    edge_conditions: ['pass', 'fail'],
  });
});

const request = (question: string): string[] => ['```input-request', JSON.stringify({ question }), '```'];

const NEVER = { escalation_policy: 'never' };

test('t2199 AT3 — of two blocks in one session, the last one is the reason', async () => {
  const blocks = await dispatched({
    node: NEVER,
    lines: [...request('the first reason'), ...request('the second reason')],
  });
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].code, 'question_at_never_node');
  assert.equal(blocks[0].data?.question, 'the second reason');
});

test('t2199 AT4 — data.question is bounded to 2000 characters and the sentence is not', async () => {
  const long = `${'a'.repeat(1998)}${'b'.repeat(502)}`;
  const cut = await dispatched({ node: NEVER, lines: request(long) });
  const question = String(cut[0].data?.question);
  assert.equal(question.length, 2000);
  assert.equal(question, `${long.slice(0, 1999)}…`);
  assert.ok(cut[0].reason.includes(long), 'the reason carries the whole question');

  const exact = 'c'.repeat(2000);
  const whole = await dispatched({ node: NEVER, lines: request(exact) });
  assert.equal(whole[0].data?.question, exact);
});

test('t2199 AT5 — a session that writes the block and then fails still carries it', async () => {
  const blocks = await dispatched({
    node: NEVER,
    lines: request('the repository is missing'),
    end: (listener) => listener.onFinished('failed', 1),
  });
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].code, 'question_at_never_node');
  assert.equal(blocks[0].data?.question, 'the repository is missing');
});

test('t2199 FR9 — a never node with no valid block is unchanged', async () => {
  for (const lines of [[], request('')]) {
    const blocks = await dispatched({
      node: NEVER,
      lines,
      finishAnswer: { output_accepted: false, output_schema_error: ['/text is required'] },
    });
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].code, 'output_schema_refused');
    assert.deepEqual(blocks[0].data, {
      node_id: 'build',
      session_id: SESSION_ID,
      problems: ['/text is required'],
    });
  }
});

test('AT18 — a dispatch carries the real session id', async () => {
  const dirty = await dispatched({ dirtyTree: true });
  assert.equal(dirty[0].code, 'uncommitted_work');
  assert.equal(dirty[0].data?.session_id, SESSION_ID);

  const refused = await dispatched({
    end: (listener) =>
      listener.onFinished('failed', 1, { failureKind: 'engine_refusal', refusalCategory: 'policy' }),
  });
  assert.equal(refused[0].code, 'engine_refusal');
  assert.deepEqual(refused[0].data, {
    node_id: 'build',
    session_id: SESSION_ID,
    failure_kind: 'engine_refusal',
    refusal_category: 'policy',
  });

  const stale = await dispatched({
    lines: result({ merge_commit: 'abc123' }),
    advanceMainLine: () => Promise.reject(new Error('the bench diverged')),
  });
  assert.equal(stale[0].code, 'main_line_advance_failed');
  assert.deepEqual(stale[0].data, { node_id: 'build', session_id: SESSION_ID, merge_commit: 'abc123' });

  const undelivered = await dispatched({
    node: {
      external: {
        outputs: [{ name: 'report', server: 'drive', tool: 'upload', from: 'text', arguments: {} }],
      },
    },
    lines: result({ text: 'the note' }),
  });
  assert.equal(undelivered[0].code, 'external_output_failed');
  assert.deepEqual(undelivered[0].data, {
    node_id: 'build',
    session_id: SESSION_ID,
    output_name: 'report',
    server: 'drive',
    tool: 'upload',
  });
});

/** A dispatch of a job standing on a subgraph node, over a fake control plane. */
async function subgraph(options: {
  classes: unknown[];
  children?: number[];
  finishAnswer?: unknown;
}): Promise<Posted[]> {
  const recorded: unknown[] = [];
  const parent = {
    id: 1,
    title: 'parent',
    current_node_id: 'call',
    graph_version_id: 'sha256:p',
    execution_id: 1,
    blocked: false,
    children: options.children ?? [],
  };
  const snapshot = {
    nodes: [
      {
        id: 'call',
        node_type: 'subgraph',
        subgraph: { class: 'child-class', input_map: { title: 'x' }, output_map: {} },
      },
      { id: 'next' },
    ],
    edges: [{ from: 'call', to: 'next', condition: 'always' }],
  };
  const answer = (status: number, body: unknown): Response =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  const doFetch = (async (url: string | URL, init?: RequestInit): Promise<Response> => {
    const { pathname } = new URL(String(url));
    const method = init?.method ?? 'GET';
    const route = `${method} ${pathname}`;
    if (route === 'GET /v1/jobs/1') return answer(200, parent);
    if (route === 'GET /v1/jobs/2') {
      return answer(200, { id: 2, completed: true, parent_node_id: 'call', sibling_position: 1 });
    }
    if (route.endsWith('/context')) return answer(200, { input: {} });
    if (route === 'GET /v1/input-requests') return answer(200, { input_requests: [] });
    if (route.startsWith('GET /v1/graph-versions/')) {
      return answer(200, { graph_version: { id: 'sha256:p', snapshot } });
    }
    if (route === 'GET /v1/classes') return answer(200, { classes: options.classes });
    if (route === 'GET /v1/sessions') return answer(200, { sessions: [] });
    if (route === 'POST /v1/sessions') return answer(201, { id: SESSION_ID });
    if (method === 'PATCH') return answer(200, options.finishAnswer ?? { output_accepted: true });
    if (route === 'POST /v1/jobs/1/blocks') {
      recorded.push(JSON.parse(String(init?.body)));
      return answer(200, parent);
    }
    return answer(500, { error: `the fake has no route for ${route}` });
  }) as typeof fetch;

  const dispatch = createClaudeCodeDispatch({
    urlBase: 'http://control-plane.test',
    token: 'test-token',
    engines: {},
    worktrees: {
      acquire: () => Promise.reject(new Error('a subgraph node acquired a worktree')),
      release: () => Promise.resolve({ kept: false }),
    },
    doFetch,
    artifactSpoolRoot: path.join(spool, 'subgraph'),
  });
  await dispatch(1);
  return recorded.map(posted);
}

test('AT19 — a subgraph refusal and a refused resume post their codes', async () => {
  const refused = await subgraph({ classes: [] });
  assert.equal(refused.length, 1);
  assert.equal(refused[0].code, 'subgraph_refused');
  assert.deepEqual(refused[0].data, { node_id: 'call' });
  assert.ok(refused[0].reason.startsWith('Subgraph node `call`: '), refused[0].reason);

  const resumed = await subgraph({
    classes: [],
    children: [2],
    finishAnswer: { output_accepted: false, output_schema_error: ['/texts is required'] },
  });
  assert.equal(resumed.length, 1);
  assert.equal(resumed[0].code, 'output_schema_refused');
  assert.deepEqual(resumed[0].data, {
    node_id: 'call',
    session_id: SESSION_ID,
    problems: ['/texts is required'],
  });
});

function boardJob(id: number, extra: Partial<ClientJob>): ClientJob {
  return {
    id,
    title: `job ${String(id)}`,
    current_node_id: 'call',
    blocked: false,
    completed: false,
    execution_id: 1,
    graph_version_id: 'sha256:p',
    dispatch_hold: null,
    children: [],
    parent_job_id: null,
    parent_node_id: null,
    cancelled_at: null,
    block_reason: null,
    ...extra,
  };
}

test('AT20 — the watcher posts child_stuck, for a blocked child and for a cancelled one', async () => {
  const cases: Array<[Partial<ClientJob>, string, string | null]> = [
    [{ blocked: true, block_reason: 'why', block_code: 'engine_refusal' }, 'blocked', 'engine_refusal'],
    // A child blocked before codes has none to hand up.
    [{ blocked: true, block_reason: 'why' }, 'blocked', null],
    // Both at once: cancelled wins.
    [
      { blocked: true, block_code: 'failure_streak', cancelled_at: '2026-12-06T10:00:00.000Z' },
      'cancelled',
      'failure_streak',
    ],
  ];

  for (const [extra, state, childCode] of cases) {
    const board = [
      boardJob(1, { dispatch_hold: 'children', children: [2, 3] }),
      boardJob(2, { parent_job_id: 1, parent_node_id: 'call' }),
      boardJob(3, { parent_job_id: 1, parent_node_id: 'call', ...extra }),
    ];
    const recorded: unknown[] = [];
    // The real client, so that the body asserted is the one that goes out.
    const client = new ControlPlaneClient({
      urlBase: 'http://control-plane.test',
      fetchImpl: (async (url: string | URL, init?: RequestInit): Promise<Response> => {
        const { pathname } = new URL(String(url));
        if (pathname === '/v1/jobs/1/blocks') recorded.push(JSON.parse(String(init?.body)));
        const body =
          pathname === '/v1/jobs'
            ? { jobs: board }
            : { graph_version: { id: 'sha256:p', snapshot: { nodes: [{ id: 'call', node_type: 'subgraph' }] } } };
        return new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch,
    });

    await createChildrenWatcher(client, 1)();

    assert.equal(recorded.length, 1, state);
    const block = posted(recorded[0]);
    assert.equal(block.code, 'child_stuck');
    assert.deepEqual(block.data, {
      node_id: 'call',
      child_job_id: 3,
      child_state: state,
      child_code: childCode,
      child_position: 2,
      child_count: 2,
    });
  }
});

test('AT21 — the codes seen are the whole runner list', () => {
  assert.deepEqual([...seen].sort(), [...RUNNER_CODES].sort());
});

test('AT22 — only blocks.ts and the controller client build a /blocks route', () => {
  const root = path.join(PACKAGE_ROOT, 'src');
  const sites: string[] = [];
  for (const file of readdirSync(root, { recursive: true }) as string[]) {
    if (!/\.(ts|mjs|js)$/.test(file)) continue;
    for (const line of readFileSync(path.join(root, file), 'utf8').split('\n')) {
      if (/^\s*(\*|\/\*|\/\/)/.test(line)) continue;
      if (/\/blocks\b/.test(line.replace(/\s\/\/.*$/, '')) && !/from '.*\/blocks\.ts'|\/blocks\.ts/.test(line)) {
        sites.push(file.split(path.sep).join('/'));
      }
    }
  }
  assert.deepEqual(sites.sort(), ['controller/control-plane-client.ts', 'dispatch/blocks.ts']);
});
