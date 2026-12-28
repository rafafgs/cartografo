/**
 * A report that replaces the node's earlier one, in the conversation (t2827).
 *
 * `buildConversation` keeps a second copy of the bucket merge, narrowed to
 * `graph` and `skills`. It has to drop what `buildNodeInput` drops, or the page
 * shows a map the next session is not given.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildConversation,
  type ConversationSources,
  type ProjectedSessionState,
} from '../src/domain/conversation.ts';

const SNAPSHOT = {
  nodes: [
    { id: 'interview', contract: { produces: 'interview', replaces_earlier_report: true } },
    { id: 'review', contract: { produces: 'interview' } },
    { id: 'import', contract: { produces: 'imported' } },
  ],
};

const REPLACED = new Map([['interview', ['done', 'graph', 'skills']]]);

const GRAPH = { nodes: [{ id: 'one' }] };
const SKILLS = [{ id: 'skill-one' }];

/** The draft after completed sessions reported these, in this order. */
function draftAfter(
  walk: Array<[string, Record<string, unknown> | null]>,
  over: Partial<ConversationSources> = {},
): unknown {
  const sessions: ProjectedSessionState[] = walk.map(([nodeId, output], index) => ({
    id: index + 1,
    node_id: nodeId,
    status: 'completed',
    output,
    finished_at: `2026-12-28T0${String(index)}:00:00.000Z`,
    partial_text: null,
  }));
  return buildConversation({
    events: [],
    answered: [],
    pending: [],
    sessions,
    done: false,
    snapshot: SNAPSHOT,
    replacedKeys: REPLACED,
    ...over,
  }).draft;
}

test('t2827 AT17 — a later report of an opted-in node drops the map key it leaves out', () => {
  const first: [string, Record<string, unknown>] = [
    'interview',
    { done: false, graph: GRAPH, skills: SKILLS },
  ];

  assert.equal(draftAfter([first, ['interview', { done: false, skills: SKILLS }]]), null);
  assert.deepEqual(draftAfter([first, ['interview', { done: false, graph: GRAPH }]]), {
    graph: GRAPH,
  });
  assert.deepEqual(
    draftAfter([['review', { graph: GRAPH, skills: SKILLS }], ['interview', { graph: GRAPH }]]),
    { graph: GRAPH },
    'whoever wrote it, when both write the same bucket',
  );
  assert.deepEqual(
    draftAfter([first, ['interview', { draft: { graph: GRAPH, skills: SKILLS } }]]),
    { graph: GRAPH, skills: SKILLS },
    'a key named inside the retired wrapper is carried',
  );
  assert.deepEqual(
    draftAfter([first, ['interview', null]]),
    { graph: GRAPH, skills: SKILLS },
    'nothing reported removes nothing',
  );
});

test('t2827 AT18 — another bucket and a node with no opt-in keep every value (guard)', () => {
  assert.deepEqual(
    draftAfter([
      ['import', { graph: GRAPH, skills: SKILLS }],
      ['interview', { done: false }],
    ]),
    { graph: GRAPH, skills: SKILLS },
    'the standing value was written under another bucket',
  );
  assert.deepEqual(
    draftAfter([
      ['interview', { graph: GRAPH, skills: SKILLS }],
      ['review', { done: false }],
    ]),
    { graph: GRAPH, skills: SKILLS },
    'the later node did not opt in',
  );
  assert.deepEqual(
    draftAfter(
      [
        ['interview', { graph: GRAPH, skills: SKILLS }],
        ['interview', { done: false }],
      ],
      { snapshot: undefined, replacedKeys: undefined },
    ),
    { graph: GRAPH, skills: SKILLS },
    'nobody opted in',
  );
});
