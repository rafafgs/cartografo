/**
 * Every bundle's `perguntas_respondidas` item schema accepts the two keys the
 * control plane now adds (t1866).
 *
 * An answered question reaches a node as `{id, pergunta, resposta, kind,
 * context}`. The change is additive only if no registered schema closes the
 * item: a manifest whose item says `additionalProperties: false` would start
 * failing the input check of a graph that registered before the change. This
 * scan finds every such schema in the repository's bundles — it is not a
 * hand-kept sample — and holds a five-key item against each.
 *
 * Run with: `node --test tests/`
 */

import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import AjvModule from 'ajv';

const Ajv = AjvModule.default ?? AjvModule;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Every `.json` under `directory` whose name `accept` takes, repo-relative. */
function jsonFiles(directory, accept) {
  const found = [];
  const walk = (current) => {
    for (const entry of readdirSync(current)) {
      const full = path.join(current, entry);
      if (statSync(full).isDirectory()) {
        if (entry !== 'node_modules') walk(full);
      } else if (entry.endsWith('.json') && accept(entry)) {
        found.push(path.relative(ROOT, full).split(path.sep).join('/'));
      }
    }
  };
  walk(path.join(ROOT, directory));
  return found;
}

const FILES = [
  ...jsonFiles('factory-graphs', () => true),
  ...jsonFiles('specs/formats/examples', () => true),
  ...jsonFiles('notes', (name) => name.startsWith('skill-')),
].sort();

/** Every `perguntas_respondidas` schema inside `value`, with where it was found. */
function declarations(value, where, into) {
  if (Array.isArray(value)) {
    value.forEach((child, index) => declarations(child, `${where}/${index}`, into));
  } else if (value !== null && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      if (key === 'perguntas_respondidas') into.push({ where: `${where}/${key}`, schema: child });
      declarations(child, `${where}/${key}`, into);
    }
  }
  return into;
}

const FOUND = FILES.flatMap((file) =>
  declarations(JSON.parse(readFileSync(path.join(ROOT, file), 'utf8')), '', []).map((found) => ({
    file,
    ...found,
  })),
);

const ITEM = (context) => ({
  id: '7',
  pergunta: 'Which case is this?',
  resposta: 'This one.',
  kind: 'question',
  context,
});

test('t1866 AT20 — the scan finds at least the twelve registered manifests', () => {
  const manifests = new Set(
    FOUND.filter((found) => found.where.startsWith('/input/')).map((found) => found.file),
  );
  assert.ok(
    manifests.size >= 12,
    `found ${manifests.size} manifests declaring perguntas_respondidas: ${[...manifests].join(', ')}`,
  );
  assert.ok(
    FOUND.some((found) => found.file.startsWith('specs/formats/examples/')),
    'the example manifest is scanned too',
  );
});

test('t1866 AT19 — a five-key item validates against every declared item schema', () => {
  assert.ok(FOUND.length > 0, 'a glob that matches nothing proves nothing');

  const closed = [];
  for (const { file, where, schema } of FOUND) {
    const items = schema?.items;
    if (items === undefined) continue; // the list's items are not constrained at all
    const validate = new Ajv({ strict: false }).compile(items);
    // What is held is that the TWO NEW KEYS are not refused. A key the schema
    // requires beyond the three the control plane has always sent is filled in:
    // `specs/formats/examples/skill-manifest.develop.json` still requires
    // `question`/`answer`, which the projection never published — a drift older
    // than this ticket and not what this test is about.
    const filler = Object.fromEntries(
      (items.required ?? []).filter((key) => !(key in ITEM(null))).map((key) => [key, 'x']),
    );
    for (const context of ['{"case":"c-7"}', null]) {
      if (!validate({ ...filler, ...ITEM(context) })) {
        closed.push(
          `${file} ${where}: ${JSON.stringify(validate.errors)} ` +
            `(context ${context === null ? 'null' : 'string'})`,
        );
      }
    }
  }

  assert.deepEqual(
    closed,
    [],
    'these item schemas refuse `kind` or `context`: open them (do not set ' +
      '`additionalProperties: false` on a `perguntas_respondidas` item)',
  );
});
