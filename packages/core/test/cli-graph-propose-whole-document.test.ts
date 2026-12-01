/**
 * Acceptance tests of `cartografo graph propose` ending on the version id of the
 * file it was given (t1594, FR8-FR11).
 *
 * Found by data-engineering-factory t1591: an upgraded installation (proposal)
 * and a fresh one (import) of the same shipped graph held different version
 * ids, differing only in `metadata.description`. The proposal carried only
 * `nodes` and `edges`, and appended whatever it added. Every case here checks
 * the same thing from a different side: after `graph propose`, the lineage's
 * current version id is the hash of the file.
 *
 * Against a REAL control plane, through the real binary, the posture of
 * `cli-graph.test.ts`.
 */

import assert from 'node:assert/strict';
import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { diffGraphs } from '../src/domain/diff.ts';
import type { GraphDocument, GraphNode } from '../src/domain/graph.ts';
import { hashSnapshot } from '../src/domain/hash.ts';
import {
  FACTORY_BUNDLE,
  REPO_ROOT,
  runCli,
  startControlPlane,
  temporaryArea,
  type RunningControlPlane,
  type TestHook,
} from './cli-support.ts';

const MINIMAL_EXAMPLE = path.join(REPO_ROOT, 'schema', 'examples', 'graph-valid-minimal.json');
const CLASS = 'nota-curta';
const FACTORY_CLASS = 'software-development';

type Json = Record<string, unknown>;

interface Graph {
  id: string;
  current_version_id: string | null;
}

interface VersionRow {
  id: string;
}

async function request<T>(
  plane: RunningControlPlane,
  method: 'GET' | 'POST',
  route: string,
  body?: unknown,
  expected = method === 'POST' ? 201 : 200,
): Promise<T> {
  const response = await fetch(`${plane.url}${route}`, {
    method,
    headers: method === 'POST' ? { 'content-type': 'application/json' } : {},
    body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
  });
  const text = await response.text();
  assert.equal(response.status, expected, `${method} ${route} answered ${response.status}: ${text}`);
  return JSON.parse(text) as T;
}

function minimalGraph(): GraphDocument {
  return JSON.parse(readFileSync(MINIMAL_EXAMPLE, 'utf8')) as GraphDocument;
}

function readJson<T = GraphDocument>(file: string): T {
  return JSON.parse(readFileSync(file, 'utf8')) as T;
}

function write(file: string, document: unknown): void {
  writeFileSync(file, `${JSON.stringify(document, null, 2)}\n`, 'utf8');
}

/** A control plane with the minimal graph registered as a base lineage. */
async function seeded(t: TestHook, label: string): Promise<{ plane: RunningControlPlane; area: string }> {
  const area = temporaryArea(t, `cartografo-t1594-${label}-`);
  const plane = await startControlPlane(t, { databasePath: path.join(area, 'cartografo.db') });
  await request(plane, 'POST', '/v1/graphs', minimalGraph());
  return { plane, area };
}

async function currentGraph(plane: RunningControlPlane, id = CLASS): Promise<Graph> {
  return (await request<{ graph: Graph }>(plane, 'GET', `/v1/graphs/${id}?project_id=1`)).graph;
}

async function versions(plane: RunningControlPlane, id = CLASS): Promise<VersionRow[]> {
  return (await request<{ versions: VersionRow[] }>(plane, 'GET', `/v1/graphs/${id}/versions?project_id=1`)).versions;
}

async function snapshotOf(plane: RunningControlPlane, versionId: string): Promise<GraphDocument> {
  const body = await request<{ graph_version: { snapshot: GraphDocument } }>(
    plane,
    'GET',
    `/v1/graph-versions/${encodeURIComponent(versionId)}?project_id=1`,
  );
  return body.graph_version.snapshot;
}

async function proposalCount(plane: RunningControlPlane): Promise<number> {
  return (await request<{ proposals: unknown[] }>(plane, 'GET', '/v1/proposals?project_id=1')).proposals.length;
}

async function propose(plane: RunningControlPlane, given: string, extra: string[] = []): ReturnType<typeof runCli> {
  return await runCli(['graph', 'propose', given, '--by', 'tester', ...extra, '--url', plane.url], {
    token: plane.token,
  });
}

function show(result: { code: number | null; stdout: string; stderr: string }): string {
  return `exit ${String(result.code)}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`;
}

/** The node every insertion here adds — any id the registry never pins against. */
function checkingNode(): GraphNode {
  return {
    id: 'checar',
    role: 'revisor',
    node_type: 'work',
    description: 'Checks each claim of the note against the cited source.',
    // A work node needs a pin; a node a proposal ADDS is not judged by the pin
    // gate, so borrowing the minimal graph's own is enough.
    skill_ref: structuredClone(minimalGraph().nodes[0].skill_ref),
    contract: {
      input_schema: { type: 'object', required: ['texto'], properties: { texto: { type: 'string' } } },
      output_schema: { type: 'object', required: ['checado'], properties: { checado: { type: 'boolean' } } },
      checks: [{ type: 'deterministic', command: 'test -s checagem.md', description: 'The report exists.' }],
    },
  } as unknown as GraphNode;
}

/** A metadata change plus a node inserted between the two the minimal graph has. */
function insertedMidArray(document: GraphDocument): GraphDocument {
  const edited = structuredClone(document);
  edited.metadata = { ...edited.metadata, description: 'Now with a fact-checking step.' };
  edited.nodes.splice(1, 0, checkingNode());
  edited.edges.splice(
    0,
    0,
    { from: 'redigir', to: 'checar', condition: 'sempre' } as GraphDocument['edges'][number],
    { from: 'checar', to: 'revisar', condition: 'sempre' } as GraphDocument['edges'][number],
  );
  return edited;
}

/* ----------------------------------------------------------------- AT6 */

test('AT6 — a change to metadata.description alone creates a version whose id is the file’s hash', { timeout: 180_000 }, async (t) => {
  const { plane, area } = await seeded(t, 'metadata');
  const before = await currentGraph(plane);
  const file = path.join(area, 'edited.json');
  const document = minimalGraph();
  document.metadata = { ...document.metadata, description: 'A different description of the whole graph.' };
  write(file, document);

  const result = await propose(plane, file);

  assert.equal(result.code, 0, show(result));
  assert.doesNotMatch(result.stdout, /no change to propose/);
  const after = await currentGraph(plane);
  assert.notEqual(after.current_version_id, before.current_version_id);
  assert.equal(after.current_version_id, hashSnapshot(document));
  assert.equal((await versions(plane)).length, 2);
});

/* ----------------------------------------------------------------- AT7 */

test('AT7 — an edited factory bundle proposed onto its lineage ends on the id a fresh import gets', { timeout: 240_000 }, async (t) => {
  const area = temporaryArea(t, 'cartografo-t1594-bundle-');
  const directory = path.join(area, 'bundle');
  cpSync(FACTORY_BUNDLE, directory, { recursive: true });

  const upgraded = await startControlPlane(t, { databasePath: path.join(area, 'upgraded.db') });
  const imported = await runCli(['import', directory, '--url', upgraded.url], { token: upgraded.token });
  assert.equal(imported.code, 0, show(imported));

  // A graph-level field, a node inserted mid-array with the edges that keep it
  // sound, and an edge moved to the front.
  const graphFile = path.join(directory, 'graph.json');
  const graph = readJson<Json>(graphFile);
  graph.metadata = { ...(graph.metadata as Json), description: 'Edited by t1594: integration runs twice.' };
  const nodes = graph.nodes as Json[];
  const integrate = nodes.find((node) => node.id === 'integrate');
  assert.ok(integrate !== undefined, 'the factory graph changed: node "integrate" is gone');
  const again = { ...structuredClone(integrate), id: 'integrate-again', description: 'Integrates once more.' };
  nodes.splice(nodes.indexOf(integrate) + 1, 0, again);
  const edges = graph.edges as Json[];
  const toTest = edges.findIndex((edge) => edge.from === 'integrate' && edge.to === 'test');
  assert.ok(toTest !== -1, 'the factory graph changed: edge integrate → test is gone');
  edges.splice(
    toTest,
    1,
    { ...edges[toTest], to: 'integrate-again' },
    { ...edges[toTest], from: 'integrate-again' },
  );
  const rework = edges.findIndex((edge) => edge.from === 'test' && edge.to === 'develop');
  assert.ok(rework !== -1, 'the factory graph changed: edge test → develop is gone');
  edges.unshift(...edges.splice(rework, 1));
  write(graphFile, graph);

  const result = await propose(upgraded, directory);
  assert.equal(result.code, 0, show(result));

  const fresh = await startControlPlane(t, { databasePath: path.join(area, 'fresh.db') });
  const reimported = await runCli(['import', directory, '--url', fresh.url], { token: fresh.token });
  assert.equal(reimported.code, 0, show(reimported));
  const freshId = (await currentGraph(fresh, FACTORY_CLASS)).current_version_id;

  assert.equal((await currentGraph(upgraded, FACTORY_CLASS)).current_version_id, freshId);
  assert.match(reimported.stdout, new RegExp(String(freshId).replace(':', '\\:')));
});

/* ----------------------------------------------------------------- AT8 */

test('AT8 — a lineage diverged the old way converges to the file’s hash, and then has nothing to propose', { timeout: 180_000 }, async (t) => {
  const { plane, area } = await seeded(t, 'diverged');
  const base = await currentGraph(plane);
  const loaded = await snapshotOf(plane, String(base.current_version_id));
  const edited = insertedMidArray(loaded);

  // The old way: a proposal built from diffGraphs alone, so the new node sits
  // at the end and metadata is stale.
  const created = await request<{ proposal: { id: number } }>(plane, 'POST', '/v1/proposals?project_id=1', {
    graph_id: CLASS,
    target_version: base.current_version_id,
    operations: diffGraphs(loaded, edited),
    evidence: { source: 'test' },
    expected_metric: { nome: 'none', direcao: 'sobe', de: 0, para: 0 },
  });
  const id = created.proposal.id;
  await request(plane, 'POST', `/v1/proposals/${id}/approve?project_id=1`, {}, 200);
  await request(plane, 'POST', `/v1/proposals/${id}/apply?project_id=1`, {}, 200);
  const diverged = await currentGraph(plane);
  assert.notEqual(diverged.current_version_id, hashSnapshot(edited), 'the fixture really diverged');

  const file = path.join(area, 'edited.json');
  write(file, edited);
  const result = await propose(plane, file);
  assert.equal(result.code, 0, show(result));
  assert.equal((await currentGraph(plane)).current_version_id, hashSnapshot(edited));

  const again = await propose(plane, file);
  assert.equal(again.code, 0, show(again));
  assert.match(again.stdout, /no change to propose/);
});

/* ----------------------------------------------------------------- AT9 */

test('AT9 — proposing the original file after an edit returns the lineage to its base id', { timeout: 180_000 }, async (t) => {
  const { plane, area } = await seeded(t, 'return');
  const base = await currentGraph(plane);
  const original = path.join(area, 'original.json');
  write(original, minimalGraph());
  const editedFile = path.join(area, 'edited.json');
  const edited = minimalGraph();
  edited.nodes[0].description = 'Writes the note, now in two paragraphs.';
  write(editedFile, edited);

  const first = await propose(plane, editedFile);
  assert.equal(first.code, 0, show(first));
  assert.notEqual((await currentGraph(plane)).current_version_id, base.current_version_id);

  const back = await propose(plane, original);
  assert.equal(back.code, 0, show(back));
  assert.equal((await currentGraph(plane)).current_version_id, base.current_version_id);
  assert.match(back.stdout, new RegExp(`is now at ${String(base.current_version_id).replace(':', '\\:')}`));
  assert.equal((await versions(plane)).length, 2, 'graph versions still lists two');
});

/* ----------------------------------------------------------------- AT10 */

test('AT10 — --dry-run over a metadata change and a mid-array insertion prints the new lines and the resulting id', { timeout: 180_000 }, async (t) => {
  const { plane, area } = await seeded(t, 'dry-run');
  const edited = insertedMidArray(minimalGraph());
  const file = path.join(area, 'edited.json');
  write(file, edited);

  const result = await propose(plane, file, ['--dry-run']);

  assert.equal(result.code, 0, show(result));
  assert.match(result.stdout, /^~ graph: field "metadata" from /m);
  assert.match(result.stdout, /^~ node order: redigir, checar, revisar$/m);
  assert.match(result.stdout, /^~ edge order: redigir → checar, checar → revisar, redigir → revisar$/m);
  const lines = result.stdout.trim().split('\n');
  assert.equal(lines.at(-2), `resulting version: ${hashSnapshot(edited)}`);
  assert.match(String(lines.at(-1)), /^dry run: /);
  assert.equal(await proposalCount(plane), 0, 'no proposal was created');
  assert.equal((await versions(plane)).length, 1);
});

/* ----------------------------------------------------------------- AT11 */

test('AT11 — a file that repeats a node id exits 1 naming the id and creates nothing', { timeout: 180_000 }, async (t) => {
  const { plane, area } = await seeded(t, 'duplicate');
  const edited = minimalGraph();
  edited.nodes.push({ ...structuredClone(edited.nodes[1]), description: 'A second revisar.' });
  const file = path.join(area, 'edited.json');
  write(file, edited);

  const result = await propose(plane, file);

  assert.equal(result.code, 1, show(result));
  assert.match(result.stderr, /"revisar"/);
  assert.match(result.stderr, /nothing was sent to the control plane\n$/);
  assert.equal(await proposalCount(plane), 0);
  assert.equal((await versions(plane)).length, 1);
});
