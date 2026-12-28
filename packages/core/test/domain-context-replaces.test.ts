/**
 * A report that replaces the node's earlier one, in the pure merge (t2827).
 *
 * `buildNodeInput` receives, per opted-in node, the keys its pinned skill
 * declares (`replacedKeys`). Before such a report is merged, every declared key
 * it does not carry leaves the bucket. A node that is not in the map merges
 * exactly as it always did, which is what the guards below pin.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildNodeInput,
  type ContextSources,
  type ProjectedOutput,
} from '../src/domain/context.ts';

/** Two writers of one bucket; only `repair` is in the default `replacedKeys`. */
const SNAPSHOT = {
  nodes: [
    { id: 'repair', contract: { produces: 'draft', replaces_earlier_report: true } },
    { id: 'annotate', contract: { produces: 'draft' } },
  ],
};

const REPLACED = new Map([['repair', ['a', 'b']]]);

/** One completed report per `[node, output]` pair, closing in the order given. */
function reports(...walk: Array<[string, Record<string, unknown> | null]>): ProjectedOutput[] {
  return walk.map(([nodeId, output], index) => ({
    node_id: nodeId,
    output,
    finished_at: `2026-12-28T0${String(index)}:00:00.000Z`,
    session_id: index + 1,
  }));
}

/** `input.draft` after the walk. */
function draftAfter(
  walk: Array<[string, Record<string, unknown> | null]>,
  replacedKeys: ContextSources['replacedKeys'] = REPLACED,
): unknown {
  return buildNodeInput({
    job: { id: 1, title: 'a job', body: null, fields: null },
    snapshot: SNAPSHOT,
    outputs: reports(...walk),
    answered: [],
    traversal: { nodes_visited: [], entered_at: '2026-12-28T00:00:00.000Z' },
    replacedKeys,
  }).draft;
}

test('t2827 AT7 — a declared key the second report leaves out leaves the bucket', () => {
  assert.deepEqual(
    draftAfter([
      ['repair', { a: 1, b: 2 }],
      ['repair', { a: 3 }],
    ]),
    { a: 3 },
  );
});

test('t2827 AT8 — a key another node wrote and this one does not declare survives (guard)', () => {
  assert.deepEqual(
    draftAfter([
      ['repair', { a: 1, b: 2 }],
      ['annotate', { note: 'kept' }],
      ['repair', { a: 3, b: 4 }],
    ]),
    { a: 3, b: 4, note: 'kept' },
  );
});

test('t2827 AT9 — an empty value is a value the report carries', () => {
  for (const empty of [null, [], '', false, 0]) {
    assert.deepEqual(
      draftAfter([
        ['repair', { a: 1, b: [2] }],
        ['repair', { a: 3, b: empty }],
      ]),
      { a: 3, b: empty },
      JSON.stringify(empty),
    );
  }
});

test('t2827 AT10 — a null output removes nothing, an empty report removes every declared key', () => {
  const walk: Array<[string, Record<string, unknown> | null]> = [
    ['annotate', { note: 'kept' }],
    ['repair', { a: 1, b: 2 }],
  ];

  assert.deepEqual(draftAfter([...walk, ['repair', null]]), { a: 1, b: 2, note: 'kept' });
  assert.deepEqual(draftAfter([...walk, ['repair', {}]]), { note: 'kept' });
});

test('t2827 AT11 — the opted-in node decides a shared key, whoever wrote it', () => {
  assert.deepEqual(
    draftAfter([
      ['annotate', { a: 1, b: 2 }],
      ['repair', { a: 3 }],
    ]),
    { a: 3 },
    'removed on the first report of the opted-in node too',
  );
  assert.deepEqual(
    draftAfter([
      ['repair', { a: 1, b: 2 }],
      ['repair', { a: 3 }],
      ['annotate', { b: 9 }],
    ]),
    { a: 3, b: 9 },
    'a later report from any node writes it again',
  );
  assert.deepEqual(
    draftAfter([
      ['repair', { a: 1, b: 2 }],
      ['annotate', { a: 3 }],
    ]),
    { a: 3, b: 2 },
    'the node without the opt-in removes nothing',
  );
});

test('t2827 AT12 — a key left out and reported again is back with the new value', () => {
  assert.deepEqual(
    draftAfter([
      ['repair', { a: 1, b: 'first' }],
      ['repair', { a: 2 }],
      ['repair', { a: 3, b: 'third' }],
    ]),
    { a: 3, b: 'third' },
  );
});
