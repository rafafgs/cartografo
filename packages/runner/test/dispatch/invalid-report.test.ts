/**
 * Unit tests for the report that is not valid JSON (t1580, AT1–AT6).
 *
 * A session can print the whole report its node asks for and still lose it to
 * one missing comma: `parseFencedJson` swallows the parse failure, and the
 * dispatch then reads "no report" — the same as a session that printed nothing.
 * These cases pin the two pieces that tell the two apart: the detector, which
 * says why the last object block of the `resultado` fence does not parse, and
 * the classification, which turns a completed session with such a block into a
 * failed attempt of its node.
 *
 * Both modules are loaded by path, so a missing piece fails as an assertion
 * naming it rather than as an import error.
 */

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import type * as InvalidReportModule from '../../src/dispatch/invalid-report.ts';
import type * as ParseNodeResultModule from '../../src/dispatch/parse-node-result.ts';
import type { Outcome } from '../../src/dispatch/report.ts';
import type { ResolvedNode } from '../../src/dispatch/resolve-node.ts';

const PACKAGE_ROOT = path.resolve(import.meta.dirname, '..', '..');

async function loadModule<T>(relative: string): Promise<T> {
  assert.ok(
    existsSync(path.join(PACKAGE_ROOT, relative)),
    `artifact does not exist yet: packages/runner/${relative}`,
  );
  return (await import(new URL(`../../${relative}`, import.meta.url).href)) as T;
}

/** The detector, asserted to exist before it is called. */
async function loadDescribe(): Promise<typeof ParseNodeResultModule.describeUnparseableReport> {
  const module = await loadModule<typeof ParseNodeResultModule>('src/dispatch/parse-node-result.ts');
  assert.equal(
    typeof module.describeUnparseableReport,
    'function',
    'parse-node-result.ts does not export describeUnparseableReport yet',
  );
  return module.describeUnparseableReport;
}

/** A session text closing with `body` inside a `resultado` fence. */
function fenced(body: string, prose = 'I read the twin and wrote the entry.'): string {
  return [prose, '```resultado', body, '```'].join('\n');
}

/** The issue's shape: a missing comma between a string and the next key. */
const MISSING_COMMA = fenced(
  ['{', '  "entries": [', '    {"reading": "the twin"', '     "part": {"id": 7}}', '  ]', '}'].join('\n'),
);

const VALID = fenced('{"entries": [{"reading": "the twin", "part": {"id": 7}}]}');

test('t1580 AT1 — a missing comma is described with its line and column', async () => {
  const describeUnparseableReport = await loadDescribe();

  const message = describeUnparseableReport(MISSING_COMMA);

  assert.ok(message !== null, 'a block that does not parse is described');
  assert.match(message, /line/, message);
  assert.match(message, /column/, message);
});

test('t1580 AT2 — a block that never closes says so', async () => {
  const describeUnparseableReport = await loadDescribe();

  const unterminated = ['Done.', '```resultado', '{"entries": [{"reading": "the twin"}', ''].join('\n');

  assert.equal(describeUnparseableReport(unterminated), 'the JSON object never closes');
});

test('t1580 AT3 — nothing to describe: valid, absent, prose, or a later valid block', async () => {
  const describeUnparseableReport = await loadDescribe();

  assert.equal(describeUnparseableReport(VALID), null, 'a valid block');
  assert.equal(describeUnparseableReport('I did the work and printed no block.'), null, 'no block');
  assert.equal(
    describeUnparseableReport('I will close with a ```resultado block once I am sure of the entry.'),
    null,
    'the fence mentioned in prose, not followed by an object',
  );
  assert.equal(
    describeUnparseableReport(`${MISSING_COMMA}\nLet me fix that.\n${VALID}`),
    null,
    'a malformed block superseded by a valid last one',
  );
});

test('t1580 AT4 — a malformed LAST block is described, and the earlier valid one is still the report', async () => {
  const describeUnparseableReport = await loadDescribe();
  const { parseNodeResult } = await loadModule<typeof ParseNodeResultModule>(
    'src/dispatch/parse-node-result.ts',
  );

  const text = `${VALID}\nAnd once more:\n${MISSING_COMMA}`;

  assert.notEqual(describeUnparseableReport(text), null, 'the last object block does not parse');
  assert.deepEqual(
    parseNodeResult(text),
    { entries: [{ reading: 'the twin', part: { id: 7 } }] },
    'the last VALID block is still the report',
  );
});

test('t1580 AT5 — the description is one line of at most 300 characters', async () => {
  const describeUnparseableReport = await loadDescribe();

  const long = 'x'.repeat(2000);
  const cases = [
    MISSING_COMMA,
    fenced(`{\n  "note": "fine",\n  "body": ${long}\n}`),
    fenced(`{\n\n  "a":\n\n\t[1,\n 2,,\n 3]\n}`),
  ];

  for (const text of cases) {
    const message = describeUnparseableReport(text);
    assert.ok(message !== null, 'each case is malformed');
    assert.doesNotMatch(message, /\n|\r|\t|\s{2}/, `one line, runs of whitespace collapsed: ${message}`);
    assert.ok(message.length <= 300, `${String(message.length)} characters: ${message}`);
  }
});

/** A node on a graph, with or without an output schema. */
function resolvedWith(outputSchema: unknown): ResolvedNode {
  return {
    versionId: 'v1',
    node: {
      id: 'implementar',
      role: 'desenvolvedor',
      node_type: 'work',
      contract: outputSchema === undefined ? {} : { output_schema: outputSchema },
    },
    edges: [{ from: 'implementar', to: 'conferir', condition: 'sempre' }],
  } as unknown as ResolvedNode;
}

const SCHEMA = { type: 'object', required: ['entries'] };

const COMPLETED: Outcome = {
  status: 'completed',
  exitCode: 0,
  usage: { input_tokens: 10, output_tokens: 20 } as unknown as Outcome['usage'],
  models: ['claude-opus-5-5'],
};

test('t1580 AT6 — the classification reclassifies only a completed session with an unparseable report', async () => {
  const { classifyInvalidReport } = await loadModule<typeof InvalidReportModule>(
    'src/dispatch/invalid-report.ts',
  );

  // The positive case first, so that "untouched" below is not vacuous.
  const reclassified = classifyInvalidReport(COMPLETED, resolvedWith(SCHEMA), MISSING_COMMA);
  assert.equal(reclassified.outcome.status, 'failed');
  assert.equal(reclassified.outcome.failureKind, 'invalid_report');
  assert.equal(reclassified.outcome.exitCode, 0, 'the exit code is the engine’s');
  assert.deepEqual(reclassified.outcome.usage, COMPLETED.usage, 'usage as the engine reported it');
  assert.deepEqual(reclassified.outcome.models, COMPLETED.models, 'models as the engine reported them');
  assert.ok(typeof reclassified.error === 'string' && reclassified.error.length > 0);

  const question = [
    '```input-request',
    JSON.stringify({ question: 'Which part does this reading belong to?' }),
    '```',
  ].join('\n');

  const untouched: Array<[string, Outcome, ResolvedNode | null, string]> = [
    ['the engine did not complete', { status: 'failed', exitCode: 1 }, resolvedWith(SCHEMA), MISSING_COMMA],
    ['no resolved node', COMPLETED, null, MISSING_COMMA],
    ['a node with no output_schema', COMPLETED, resolvedWith(undefined), MISSING_COMMA],
    ['an empty output_schema', COMPLETED, resolvedWith({}), MISSING_COMMA],
    ['a usable report', COMPLETED, resolvedWith(SCHEMA), `${VALID}\n${MISSING_COMMA}`],
    ['the session also asked a question', COMPLETED, resolvedWith(SCHEMA), `${MISSING_COMMA}\n${question}`],
  ];

  for (const [why, outcome, resolved, output] of untouched) {
    const result = classifyInvalidReport(outcome, resolved, output);
    assert.equal(result.outcome, outcome, `${why}: the outcome is the same object`);
    assert.equal(result.error, undefined, `${why}: no error`);
  }
});
