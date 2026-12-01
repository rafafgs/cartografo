/**
 * Acceptance tests of applying a proposal whose result is a version the lineage
 * already holds, and of reverting once a version can be put in force twice
 * (t1594, FR13-FR14).
 *
 * The version id is a content hash, so a proposal that returns a lineage to an
 * earlier document is not a new version: that version is already written. Until
 * this ticket `apply` refused it as `version_without_effect`, which meant a
 * lineage could never come back to a document it once held. Now it moves the
 * pointer to the existing row, and records one `graph_version.applied`.
 *
 * Reverting still moves the pointer to the proposal's `target_version`. What
 * changes is which proposal may do it: when several applied proposals put the
 * current version in force, only the most recent may be reverted.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { Database } from '../src/db/connection.ts';
import { applyPragmas, openDatabase } from '../src/db/connection.ts';
import { migrate } from '../src/db/migrate.ts';
import type { GraphDocument } from '../src/domain/graph.ts';
import type { Operation } from '../src/domain/operations.ts';
import { issueCredential } from '../src/repositories/credentials.ts';
import { createApp } from '../src/server.ts';
import { authorizeGlobalFetch } from './authorized-fetch.ts';

const PACKAGE_ROOT = path.resolve(import.meta.dirname, '..');
const REPO_ROOT = path.resolve(PACKAGE_ROOT, '..', '..');
const MIGRATIONS_DIR = path.join(PACKAGE_ROOT, 'migrations');
const MINIMAL_EXAMPLE = path.join(REPO_ROOT, 'schema', 'examples', 'graph-valid-minimal.json');
const CLASS = 'nota-curta';

interface TestHook {
  after: (fn: () => void | Promise<void>) => void;
}

interface Proposal {
  id: number;
  status: string;
  applied_version_id: string | null;
}

interface Answer {
  status: number;
  body: Record<string, unknown> & {
    error?: string;
    proposal?: Proposal;
    graph?: { id: string; current_version_id: string | null };
    graph_version?: { id: string };
  };
}

interface Plane {
  address: string;
  db: Database;
}

async function startApp(t: TestHook): Promise<Plane> {
  const base = mkdtempSync(path.join(tmpdir(), 'cartografo-t1594-'));
  const db = openDatabase(path.join(base, 'cartografo.db'));
  applyPragmas(db);
  migrate(db, MIGRATIONS_DIR);
  const { token } = issueCredential(db, { type: 'user' });

  const app = createApp({ db });
  const address = await app.listen({ port: 0, host: '127.0.0.1' });
  authorizeGlobalFetch(t, { baseUrl: address, token });
  t.after(async () => {
    await app.close();
    db.close();
    rmSync(base, { recursive: true, force: true });
  });
  return { address, db };
}

async function send(plane: Plane, method: 'GET' | 'POST', route: string, body?: unknown): Promise<Answer> {
  const response = await fetch(`${plane.address}${route}`, {
    method,
    headers: method === 'POST' ? { 'content-type': 'application/json' } : {},
    body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
  });
  return { status: response.status, body: (await response.json()) as Answer['body'] };
}

const post = (plane: Plane, route: string, body?: unknown): Promise<Answer> => send(plane, 'POST', route, body);
const get = (plane: Plane, route: string): Promise<Answer> => send(plane, 'GET', route);

function minimalGraph(): GraphDocument {
  return JSON.parse(readFileSync(MINIMAL_EXAMPLE, 'utf8')) as GraphDocument;
}

async function registerBase(plane: Plane): Promise<string> {
  const answer = await post(plane, '/v1/graphs', minimalGraph());
  assert.equal(answer.status, 201, JSON.stringify(answer.body));
  return (answer.body.graph_version as { id: string }).id;
}

/** A `description` swap on `redigir` — a version per distinct text. */
function describe(from: string, to: string): Operation[] {
  return [
    {
      type: 'change_node_field',
      node_id: 'redigir',
      field: 'description',
      from,
      to,
      inverse: { type: 'change_node_field', node_id: 'redigir', field: 'description', from: to, to: from },
    },
  ];
}

const ORIGINAL = minimalGraph().nodes[0].description as string;

async function propose(plane: Plane, graphId: string, target: string, operations: Operation[]): Promise<number> {
  const answer = await post(plane, '/v1/proposals', {
    graph_id: graphId,
    target_version: target,
    operations,
    evidence: { source: 'test' },
    expected_metric: { nome: 'none', direcao: 'sobe', de: 0, para: 0 },
  });
  assert.equal(answer.status, 201, JSON.stringify(answer.body));
  return (answer.body.proposal as Proposal).id;
}

async function approveAndApply(plane: Plane, id: number): Promise<Answer> {
  const approved = await post(plane, `/v1/proposals/${id}/approve`, {});
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  return await post(plane, `/v1/proposals/${id}/apply`, { actor: { type: 'user', ref: 'rafael' } });
}

/** Proposes, approves and applies; demands a 200 and returns the proposal id and the version. */
async function step(
  plane: Plane,
  graphId: string,
  target: string,
  operations: Operation[],
): Promise<{ id: number; version: string }> {
  const id = await propose(plane, graphId, target, operations);
  const answer = await approveAndApply(plane, id);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  return { id, version: answer.body.proposal?.applied_version_id as string };
}

async function current(plane: Plane, graphId = CLASS): Promise<string | null> {
  const answer = await get(plane, `/v1/graphs/${graphId}`);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  return answer.body.graph?.current_version_id ?? null;
}

async function revert(plane: Plane, id: number): Promise<Answer> {
  return await post(plane, `/v1/proposals/${id}/revert`, { reason: 'the test goes back' });
}

interface VersionRow {
  id: string;
  graph_id: string;
  parent_version: string | null;
  snapshot: string;
  source: string;
  proposal_id: number | null;
  created_at: string;
}

function versionRows(db: Database, graphId = CLASS): VersionRow[] {
  return db
    .prepare(
      'SELECT id, graph_id, parent_version, snapshot, source, proposal_id, created_at FROM graph_version WHERE graph_id = ? ORDER BY created_at, id',
    )
    .all(graphId) as VersionRow[];
}

interface EventRow {
  type: string;
  entity_id: string;
  actor_ref: string;
  data: string;
}

function graphEvents(db: Database, type: string): EventRow[] {
  return db
    .prepare('SELECT type, entity_id, actor_ref, data FROM event WHERE type = ? ORDER BY id')
    .all(type) as EventRow[];
}

/* ----------------------------------------------------------------- AT12 */

test('AT12 — a proposal returning to an earlier version of the lineage moves the pointer to it', async (t) => {
  const plane = await startApp(t);
  const v0 = await registerBase(plane);
  const p1 = await step(plane, CLASS, v0, describe(ORIGINAL, 'Second text.'));
  assert.notEqual(p1.version, v0);

  const rowsBefore = versionRows(plane.db);
  const v0Row = rowsBefore.find((row) => row.id === v0);
  assert.ok(v0Row !== undefined);
  const appliedBefore = graphEvents(plane.db, 'graph_version.applied').length;
  const registeredBefore = graphEvents(plane.db, 'graph_version.registered').length;

  const p2 = await propose(plane, CLASS, p1.version, describe('Second text.', ORIGINAL));
  const answer = await approveAndApply(plane, p2);

  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(answer.body.proposal?.status, 'applied');
  assert.equal(answer.body.proposal?.applied_version_id, v0);
  assert.equal(answer.body.graph?.current_version_id, v0);
  assert.equal(answer.body.graph_version?.id, v0, 'the response carries the existing row');
  assert.equal(await current(plane), v0);

  const rowsAfter = versionRows(plane.db);
  assert.equal(rowsAfter.length, 2, 'still two version rows');
  assert.deepEqual(
    rowsAfter.find((row) => row.id === v0),
    v0Row,
    'v0’s row is unchanged',
  );

  const applied = graphEvents(plane.db, 'graph_version.applied');
  assert.equal(applied.length, appliedBefore + 1, 'one more graph_version.applied');
  const last = applied.at(-1);
  assert.ok(last !== undefined);
  assert.equal(last.entity_id, v0);
  assert.deepEqual(JSON.parse(last.data), { graph_id: CLASS, proposal_id: p2 });
  assert.equal(last.actor_ref, 'rafael');
  assert.equal(graphEvents(plane.db, 'graph_version.registered').length, registeredBefore, 'no new registered');
});

/* ----------------------------------------------------------------- AT13 */

test('AT13 — reverting the re-activating proposal returns to v1; then reverting P1 returns to v0', async (t) => {
  const plane = await startApp(t);
  const v0 = await registerBase(plane);
  const p1 = await step(plane, CLASS, v0, describe(ORIGINAL, 'Second text.'));
  const p2 = await step(plane, CLASS, p1.version, describe('Second text.', ORIGINAL));
  assert.equal(p2.version, v0);

  const first = await revert(plane, p2.id);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(await current(plane), p1.version);

  const second = await revert(plane, p1.id);
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.equal(await current(plane), v0);
});

/* ----------------------------------------------------------------- AT14 */

test('AT14 — when two applied proposals put the current version in force, only the latest may be reverted', async (t) => {
  const plane = await startApp(t);
  const v0 = await registerBase(plane);
  const p1 = await step(plane, CLASS, v0, describe(ORIGINAL, 'Second text.'));
  const p2 = await step(plane, CLASS, p1.version, describe('Second text.', 'Third text.'));
  const p3 = await step(plane, CLASS, p2.version, describe('Third text.', 'Second text.'));
  assert.equal(p3.version, p1.version, 'P3 re-activates v1');

  const refused = await revert(plane, p1.id);
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(refused.body.error, 'stale_proposal');
  assert.equal(refused.body.superseded_by_proposal_id, p3.id);
  assert.equal(await current(plane), p1.version, 'the refusal moved nothing');

  for (const [id, landing] of [
    [p3.id, p2.version],
    [p2.id, p1.version],
    [p1.id, v0],
  ] as const) {
    const answer = await revert(plane, id);
    assert.equal(answer.status, 200, `revert #${id}: ${JSON.stringify(answer.body)}`);
    assert.equal(await current(plane), landing);
  }
  assert.equal(await current(plane), v0);
});

/* ----------------------------------------------------------------- AT15 */

test('AT15 — operations that leave the current version unchanged stay version_without_effect', async (t) => {
  const plane = await startApp(t);
  const v0 = await registerBase(plane);
  const id = await propose(plane, CLASS, v0, describe(ORIGINAL, ORIGINAL));
  const answer = await approveAndApply(plane, id);

  assert.equal(answer.status, 422, JSON.stringify(answer.body));
  assert.equal(answer.body.error, 'version_without_effect');
  assert.equal(await current(plane), v0);
});

test('AT15 — a result equal to a version of another lineage is 422 naming that lineage', async (t) => {
  const plane = await startApp(t);
  const v0 = await registerBase(plane);

  const forkA = await post(plane, `/v1/graphs/${CLASS}/fork`, { id: 'variant-a' });
  assert.equal(forkA.status, 201, JSON.stringify(forkA.body));
  const a0 = (forkA.body.graph_version as { id: string }).id;

  await step(plane, CLASS, v0, describe(ORIGINAL, 'Second text.'));
  const forkB = await post(plane, `/v1/graphs/${CLASS}/fork`, { id: 'variant-b' });
  assert.equal(forkB.status, 201, JSON.stringify(forkB.body));
  const b0 = (forkB.body.graph_version as { id: string }).id;

  // Variant A proposed into variant B's document: the same content B holds.
  const id = await propose(plane, 'variant-a', a0, describe(ORIGINAL, 'Second text.'));
  const answer = await approveAndApply(plane, id);

  assert.equal(answer.status, 422, JSON.stringify(answer.body));
  assert.equal(answer.body.error, 'version_without_effect');
  assert.equal(answer.body.existing_version, b0);
  assert.equal(answer.body.existing_graph_id, 'variant-b');
  assert.equal(await current(plane, 'variant-a'), a0);
  assert.equal(await current(plane, 'variant-b'), b0);
});
