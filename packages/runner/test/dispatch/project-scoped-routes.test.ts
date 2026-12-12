/**
 * Acceptance test for the table of project-scoped reads not drifting (t1961, AT5).
 *
 * The table is data in `src/dispatch/project-scoped-routes.ts`; the truth is the
 * control plane, which answers `404 unknown_project` to a `project_id` nobody
 * owns on exactly the routes that call `requireProject`. A new such route fails
 * this test until it is added to the table, and a table entry whose route no
 * longer guards fails it too.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { PROJECT_SCOPED_READS } from '../../src/dispatch/project-scoped-routes.ts';
import { probeGuardedReads } from './guarded-routes-probe.ts';

test('t1961 AT5 — the table equals what the live control plane guards, in both directions', async (t) => {
  const { allGets, guarded } = await probeGuardedReads(t);

  // Self-proof: a probe that matches nothing, or everything, cannot pass.
  assert.ok(guarded.includes('GET /jobs/{id}/events'), 'the probe sees the timeline read');
  assert.ok(guarded.includes('GET /input-requests'), 'the probe sees the questions read');
  assert.ok(allGets.includes('GET /runners') && !guarded.includes('GET /runners'));
  assert.ok(allGets.includes('GET /projects') && !guarded.includes('GET /projects'));

  const table = new Set(PROJECT_SCOPED_READS);
  const derived = new Set(guarded);
  const missing = guarded.filter((route) => !table.has(route));
  const stale = PROJECT_SCOPED_READS.filter((route) => !derived.has(route));
  assert.deepEqual(
    missing,
    [],
    `the control plane guards these routes and the table does not list them: ${missing.join(', ')}`,
  );
  assert.deepEqual(
    stale,
    [],
    `the table lists these routes and the control plane does not guard them: ${stale.join(', ')}`,
  );
});
