/**
 * An answered question comes back to the graph with what its asker gave to
 * identify it (t1866).
 *
 * `input.perguntas_respondidas` held `{id, pergunta, resposta}` only, so a graph
 * that wanted to pair an answer with its question had to match the question's
 * TEXT. Each item now also carries the request's own `kind` and `context`,
 * returned as the asker wrote them (`null` when it wrote none) — through the one
 * assembly, `GET /v1/jobs/:id/context`.
 *
 * Everything here goes through the real routes and a real database. The pure
 * half of the contract is in `domain-context.test.ts`.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { applyPragmas, openDatabase } from '../src/db/connection.ts';
import { migrate } from '../src/db/migrate.ts';
import { createApp } from '../src/server.ts';
import { issueCredential } from '../src/repositories/credentials.ts';
import { buildNodeInput } from '../src/domain/context.ts';
import { ALWAYS_AVAILABLE_INPUT_PATHS } from '../src/domain/graph.ts';
import {
  MIGRATIONS_DIR,
  createJob,
  request,
  startControlPlane,
  type InputRequest,
  type TestContext,
} from './support.ts';

interface Item {
  id: string;
  pergunta: string;
  resposta: string;
  kind: string;
  context: string | null;
}

const ITEM_KEYS = ['id', 'pergunta', 'resposta', 'kind', 'context'];

/** What `GET /v1/jobs/:id/context` answers for the list this ticket is about. */
async function answeredItems(ctx: TestContext, jobId: number): Promise<Item[]> {
  const response = await request<{ input: { perguntas_respondidas: Item[] } }>(
    ctx,
    'GET',
    `/v1/jobs/${jobId}/context`,
  );
  assert.equal(response.status, 200, `GET /context returned ${response.status}`);
  return response.body.input.perguntas_respondidas;
}

async function ask(
  ctx: TestContext,
  jobId: number,
  fields: Record<string, unknown>,
): Promise<InputRequest> {
  const asked = await request<InputRequest>(ctx, 'POST', '/v1/input-requests', {
    job_id: jobId,
    kind: 'question',
    question: 'Which case is this?',
    auto_approvable: false,
    ...fields,
  });
  assert.equal(asked.status, 201, `POST /input-requests returned ${asked.status}`);
  return asked.body;
}

async function answer(ctx: TestContext, id: number, text: string): Promise<void> {
  const answered = await request<InputRequest>(
    ctx,
    'PATCH',
    `/v1/input-requests/${id}/answer`,
    { answer: text, answered_by: 'rafael' },
  );
  assert.equal(answered.status, 200, `PATCH /answer returned ${answered.status}`);
}

async function newSession(ctx: TestContext, jobId: number, nodeId: string): Promise<number> {
  const opened = await request<{ id: number }>(ctx, 'POST', '/v1/sessions', {
    job_id: jobId,
    node_id: nodeId,
    engine: 'claude-code',
    working_dir: '/tmp/cartografo',
    prompt: 'ask',
  });
  assert.equal(opened.status, 201);
  return opened.body.id;
}

test('t1866 AT4 — a question with a session and a context comes back with kind and context', async (t) => {
  const ctx = await startControlPlane(t);
  const job = await createJob(ctx, { title: 'a', entry_node_id: 'redigir' });
  const sessionId = await newSession(ctx, job.id, 'redigir');
  const context = '{"case":"c-7","step":"review","round":2}';

  const asked = await ask(ctx, job.id, { session_id: sessionId, context });
  await answer(ctx, asked.id, 'Go ahead.');

  assert.deepEqual(await answeredItems(ctx, job.id), [
    {
      id: String(asked.id),
      pergunta: 'Which case is this?',
      resposta: 'Go ahead.',
      kind: 'question',
      context,
    },
  ]);
});

test('t1866 AT5 — an approval resolved automatically carries kind and context, from either source', async (t) => {
  const ctx = await startControlPlane(t);
  const job = await createJob(ctx, { title: 'a', entry_node_id: 'redigir' });

  const byRecommendation = await ask(ctx, job.id, {
    kind: 'approval',
    question: 'Approve importing skill x?',
    context: 'manifest + checklist',
    recommendation: 'Approve.',
  });
  const byDefault = await ask(ctx, job.id, {
    kind: 'approval',
    question: 'Approve importing skill y?',
    context: 'another manifest',
    default_answer: 'Reject.',
  });

  for (const [id, based_on, text] of [
    [byRecommendation.id, 'recommendation', 'Approve.'],
    [byDefault.id, 'default_answer', 'Reject.'],
  ] as const) {
    const resolved = await request(ctx, 'PATCH', `/v1/input-requests/${id}/auto-resolution`, {
      answer: text,
      based_on,
    });
    assert.equal(resolved.status, 200, `auto-resolution (${based_on}) returned ${resolved.status}`);
  }

  const items = await answeredItems(ctx, job.id);
  assert.deepEqual(
    items.map((item) => [item.kind, item.context, item.resposta]),
    [
      ['approval', 'manifest + checklist', 'Approve.'],
      ['approval', 'another manifest', 'Reject.'],
    ],
  );
});

test('t1866 AT6 — a request with no session (how a script or gate asks) carries its context too', async (t) => {
  const ctx = await startControlPlane(t);
  const job = await createJob(ctx, { title: 'a', entry_node_id: 'redigir' });

  const asked = await ask(ctx, job.id, { context: '{"asked_by":"a-script"}' });
  assert.equal(asked.session_id, null);
  await answer(ctx, asked.id, 'yes');

  const [item] = await answeredItems(ctx, job.id);
  assert.equal(item.context, '{"asked_by":"a-script"}');
  assert.equal(item.kind, 'question');
});

test('t1866 AT7 — a later node and a resumed node read the same job-level list', async (t) => {
  const ctx = await startControlPlane(t);
  const job = await createJob(ctx, { title: 'a', entry_node_id: 'redigir' });
  const sessionId = await newSession(ctx, job.id, 'redigir');

  const asked = await ask(ctx, job.id, { session_id: sessionId, context: 'ctx-1' });
  await answer(ctx, asked.id, 'ok');
  const before = await answeredItems(ctx, job.id);

  // The job moves on (a later node, inside whatever it is nested in) and a fresh
  // session opens on the same node (a resumed dispatch after the answer).
  const moved = await request(ctx, 'POST', `/v1/jobs/${job.id}/transitions`, {
    from_node_id: 'redigir',
    to_node_id: 'revisar',
  });
  assert.equal(moved.status, 200, `transition returned ${moved.status}`);
  await newSession(ctx, job.id, 'revisar');
  await newSession(ctx, job.id, 'redigir');

  const after = await answeredItems(ctx, job.id);
  assert.deepEqual(after, before);
  assert.equal(after[0].context, 'ctx-1');
});

test('t1866 AT8 — two questions with identical text are told apart by context alone', async (t) => {
  const ctx = await startControlPlane(t);
  const job = await createJob(ctx, { title: 'a', entry_node_id: 'redigir' });

  const first = await ask(ctx, job.id, { context: '{"case":"a"}' });
  const second = await ask(ctx, job.id, { context: '{"case":"b"}' });
  await answer(ctx, first.id, 'one');
  await answer(ctx, second.id, 'two');

  const items = await answeredItems(ctx, job.id);
  assert.equal(items.length, 2);
  assert.equal(items[0].pergunta, items[1].pergunta);
  assert.deepEqual(
    items.map((item) => item.id),
    [String(first.id), String(second.id)],
    'the order is by request id',
  );
  assert.deepEqual(
    items.map((item) => item.context),
    ['{"case":"a"}', '{"case":"b"}'],
  );
  const without = (item: Item): Omit<Item, 'id' | 'resposta' | 'context'> => ({
    pergunta: item.pergunta,
    kind: item.kind,
  });
  const restOfFirst = without(items[0]);
  const restOfSecond = without(items[1]);
  assert.deepEqual(restOfFirst, restOfSecond, 'nothing else differs');
});

test('t1866 AT9 — no context is `null`, asked so or stored so before this ticket', async (t) => {
  const ctx = await startControlPlane(t);
  const job = await createJob(ctx, { title: 'a', entry_node_id: 'redigir' });

  const withoutKey = await ask(ctx, job.id, {});
  const explicitNull = await ask(ctx, job.id, { context: null });
  await answer(ctx, withoutKey.id, 'a');
  await answer(ctx, explicitNull.id, 'b');

  // A row written straight into the table, as the shape older than the ticket.
  const created = ctx.db
    .prepare(
      `INSERT INTO input_request
         (job_id, kind, question, context, status, answer, answered_by, created_at, answered_at)
       VALUES (?, 'question', 'old row?', NULL, 'answered', 'old answer', 'rafael',
               '2026-01-01T00:00:00.000Z', '2026-01-01T00:01:00.000Z')`,
    )
    .run(job.id);
  assert.ok(Number(created.lastInsertRowid) > 0);

  const items = await answeredItems(ctx, job.id);
  assert.equal(items.length, 3);
  for (const item of items) {
    assert.deepEqual(Object.keys(item), ITEM_KEYS);
    assert.equal(item.context, null);
  }
});

test('t1866 AT10 — answering twice is refused and the list keeps the first answer', async (t) => {
  const ctx = await startControlPlane(t);
  const job = await createJob(ctx, { title: 'a', entry_node_id: 'redigir' });

  const asked = await ask(ctx, job.id, { context: 'original' });
  await answer(ctx, asked.id, 'first');

  const second = await request(ctx, 'PATCH', `/v1/input-requests/${asked.id}/answer`, {
    answer: 'second',
    answered_by: 'rafael',
  });
  assert.equal(second.status, 409);

  assert.deepEqual(await answeredItems(ctx, job.id), [
    {
      id: String(asked.id),
      pergunta: 'Which case is this?',
      resposta: 'first',
      kind: 'question',
      context: 'original',
    },
  ]);
});

test('t1866 AT11 — many answered questions and a very large context come back whole', async (t) => {
  const ctx = await startControlPlane(t);
  const job = await createJob(ctx, { title: 'a', entry_node_id: 'redigir' });

  const filler = 'x'.repeat(4 * 1024 - 8);
  let asked = 0;
  for (let index = 0; index < 200; index += 1) {
    const created = await ask(ctx, job.id, { context: `${String(index).padStart(8, '0')}${filler}` });
    await answer(ctx, created.id, 'a');
    asked += created.context?.length ?? 0;
  }

  const items = await answeredItems(ctx, job.id);
  assert.equal(items.length, 200);
  for (const item of items) assert.deepEqual(Object.keys(item), ITEM_KEYS);
  assert.equal(
    items.reduce((sum, item) => sum + (item.context?.length ?? 0), 0),
    asked,
    'nothing was truncated',
  );

  const lone = await createJob(ctx, { title: 'b', entry_node_id: 'redigir' });
  const big = `${'é'.repeat(300 * 1024)}${'y'.repeat(300 * 1024)}`.slice(0, 900 * 1024);
  const bigAsked = await ask(ctx, lone.id, { context: big });
  await answer(ctx, bigAsked.id, 'a');
  assert.equal((await answeredItems(ctx, lone.id))[0].context, big);

  // The one bound that exists: Fastify's default body limit, 1 MiB.
  const over = await request(ctx, 'POST', '/v1/input-requests', {
    job_id: lone.id,
    kind: 'question',
    question: 'too big?',
    context: 'z'.repeat(1024 * 1024 + 1),
    auto_approvable: false,
  });
  assert.equal(over.status, 413);
});

test('t1866 AT12 — a control plane started fresh on the same database returns the same list', async (t) => {
  const base = mkdtempSync(path.join(tmpdir(), 'cartografo-t1866-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const file = path.join(base, 'cartografo.db');

  const start = async (): Promise<{ ctx: TestContext; stop: () => Promise<void> }> => {
    const db = openDatabase(file);
    applyPragmas(db);
    migrate(db, MIGRATIONS_DIR);
    const { token } = issueCredential(db, { type: 'user' });
    const app = createApp({ db });
    const url = await app.listen({ port: 0, host: '127.0.0.1' });
    return {
      ctx: { db, url, token },
      stop: async () => {
        await app.close();
        db.close();
      },
    };
  };

  const first = await start();
  const job = await createJob(first.ctx, { title: 'a', entry_node_id: 'redigir' });
  const asked = await ask(first.ctx, job.id, { context: '{"case":"restart"}' });
  await answer(first.ctx, asked.id, 'kept');
  const before = await answeredItems(first.ctx, job.id);
  await first.stop();

  const second = await start();
  t.after(() => second.stop());
  assert.deepEqual(await answeredItems(second.ctx, job.id), before);
  assert.equal(before[0].context, '{"case":"restart"}');
});

test('t1866 AT13 — a cancelled job still answers 200 with its items; a pending question shows no item', async (t) => {
  const ctx = await startControlPlane(t);
  const job = await createJob(ctx, { title: 'a', entry_node_id: 'redigir' });

  const answeredOne = await ask(ctx, job.id, { context: 'answered-context' });
  await answer(ctx, answeredOne.id, 'done');
  await ask(ctx, job.id, { context: 'still-pending' });

  const cancelled = await request(ctx, 'POST', `/v1/jobs/${job.id}/cancellations`, {
    reason: 'no longer needed',
  });
  assert.equal(cancelled.status, 200, `cancel returned ${cancelled.status}`);

  const items = await answeredItems(ctx, job.id);
  assert.deepEqual(
    items.map((item) => item.context),
    ['answered-context'],
    'only the answered one is an item',
  );
});

test("t1866 AT14 — the conversation projection keeps its own shape", async (t) => {
  const ctx = await startControlPlane(t);
  const job = await createJob(ctx, { title: 'a', entry_node_id: 'redigir' });
  const asked = await ask(ctx, job.id, { context: 'the-context' });
  await answer(ctx, asked.id, 'the answer');

  const response = await request<Record<string, unknown>>(
    ctx,
    'GET',
    `/v1/jobs/${job.id}/conversation`,
  );
  assert.equal(response.status, 200);
  const serialized = JSON.stringify(response.body);
  assert.ok(serialized.includes('the answer'));
  // No key of the item this ticket grew leaked into the second projection.
  assert.equal(serialized.includes('perguntas_respondidas'), false);
  assert.equal(serialized.includes('"pergunta"'), false);
  assert.equal(serialized.includes('"resposta"'), false);
});

test('t1866 AT15 — the contract names the top-level keys, and an item has exactly five', async () => {
  const projected = await buildNodeInput({
    job: { id: 1, title: 'a job', body: null, fields: null },
    snapshot: null,
    outputs: [],
    answered: [{ id: '1', pergunta: 'q?', resposta: 'r', kind: 'question', context: null }],
    traversal: { nodes_visited: [], entered_at: '2026-12-09T00:00:00.000Z' },
  });

  assert.deepEqual(
    [...ALWAYS_AVAILABLE_INPUT_PATHS].filter((name) => !name.includes('.')).sort(),
    Object.keys(projected).sort(),
  );
  const [item] = projected.perguntas_respondidas as Record<string, unknown>[];
  assert.deepEqual(
    Object.keys(item),
    ITEM_KEYS,
    'a sixth key cannot be added without touching this test and the docs',
  );
});
