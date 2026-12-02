/**
 * Acceptance tests of t1612 — the refinement overlay requires every refined
 * ticket to answer a failure-mode checklist.
 *
 * Acceptance tests derived from the happy path of a spec never ask what happens
 * when things go wrong. The requirement lives only in prose that FlowPilot
 * appends to the refinement prompt, so nothing else would notice it being
 * deleted, trimmed or appended twice: the refiner is simply told nothing.
 *
 * Run with: `node --test tests/refinement-overlay.test.mjs`
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '..');

const OVERLAY = '.flowpilot/overlays/refinement.md';

const HEADING = '### Every refined ticket answers the failure modes';

const ITEM_LINES = [
  '1. **Repetition.** The same request, answer or call twice; an answer that is ignored.',
  '2. **Scale.** Many projects, parts, nodes or writers; large graphs and inputs.',
  '3. **External refusal.** The engine (quota, login), the database, the network, a timeout.',
  '4. **Lifecycle.** Cancel, restart, retry in the middle; what is left open afterwards.',
  '5. **Silence.** If this stalls or fails, what the caller can read about it, and with what words.',
];

const REQUIRED_PHRASES = [
  'what happens, **and** what the caller sees',
  'an operator reading through it',
  '`not applicable:` followed by the reason',
  'gets an acceptance test that fails today',
  '"TDD Exceptions"',
];

/**
 * The overlay's lines. A deleted overlay reads as empty, so that each test
 * still fails on the text it misses.
 *
 * @returns {string[]}
 */
function overlayLines() {
  const file = path.join(ROOT, OVERLAY);

  return existsSync(file) ? readFileSync(file, 'utf8').split('\n') : [];
}

/**
 * The lines from the failure-mode heading up to the next `### ` heading, or the
 * end of the file.
 *
 * @returns {string[]}
 */
function sectionLines() {
  const lines = overlayLines();

  const start = lines.indexOf(HEADING);
  assert.notEqual(start, -1, `${OVERLAY} is missing the line "${HEADING}"`);

  const next = lines.findIndex((line, index) => index > start && line.startsWith('### '));

  return lines.slice(start, next === -1 ? lines.length : next);
}

/**
 * The section as one line, so that a phrase matches however it is wrapped.
 *
 * @returns {string}
 */
function collapsedSection() {
  return sectionLines().join('\n').replace(/\s+/g, ' ');
}

test('AT1 — the failure-mode heading appears exactly once', () => {
  const count = overlayLines().filter((line) => line === HEADING).length;

  assert.equal(
    count,
    1,
    `${OVERLAY} must hold the line "${HEADING}" exactly once; found it ${count} time(s)`,
  );
});

test('AT2 — the section places `## Failure modes` before the acceptance tests', () => {
  const section = collapsedSection();

  for (const phrase of ['`## Failure modes`', 'immediately before the acceptance tests']) {
    assert.ok(section.includes(phrase), `${OVERLAY} is missing "${phrase}" in its section`);
  }

  const headingLines = overlayLines().filter((line) => line.startsWith('## Failure modes'));

  assert.deepEqual(
    headingLines,
    [],
    `${OVERLAY} must name "## Failure modes" only inline: as a heading line of its own it ` +
      'would break the sections of the prompt the overlay is appended to',
  );
});

test('AT3 — the section lists the five items verbatim, once each and in order', () => {
  const lines = sectionLines();

  const positions = ITEM_LINES.map((item) => {
    const count = lines.filter((line) => line === item).length;

    assert.equal(
      count,
      1,
      `${OVERLAY} must hold the line "${item}" exactly once in its section; ` +
        `found it ${count} time(s)`,
    );

    return lines.indexOf(item);
  });

  for (let index = 1; index < positions.length; index += 1) {
    assert.ok(
      positions[index - 1] < positions[index],
      `${OVERLAY} must list "${ITEM_LINES[index - 1]}" before "${ITEM_LINES[index]}"`,
    );
  }
});

test('AT4 — the section says how each item is answered and tested', () => {
  const section = collapsedSection();

  for (const phrase of REQUIRED_PHRASES) {
    assert.ok(section.includes(phrase), `${OVERLAY} is missing "${phrase}" in its section`);
  }
});
