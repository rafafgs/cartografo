/**
 * The ways a question is asked and answered, held against the source (t1866).
 *
 * An answered question reaches a graph with the `kind` and `context` its asker
 * gave, through one projection. That promise is only as good as the list of ways
 * in: so the list is closed here. A new caller of `POST /v1/input-requests`, or
 * a new route that answers one, fails this test until it is added to the list
 * AND its coverage is looked at — which is the point.
 */

import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { PACKAGE_ROOT } from './support.ts';

const PACKAGES_ROOT = path.join(PACKAGE_ROOT, '..');

/** Every non-test source file of every package, repo-relative with forward slashes. */
function sourceFiles(): string[] {
  const found: string[] = [];
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory)) {
      const full = path.join(directory, entry);
      if (statSync(full).isDirectory()) {
        if (entry !== 'node_modules') walk(full);
      } else if (full.endsWith('.ts')) {
        found.push(path.relative(path.join(PACKAGES_ROOT, '..'), full).split(path.sep).join('/'));
      }
    }
  };
  for (const name of readdirSync(PACKAGES_ROOT)) {
    const src = path.join(PACKAGES_ROOT, name, 'src');
    try {
      if (statSync(src).isDirectory()) walk(src);
    } catch {
      // A package with no `src` has no source to scan.
    }
  }
  return found.sort();
}

function read(relative: string): string {
  return readFileSync(path.join(PACKAGES_ROOT, '..', relative), 'utf8');
}

/** The URL is the last thing in the string, then a `'POST'` or `method: 'POST'`. */
const POSTS_AN_INPUT_REQUEST = /\/v1\/input-requests[`']\s*,\s*(?:'POST'|\{\s*method:\s*'POST')/;

test('t1866 AT16 — exactly four files ask a question through POST /v1/input-requests', () => {
  const askers = sourceFiles().filter((file) => POSTS_AN_INPUT_REQUEST.test(read(file)));

  assert.deepEqual(
    askers,
    [
      'packages/core/src/cli/skill-import.ts',
      'packages/runner/src/dispatch/report.ts',
      'packages/runner/src/dispatch/routing.ts',
      'packages/runner/src/mcp/write-external-outputs.ts',
    ],
    'a new way of asking a question was added (or one was removed): update this list ' +
      'and check that the `context` it sends is a string the asker controls, because ' +
      'that string now reaches the graph as `perguntas_respondidas[].context` (t1866)',
  );
});

test('t1866 AT17 — exactly two routes answer a question, and both end in the same projection', () => {
  const routes = read('packages/core/src/routes/input-requests.ts');
  const registered = [
    ...routes.matchAll(/app\.(patch|put|post|delete)\(\s*'(\/input-requests\/[^']+)'/g),
  ].map((match) => `${match[1].toUpperCase()} ${match[2]}`);

  assert.deepEqual(registered, [
    'PATCH /input-requests/:id/answer',
    'PATCH /input-requests/:id/auto-resolution',
  ]);

  // Both write through `answer()`, the one writer of `status = 'answered'`.
  const repository = read('packages/core/src/repositories/input-request.ts');
  assert.equal(
    [...repository.matchAll(/SET status = 'answered'/g)].length,
    1,
    'a second place that writes `answered` is a way of answering this test does not know',
  );

  // And the projection reads only that status, so both reach it.
  assert.match(
    read('packages/core/src/routes/jobs.ts'),
    /listInputRequests\(db,\s*\{\s*status:\s*'answered',\s*job_id:\s*id\s*\}\)/,
  );
});
