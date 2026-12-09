/**
 * The docs say what an answered-question item holds (t1866).
 *
 * Pins that the key phrases exist next to `perguntas_respondidas` in the three
 * documents that describe it — not their wording — so a rewrite cannot quietly
 * drop the two keys the control plane adds to every item.
 *
 * Run with: `node --test tests/`
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative) => readFileSync(path.join(ROOT, relative), 'utf8');

/** How far from a `perguntas_respondidas` mention the two keys must be named. */
const NEAR = 1500;

/** True when some mention of the key has every word in `words` within {@link NEAR}. */
function mentionedWith(text, words) {
  let from = text.indexOf('perguntas_respondidas');
  while (from !== -1) {
    const around = text.slice(Math.max(0, from - NEAR), from + NEAR);
    if (words.every((word) => word.test(around))) return true;
    from = text.indexOf('perguntas_respondidas', from + 1);
  }
  return false;
}

const KIND = /`kind`/;
const CONTEXT = /`context`/;

for (const file of [
  'docs/spec/graph.md',
  'docs/spec/human-escalation.md',
  'docs/spec/glossary-wire.md',
  'specs/formats/skill-manifest.md',
]) {
  test(`t1866 AT21 — ${file} names kind and context beside perguntas_respondidas`, () => {
    assert.ok(
      mentionedWith(read(file), [KIND, CONTEXT]),
      `${file} must say that an item of perguntas_respondidas carries \`kind\` and \`context\``,
    );
  });
}

test('t1866 AT21 — graph.md says the context is returned unchanged and is null when none was given', () => {
  const graph = read('docs/spec/graph.md');
  assert.ok(mentionedWith(graph, [/unchanged/, /`null`/, /when none was given/]));
});

test('t1866 AT21 — human-escalation.md says who can read it and how large it can be', () => {
  const escalation = read('docs/spec/human-escalation.md');
  assert.ok(mentionedWith(escalation, [/same job/, /1 MiB/, /prompt/]));
});
