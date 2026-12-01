/**
 * Unit tests of the failure-streak reason (t1541, AT1–AT4).
 *
 * The module under test is pure — no database, no clock — so the exact text a
 * person reads on a blocked job, and the durations inside it, are asserted here
 * without any timing noise.
 */

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import type * as StreakModule from '../src/domain/failure-streak.ts';

const PACKAGE_ROOT = path.resolve(import.meta.dirname, '..');
const MODULE_PATH = 'src/domain/failure-streak.ts';

/** Imports the module under test, failing with its path while it does not exist. */
async function loadStreak(): Promise<typeof StreakModule> {
  assert.ok(
    existsSync(path.join(PACKAGE_ROOT, MODULE_PATH)),
    `artifact does not exist yet: packages/core/${MODULE_PATH}`,
  );
  return (await import(
    new URL('../src/domain/failure-streak.ts', import.meta.url).href
  )) as typeof StreakModule;
}

const OPENED = '2026-11-29T10:00:00.000Z';

/** The instant `ms` milliseconds after {@link OPENED}. */
function after(ms: number): string {
  return new Date(Date.parse(OPENED) + ms).toISOString();
}

/** One session of a run. */
function session(
  id: number,
  status: string,
  timeoutReason: string | null = null,
  ms = 1000,
): StreakModule.StreakSession {
  return {
    id,
    status,
    timeout_reason: timeoutReason,
    opened_at: OPENED,
    finished_at: after(ms),
  };
}

const TAIL =
  ', which is the cap for this problem class. The job stopped here instead of going on ' +
  'being leased: every attempt costs a whole session';

test('t1541 AT1 — formatRunDuration: whole seconds, rounded down, leading zero units out', async () => {
  const { formatRunDuration } = await loadStreak();

  assert.equal(formatRunDuration(OPENED, OPENED), '0s');
  assert.equal(formatRunDuration(OPENED, after(999)), '0s', 'under one second');
  assert.equal(formatRunDuration(OPENED, after(4000)), '4s');
  assert.equal(formatRunDuration(OPENED, after(4999)), '4s', 'rounded down');
  assert.equal(formatRunDuration(OPENED, after(372_000)), '6m 12s');
  assert.equal(formatRunDuration(OPENED, after(3_600_000)), '1h 0m 0s');

  for (const [opened, finished] of [
    [OPENED, null],
    [null, OPENED],
    ['not a stamp', OPENED],
    [OPENED, 'not a stamp'],
    [after(1000), OPENED],
  ] as const) {
    assert.equal(
      formatRunDuration(opened, finished),
      'an unknown time',
      `${String(opened)} to ${String(finished)}`,
    );
  }
});

test('t1541 AT2 — three failed sessions read exactly as before', async () => {
  const { failureStreakReason } = await loadStreak();

  assert.equal(
    failureStreakReason('redigir', [
      session(1, 'failed'),
      session(2, 'failed'),
      session(3, 'failed'),
    ]),
    `Node \`redigir\` failed 3 sessions in a row${TAIL} and the last ones all ended the ` +
      'same way. Read the transcripts of those sessions, fix what they point at, and unblock.',
  );
});

test('t1541 AT3 — three timed-out sessions are listed oldest first', async () => {
  const { failureStreakReason } = await loadStreak();

  assert.equal(
    failureStreakReason('verify', [
      session(11, 'timed_out', 'wall_clock', 372_000),
      session(12, 'timed_out', 'silence', 4000),
      session(13, 'timed_out', null, 3_600_000),
    ]),
    `Node \`verify\` timed out 3 sessions in a row${TAIL}. Timed out: ` +
      'session 11 ran 6m 12s (wall_clock); session 12 ran 4s (silence); ' +
      'session 13 ran 1h 0m 0s. ' +
      'Read the transcripts of those sessions, fix what they point at, and unblock.',
  );
});

test('t1541 AT4 — a mixed run counts both and lists only the timed-out ones', async () => {
  const { failureStreakReason } = await loadStreak();

  assert.equal(
    failureStreakReason('verify', [
      session(21, 'timed_out', 'silence', 4000),
      session(22, 'failed'),
      session(23, 'timed_out', 'wall_clock', 372_000),
    ]),
    `Node \`verify\` failed or timed out 3 sessions in a row (2 timed out, 1 failed)${TAIL}. ` +
      'Timed out: session 21 ran 4s (silence); session 23 ran 6m 12s (wall_clock). ' +
      'Read the transcripts of those sessions, fix what they point at, and unblock.',
  );
});

const INVALID_TAIL =
  'was not valid JSON, so nothing was recorded.';
const REMEDY = 'Running the node again is the remedy: unblock the job.';

test('t1580 AT16 — a run closed by an invalid report says so, with and without the parse error', async () => {
  const { failureStreakReason } = await loadStreak();
  const run = [session(31, 'failed'), session(32, 'failed'), session(33, 'failed')];

  assert.equal(
    failureStreakReason('objectify', run, {
      sessionId: 33,
      error: "Expected ',' or '}' after property value in JSON at position 31 (line 2 column 2)",
    }),
    `Node \`objectify\` failed 3 sessions in a row${TAIL}. The report of the last one, ` +
      `session 33, ${INVALID_TAIL} Parse error: Expected ',' or '}' after property value in ` +
      `JSON at position 31 (line 2 column 2). ${REMEDY}`,
  );

  assert.equal(
    failureStreakReason('objectify', run, { sessionId: 33, error: null }),
    `Node \`objectify\` failed 3 sessions in a row${TAIL}. The report of the last one, ` +
      `session 33, ${INVALID_TAIL} ${REMEDY}`,
    'no Parse error sentence when there is no error',
  );

  assert.equal(
    failureStreakReason(
      'objectify',
      [session(41, 'timed_out', 'silence', 4000), session(42, 'failed'), session(43, 'failed')],
      { sessionId: 43, error: 'the JSON object never closes' },
    ),
    `Node \`objectify\` failed or timed out 3 sessions in a row (1 timed out, 2 failed)${TAIL}. ` +
      'Timed out: session 41 ran 4s (silence). The report of the last one, session 43, ' +
      `${INVALID_TAIL} Parse error: the JSON object never closes. ${REMEDY}`,
    'a run with a timeout keeps the Timed out list',
  );
});
