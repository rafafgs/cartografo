/**
 * Acceptance tests of the whole-document diff (t1594, FR1-FR7).
 *
 * `diffGraphs` diffs only `nodes` and `edges`, and `applyOperations` appends
 * whatever it adds, so the version a `graph propose` ended on was not the hash
 * of the file it was given: a change to `metadata` was dropped, and a node
 * inserted mid-array landed at the end. `diffDocuments` closes both gaps with
 * three operation types — `change_graph_field`, `reorder_nodes` and
 * `reorder_edges` — and the property every case here checks is FR6's:
 * applying the diff to `from` hashes to `to` (without `project_id`, with
 * `from`'s own `problem_class` and `lineage`).
 *
 * The modules are loaded on demand, so a missing export is an assertion that
 * names it rather than an import error.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import type * as DiffModule from '../src/domain/diff.ts';
import type { GraphDocument, GraphEdge, GraphNode } from '../src/domain/graph.ts';
import { hashSnapshot } from '../src/domain/hash.ts';
import type * as OperationsModule from '../src/domain/operations.ts';

const PACKAGE_ROOT = path.resolve(import.meta.dirname, '..');
const REPO_ROOT = path.resolve(PACKAGE_ROOT, '..', '..');
const MINIMAL_EXAMPLE = path.join(REPO_ROOT, 'schema', 'examples', 'graph-valid-minimal.json');

type Json = Record<string, unknown>;
type Operation = OperationsModule.Operation;

async function loadOperations(): Promise<typeof OperationsModule> {
  return (await import(new URL('../src/domain/operations.ts', import.meta.url).href)) as typeof OperationsModule;
}

/** `diffDocuments`, or an assertion naming it when it is not exported yet. */
async function loadDiffDocuments(): Promise<(from: GraphDocument, to: GraphDocument) => Operation[]> {
  const module = (await import(new URL('../src/domain/diff.ts', import.meta.url).href)) as typeof DiffModule &
    Json;
  const found = module.diffDocuments;
  assert.equal(typeof found, 'function', 'packages/core/src/domain/diff.ts does not export diffDocuments yet');
  return found as (from: GraphDocument, to: GraphDocument) => Operation[];
}

function minimalGraph(): GraphDocument {
  return JSON.parse(readFileSync(MINIMAL_EXAMPLE, 'utf8')) as GraphDocument;
}

/** A third node, for insertions. */
function newNode(id = 'checar'): GraphNode {
  return {
    id,
    role: 'revisor',
    node_type: 'work',
    description: 'Checks each claim of the note.',
    contract: {
      input_schema: { type: 'object' },
      output_schema: { type: 'object' },
      checks: [{ type: 'deterministic', command: 'true', description: 'Always passes.' }],
    },
  } as unknown as GraphNode;
}

function edge(from: string, to: string, condition = 'sempre'): GraphEdge {
  return { from, to, condition } as GraphEdge;
}

/** The minimal graph with a second edge, so an edge can go in between. */
function twoEdgeGraph(): GraphDocument {
  const document = minimalGraph();
  document.edges.push(edge('revisar', 'redigir', 'refazer'));
  return document;
}

/** FR6: the hash the applied diff has to reach. */
function expectedHash(from: GraphDocument, to: GraphDocument): string {
  const expected = structuredClone(to) as Json;
  delete expected.project_id;
  for (const key of ['problem_class', 'lineage']) {
    if (Object.hasOwn(from, key)) expected[key] = structuredClone((from as Json)[key]);
    else delete expected[key];
  }
  return hashSnapshot(expected);
}

/** Every operation survives JSON and validates, and the applied diff hits FR6's hash. */
async function assertRoundTrip(from: GraphDocument, to: GraphDocument, operations: Operation[]): Promise<void> {
  const { applyOperations, validateOperation } = await loadOperations();
  const stored = JSON.parse(JSON.stringify(operations)) as Operation[];
  for (const operation of stored) {
    const report = validateOperation(operation);
    assert.ok(report.valid, `${JSON.stringify(operation)} → ${JSON.stringify(report.errors)}`);
  }
  assert.equal(hashSnapshot(applyOperations(from, stored)), expectedHash(from, to));
}

function types(operations: Operation[]): string[] {
  return operations.map((operation) => operation.type);
}

/* ----------------------------------------------------------------- AT1 */

/** Two distinct values for each root field the diff has to carry. */
const ROOT_FIELDS: Array<{ field: string; one: unknown; two: unknown }> = [
  { field: 'metadata', one: { name: 'one' }, two: { name: 'two', description: 'changed' } },
  { field: 'project', one: { repo: '.' }, two: { repo: '.', main_branch: 'main' } },
  { field: 'capability', one: { tier: 'fast' }, two: { tier: 'strong' } },
  { field: 'max_consecutive_failures', one: 3, two: 5 },
  {
    field: 'custom_fields',
    one: [],
    two: [{ key: 'priority', type: 'string', label: 'Priority' }],
  },
  { field: 'hooks', one: [], two: [{ on: 'job.created', run: 'echo hi' }] },
  { field: 'initial_node', one: 'redigir', two: 'revisar' },
  { field: 'final_nodes', one: ['revisar'], two: ['redigir', 'revisar'] },
  { field: 'x_future_root_key', one: { a: 1 }, two: null },
];

function withField(document: GraphDocument, field: string, value: unknown): GraphDocument {
  const copy = structuredClone(document) as Json;
  if (value === undefined) delete copy[field];
  else copy[field] = structuredClone(value);
  return copy as GraphDocument;
}

test('AT1 — a set, change or removal of a root field is exactly one change_graph_field that round-trips', async () => {
  const diffDocuments = await loadDiffDocuments();

  for (const { field, one, two } of ROOT_FIELDS) {
    const cases: Array<{ mode: string; from: GraphDocument; to: GraphDocument }> = [
      { mode: 'set', from: withField(minimalGraph(), field, undefined), to: withField(minimalGraph(), field, one) },
      { mode: 'change', from: withField(minimalGraph(), field, one), to: withField(minimalGraph(), field, two) },
      { mode: 'removal', from: withField(minimalGraph(), field, one), to: withField(minimalGraph(), field, undefined) },
    ];

    for (const { mode, from, to } of cases) {
      const operations = diffDocuments(from, to);
      const label = `${field} (${mode})`;
      assert.deepEqual(types(operations), ['change_graph_field'], label);
      const operation = operations[0] as unknown as Json;
      assert.equal(operation.field, field, label);
      // An absent side is an omitted key, never a key holding `undefined`.
      assert.equal(Object.hasOwn(operation, 'from'), mode !== 'set', `${label}: from`);
      assert.equal(Object.hasOwn(operation, 'to'), mode !== 'removal', `${label}: to`);
      await assertRoundTrip(from, to, operations);
    }
  }
});

test('AT1 — several root fields at once come out sorted by field name', async () => {
  const diffDocuments = await loadDiffDocuments();
  const from = minimalGraph();
  const to = withField(withField(withField(minimalGraph(), 'metadata', { name: 'x' }), 'hooks', []), 'capability', {
    tier: 'fast',
  });

  const operations = diffDocuments(from, to);
  assert.deepEqual(
    operations.map((operation) => (operation as unknown as Json).field),
    ['capability', 'hooks', 'metadata'],
  );
  await assertRoundTrip(from, to, operations);
});

/* ----------------------------------------------------------------- AT2 */

test('AT2 — a node inserted at the front yields a reorder_nodes and the expected hash', async () => {
  const diffDocuments = await loadDiffDocuments();
  const from = minimalGraph();
  const to = minimalGraph();
  to.nodes.unshift(newNode());
  to.edges.push(edge('checar', 'redigir'));

  const operations = diffDocuments(from, to);
  assert.equal(types(operations).at(-1), 'reorder_nodes', JSON.stringify(types(operations)));
  assert.ok(!types(operations).includes('reorder_edges'), 'the added edge goes at the end, where the file has it too');
  const reorder = operations.at(-1) as unknown as Json;
  assert.deepEqual(reorder.to, ['checar', 'redigir', 'revisar']);
  assert.deepEqual(reorder.from, ['redigir', 'revisar', 'checar']);
  await assertRoundTrip(from, to, operations);
});

test('AT2 — a node inserted in the middle yields a reorder_nodes and the expected hash', async () => {
  const diffDocuments = await loadDiffDocuments();
  const from = minimalGraph();
  const to = minimalGraph();
  to.nodes.splice(1, 0, newNode());
  to.edges.push(edge('redigir', 'checar'), edge('checar', 'revisar'));

  const operations = diffDocuments(from, to);
  assert.deepEqual(types(operations), ['add_node', 'add_edge', 'add_edge', 'reorder_nodes']);
  assert.deepEqual((operations[3] as unknown as Json).to, ['redigir', 'checar', 'revisar']);
  await assertRoundTrip(from, to, operations);
});

test('AT2 — an edge inserted mid-list yields a reorder_edges and the expected hash', async () => {
  const diffDocuments = await loadDiffDocuments();
  const from = twoEdgeGraph();
  from.nodes.push(newNode());
  const to = structuredClone(from);
  to.edges.splice(1, 0, edge('redigir', 'checar'));

  const operations = diffDocuments(from, to);
  assert.deepEqual(types(operations), ['add_edge', 'reorder_edges']);
  assert.deepEqual((operations[1] as unknown as Json).to, [
    { from: 'redigir', to: 'revisar' },
    { from: 'redigir', to: 'checar' },
    { from: 'revisar', to: 'redigir' },
  ]);
  await assertRoundTrip(from, to, operations);
});

/* ----------------------------------------------------------------- AT3 */

test('AT3 — a pure reorder of nodes and of edges yields only the two reorder operations', async () => {
  const diffDocuments = await loadDiffDocuments();
  const from = twoEdgeGraph();
  const to = structuredClone(from);
  to.nodes.reverse();
  to.edges.reverse();

  const operations = diffDocuments(from, to);
  assert.deepEqual(types(operations), ['reorder_nodes', 'reorder_edges']);
  await assertRoundTrip(from, to, operations);
});

test('AT3 — a node_type change on the first node keeps it first', async () => {
  const diffDocuments = await loadDiffDocuments();
  const { applyOperations } = await loadOperations();
  const from = minimalGraph();
  const to = minimalGraph();
  to.nodes[0].node_type = 'gate';

  const operations = diffDocuments(from, to);
  assert.deepEqual(types(operations), ['remove_node', 'add_node', 'reorder_nodes']);
  assert.equal(applyOperations(from, operations).nodes[0].id, 'redigir');
  await assertRoundTrip(from, to, operations);
});

test('AT3 — a node capability change on the first node keeps it first', async () => {
  const diffDocuments = await loadDiffDocuments();
  const { applyOperations } = await loadOperations();
  const from = minimalGraph();
  const to = minimalGraph();
  (to.nodes[0] as unknown as Json).capability = { tier: 'strong' };

  const operations = diffDocuments(from, to);
  assert.deepEqual(types(operations), ['remove_node', 'add_node', 'reorder_nodes']);
  assert.equal(applyOperations(from, operations).nodes[0].id, 'redigir');
  await assertRoundTrip(from, to, operations);
});

test('AT3 — two parallel edges with the same ends are reordered by occurrence', async () => {
  const diffDocuments = await loadDiffDocuments();
  const from = minimalGraph();
  from.edges.push(edge('redigir', 'revisar', 'outra'), edge('revisar', 'redigir', 'refazer'));
  const to = structuredClone(from);
  to.edges = [to.edges[2], to.edges[0], to.edges[1]];

  const operations = diffDocuments(from, to);
  assert.deepEqual(types(operations), ['reorder_edges']);
  await assertRoundTrip(from, to, operations);
});

/* ----------------------------------------------------------------- AT4 */

test('AT4 — problem_class, lineage and project_id are never diffed; identical documents give nothing', async () => {
  const diffDocuments = await loadDiffDocuments();

  const renamed = minimalGraph();
  renamed.problem_class = 'another-class';
  assert.deepEqual(diffDocuments(minimalGraph(), renamed), [], 'problem_class');

  const variant = minimalGraph();
  variant.lineage = { type: 'variante', base_class: 'nota-curta' };
  assert.deepEqual(diffDocuments(minimalGraph(), variant), [], 'lineage');

  const scoped = minimalGraph() as Json;
  scoped.project_id = 2;
  assert.deepEqual(diffDocuments(minimalGraph(), scoped as GraphDocument), [], 'project_id');

  assert.deepEqual(diffDocuments(minimalGraph(), minimalGraph()), [], 'identical');

  // Key order carries no meaning: the same document written in another order.
  const reordered = Object.fromEntries(Object.entries(minimalGraph()).reverse()) as GraphDocument;
  assert.deepEqual(diffDocuments(minimalGraph(), reordered), [], 'key order');
});

/* ----------------------------------------------------------------- AT5 */

test('AT5 — change_graph_field is refused for each reserved field and for neither side', async () => {
  const { validateOperation } = await loadOperations();

  for (const field of ['problem_class', 'lineage', 'nodes', 'edges', 'project_id', '__proto__', '', 7]) {
    const report = validateOperation({
      type: 'change_graph_field',
      field,
      to: 'x',
      inverse: { type: 'change_graph_field', field, from: 'x' },
    });
    assert.equal(report.valid, false, String(field));
    assert.ok(
      report.errors.some((error) => error.code === 'field_not_changeable'),
      `${String(field)}: ${JSON.stringify(report.errors)}`,
    );
  }

  const neither = validateOperation({
    type: 'change_graph_field',
    field: 'metadata',
    inverse: { type: 'change_graph_field', field: 'metadata', from: {} },
  });
  assert.ok(neither.errors.some((error) => error.code === 'missing_required_field'), JSON.stringify(neither));

  const otherField = validateOperation({
    type: 'change_graph_field',
    field: 'metadata',
    to: {},
    inverse: { type: 'change_graph_field', field: 'hooks', from: {} },
  });
  assert.ok(otherField.errors.some((error) => error.code === 'incompatible_inverse'), JSON.stringify(otherField));

  // `null` is an ordinary value, not an absent side.
  const toNull = validateOperation({
    type: 'change_graph_field',
    field: 'metadata',
    to: null,
    inverse: { type: 'change_graph_field', field: 'metadata', from: null },
  });
  assert.deepEqual(toNull, { valid: true, errors: [] });
});

test('AT5 — removing a root field the snapshot does not have throws unknown_field', async () => {
  const { applyOperations, ApplicationError } = await loadOperations();
  assert.throws(
    () =>
      applyOperations(minimalGraph(), [
        {
          type: 'change_graph_field',
          field: 'hooks',
          from: [],
          inverse: { type: 'change_graph_field', field: 'hooks', to: [] },
        } as unknown as Operation,
      ]),
    (error: unknown) => error instanceof ApplicationError && error.code === 'unknown_field',
  );
});

test('AT5 — a reorder with an empty list or a malformed entry is invalid_field', async () => {
  const { validateOperation } = await loadOperations();
  const bad: unknown[] = [
    { type: 'reorder_nodes', from: [], to: ['a'], inverse: { type: 'reorder_nodes', from: ['a'], to: [] } },
    { type: 'reorder_nodes', from: ['a'], to: [''], inverse: { type: 'reorder_nodes', from: [''], to: ['a'] } },
    {
      type: 'reorder_edges',
      from: [{ from: 'a', to: 'b' }],
      to: [{ from: 'a' }],
      inverse: { type: 'reorder_edges', from: [{ from: 'a' }], to: [{ from: 'a', to: 'b' }] },
    },
  ];
  for (const operation of bad) {
    const report = validateOperation(operation);
    assert.ok(report.errors.some((error) => error.code === 'invalid_field'), JSON.stringify(report));
  }
});

test('AT5 — a reorder naming the wrong nodes or edges throws order_mismatch', async () => {
  const { applyOperations, ApplicationError } = await loadOperations();
  const isMismatch = (error: unknown): boolean => error instanceof ApplicationError && error.code === 'order_mismatch';
  const reorderNodes = (to: string[]): Operation =>
    ({
      type: 'reorder_nodes',
      from: ['redigir', 'revisar'],
      to,
      inverse: { type: 'reorder_nodes', from: to, to: ['redigir', 'revisar'] },
    }) as unknown as Operation;
  const reorderEdges = (to: Array<{ from: string; to: string }>): Operation =>
    ({
      type: 'reorder_edges',
      from: [{ from: 'redigir', to: 'revisar' }],
      to,
      inverse: { type: 'reorder_edges', from: to, to: [{ from: 'redigir', to: 'revisar' }] },
    }) as unknown as Operation;

  for (const to of [['redigir', 'ghost'], ['revisar'], ['revisar', 'revisar'], ['revisar', 'redigir', 'ghost']]) {
    assert.throws(() => applyOperations(minimalGraph(), [reorderNodes(to)]), isMismatch, JSON.stringify(to));
  }
  for (const to of [
    [{ from: 'revisar', to: 'redigir' }],
    [
      { from: 'redigir', to: 'revisar' },
      { from: 'redigir', to: 'revisar' },
    ],
  ]) {
    assert.throws(() => applyOperations(minimalGraph(), [reorderEdges(to)]), isMismatch, JSON.stringify(to));
  }
  // An edge left unmatched is a mismatch too.
  assert.throws(
    () =>
      applyOperations(twoEdgeGraph(), [
        {
          type: 'reorder_edges',
          from: [{ from: 'redigir', to: 'revisar' }],
          to: [{ from: 'redigir', to: 'revisar' }],
          inverse: {
            type: 'reorder_edges',
            from: [{ from: 'redigir', to: 'revisar' }],
            to: [{ from: 'redigir', to: 'revisar' }],
          },
        } as unknown as Operation,
      ]),
    isMismatch,
  );
});

test('AT5 — each new type applied and then its inverse applied restores the original hash', async () => {
  const diffDocuments = await loadDiffDocuments();
  const { applyOperations } = await loadOperations();

  const from = twoEdgeGraph();
  const pairs: Array<{ label: string; to: GraphDocument; type: string }> = [
    { label: 'set', to: withField(from, 'hooks', []), type: 'change_graph_field' },
    { label: 'change', to: withField(from, 'metadata', { name: 'other' }), type: 'change_graph_field' },
    { label: 'removal', to: withField(from, 'custom_fields', undefined), type: 'change_graph_field' },
  ];
  const nodesReversed = structuredClone(from);
  nodesReversed.nodes.reverse();
  pairs.push({ label: 'nodes', to: nodesReversed, type: 'reorder_nodes' });
  const edgesReversed = structuredClone(from);
  edgesReversed.edges.reverse();
  pairs.push({ label: 'edges', to: edgesReversed, type: 'reorder_edges' });

  for (const { label, to, type } of pairs) {
    const operations = diffDocuments(from, to);
    assert.deepEqual(types(operations), [type], label);
    const forward = applyOperations(from, operations);
    assert.notEqual(hashSnapshot(forward), hashSnapshot(from), label);
    const inverse = operations[0].inverse as unknown as Json;
    const back = applyOperations(forward, [{ ...inverse, inverse: operations[0] } as unknown as Operation]);
    assert.equal(hashSnapshot(back), hashSnapshot(from), label);
  }
});
