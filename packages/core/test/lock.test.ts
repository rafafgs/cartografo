/**
 * Unit tests of the single-process guard on the database file (t209, FR2).
 *
 * D1 says only the server writes to the database, and `check-single-writer.mjs`
 * enforces that by reading the source — which stops a second MODULE from
 * touching the file, and does nothing at all about a second PROCESS. The lock
 * below is the runtime half of the same rule, and what has to be pinned here is
 * precisely what an acceptance test running two real commands cannot observe:
 * that the takeover of an abandoned lock is a decision about pid liveness, not
 * "the file was there, delete it".
 *
 * Repo convention (the same as `migrate.test.ts`): the module under test is
 * imported on demand, after an explicit `existsSync`, so that the initial red
 * says which artifact is missing instead of blowing up with a raw
 * ERR_MODULE_NOT_FOUND.
 */

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type * as LockModule from '../src/db/lock.ts';

const PACKAGE_ROOT = path.resolve(import.meta.dirname, '..');

let lockCache: typeof LockModule | null = null;

async function loadLock(): Promise<typeof LockModule> {
  const modulePath = path.join(PACKAGE_ROOT, 'src', 'db', 'lock.ts');
  assert.ok(existsSync(modulePath), 'artifact does not exist yet: packages/core/src/db/lock.ts');
  lockCache ??= (await import(
    new URL('../src/db/lock.ts', import.meta.url).href
  )) as typeof LockModule;
  return lockCache;
}

/** An isolated temporary directory, removed at the end of the test. */
function temporaryArea(t: { after: (fn: () => void) => void }): string {
  const base = mkdtempSync(path.join(tmpdir(), 'cartografo-t209-lock-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return base;
}

/**
 * A pid that is certainly not running.
 *
 * A short-lived child, awaited and reaped by `spawnSync`: by the time it
 * returns, the number it reports names nothing. Made up numbers do not work
 * here — a high pid is only PROBABLY free, and a test that silently stops
 * testing the takeover the day the machine wraps its pid counter is worse than
 * no test. The liveness check below is part of the fixture for that reason.
 */
function deadPid(): number {
  const finished = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' });
  assert.equal(finished.error, undefined, 'could not spawn the short-lived child');
  const pid = finished.pid;
  assert.ok(typeof pid === 'number' && pid > 0, 'the short-lived child had no pid');
  assert.throws(
    () => process.kill(pid, 0),
    /ESRCH/,
    'fixture broken: the child spawnSync already reaped is still alive',
  );
  return pid;
}

/** The pid the lock file names, read the way `acquireLock` writes it. */
function ownerOf(lockFile: string): number {
  const contents = JSON.parse(readFileSync(lockFile, 'utf8')) as { pid?: unknown };
  assert.equal(typeof contents.pid, 'number', `the lock file has no pid: ${lockFile}`);
  return contents.pid as number;
}

test('t209 AT — acquireLock creates <db>.lock naming the pid of whoever took it', async (t) => {
  const { acquireLock, lockPath } = await loadLock();

  const databaseFile = path.join(temporaryArea(t), 'cartografo.db');
  const lockFile = lockPath(databaseFile);
  assert.equal(lockFile, `${databaseFile}.lock`, 'the lock is a sidecar of the database file');
  assert.equal(existsSync(lockFile), false, 'nothing exists before the lock is taken');

  const lock = acquireLock(databaseFile);
  t.after(() => lock.release());

  assert.ok(existsSync(lockFile), 'acquireLock has to create the lock file');
  assert.equal(ownerOf(lockFile), process.pid, 'the lock names the pid of its own process');
  assert.match(
    readFileSync(lockFile, 'utf8'),
    new RegExp(String(process.pid)),
    'the pid is readable by a human opening the file',
  );
});

test('t209 AT — a second acquireLock against a held lock throws LockHeldError', async (t) => {
  const { acquireLock, LockHeldError, lockPath } = await loadLock();

  const databaseFile = path.join(temporaryArea(t), 'cartografo.db');
  const lockFile = lockPath(databaseFile);

  const first = acquireLock(databaseFile);
  t.after(() => first.release());

  // The holder is this very process, so the pid the error names is ours — which
  // is exactly what a second `cartografo up` needs printed: the number the
  // operator types into `kill`.
  assert.throws(
    () => acquireLock(databaseFile),
    (error: unknown) => {
      assert.ok(error instanceof LockHeldError, 'refusal has to be a LockHeldError');
      assert.equal(error.pid, process.pid);
      assert.equal(error.path, lockFile);
      assert.ok(
        error.message.includes(String(process.pid)),
        `the message has to name the pid: ${error.message}`,
      );
      assert.ok(
        error.message.includes(lockFile),
        `the message has to name the lock file: ${error.message}`,
      );
      assert.equal(
        error.message.trim().split('\n').length,
        1,
        'one single line: it is the whole thing the CLI prints (FR4)',
      );
      return true;
    },
  );

  assert.equal(ownerOf(lockFile), process.pid, 'the refused attempt does not touch the lock');
});

test('t209 AT — after release the lock can be taken again', async (t) => {
  const { acquireLock, lockPath } = await loadLock();

  const databaseFile = path.join(temporaryArea(t), 'cartografo.db');
  const lockFile = lockPath(databaseFile);

  acquireLock(databaseFile).release();
  assert.equal(existsSync(lockFile), false, 'release leaves no file behind');

  const second = acquireLock(databaseFile);
  t.after(() => second.release());
  assert.equal(ownerOf(lockFile), process.pid);
});

test('t209 AT — a lock naming a pid that is not running is taken over transparently', async (t) => {
  const { acquireLock, lockPath } = await loadLock();

  const databaseFile = path.join(temporaryArea(t), 'cartografo.db');
  const lockFile = lockPath(databaseFile);

  // What a control plane killed with SIGKILL leaves behind: nobody ran a
  // `release`, and the file stays there naming a process that no longer exists.
  // Refusing to start over that would turn one `kill -9` into a manual cleanup
  // step, which is the opposite of a one-command start.
  const abandoned = deadPid();
  writeFileSync(
    lockFile,
    `${JSON.stringify({ pid: abandoned, since: '2026-08-16T12:00:00.000Z' })}\n`,
    'utf8',
  );

  const lock = acquireLock(databaseFile);
  t.after(() => lock.release());

  assert.equal(ownerOf(lockFile), process.pid, 'the stale lock is taken over, not respected');
});

test('t209 AT — a lock file that names no pid at all is taken over too', async (t) => {
  const { acquireLock, lockPath } = await loadLock();

  const databaseFile = path.join(temporaryArea(t), 'cartografo.db');
  const lockFile = lockPath(databaseFile);

  // Half a write, or an empty file: a process killed between `open` and `write`
  // leaves one. There is no pid to check liveness of, and the only reading that
  // does not strand the operator forever is the same one as a dead pid.
  writeFileSync(lockFile, '', 'utf8');

  const lock = acquireLock(databaseFile);
  t.after(() => lock.release());

  assert.equal(ownerOf(lockFile), process.pid);
});

// ---------------------------------------------------------------------------
// t690 — on Windows `process.kill(pid, 0)` is not a liveness test (pid reuse; a
// terminated process whose handle is still held keeps `OpenProcess` working),
// so a lock owner is only alive when `tasklist` confirms the exact pid. Every
// test below injects the platform, `kill` and `spawnSync`: none of them reads
// `process.platform` to choose its path, and none needs a Windows machine.
// ---------------------------------------------------------------------------

const GHOST_PID = 424242;

/**
 * An `uptime` seam that puts the last boot ten years back (t1629): long before
 * any fixed `since` below, so the boot rule never decides a refusal test, and
 * none of them depends on the host's own uptime.
 */
const BOOT_LONG_AGO = (): number => 10 * 365 * 24 * 3600;

type SpawnSyncFake = NonNullable<LockModule.LockSeams['spawnSync']>;
type KillFake = NonNullable<LockModule.LockSeams['kill']>;

interface SpawnCall {
  command: string;
  args: readonly string[];
  options: Record<string, unknown>;
}

/** A `spawnSync` that records every call and answers with `reply`, like the runner's stop test. */
function recordingSpawnSync(reply: Record<string, unknown>): {
  fake: SpawnSyncFake;
  calls: SpawnCall[];
} {
  const calls: SpawnCall[] = [];
  const fake = ((command: string, args: readonly string[], options: Record<string, unknown>) => {
    calls.push({ command, args, options });
    return reply;
  }) as unknown as SpawnSyncFake;
  return { fake, calls };
}

/** A `kill` that says the pid can be signalled. */
const killSaysAlive: KillFake = (() => true) as unknown as KillFake;

/** A `kill` that throws an errno-coded error, like `process.kill` does. */
function killThrows(code: string): KillFake {
  return (() => {
    throw Object.assign(new Error(`kill ${code}`), { code });
  }) as unknown as KillFake;
}

/** A database file whose lock already names `pid`. */
function lockedBy(t: { after: (fn: () => void) => void }, lockPath: (p: string) => string, pid: number) {
  const databaseFile = path.join(temporaryArea(t), 'cartografo.db');
  const lockFile = lockPath(databaseFile);
  writeFileSync(
    lockFile,
    `${JSON.stringify({ pid, since: '2026-10-13T12:00:00.000Z' })}\n`,
    'utf8',
  );
  return { databaseFile, lockFile };
}

/** Asserts the refusal of a held lock and returns it. */
function assertHeld(
  LockHeldError: typeof LockModule.LockHeldError,
  lockFile: string,
  liveness: string | undefined,
): (error: unknown) => boolean {
  return (error: unknown) => {
    assert.ok(error instanceof LockHeldError, 'refusal has to be a LockHeldError');
    assert.equal(error.pid, GHOST_PID);
    assert.equal(error.path, lockFile);
    assert.equal(error.liveness, liveness);
    assert.ok(error.message.includes(String(GHOST_PID)), `names the pid: ${error.message}`);
    assert.ok(error.message.includes(lockFile), `names the lock file: ${error.message}`);
    assert.equal(error.message.trim().split('\n').length, 1, 'one single line (t209)');
    if (liveness !== undefined) assert.ok(error.message.includes(liveness), error.message);
    return true;
  };
}

const NO_TASKS = 'INFO: No tasks are running which match the specified criteria.\r\n';
const OWNER_ROW = `"node.exe","${GHOST_PID}","Console","1","50,000 K"\r\n`;

for (const [name, stdout] of [
  ['t690 AT1 — win32, kill says alive, tasklist lists no row → lock is taken over', NO_TASKS],
  ['t690 AT2 — win32, tasklist empty stdout with status 0 → taken over', ''],
] as const) {
  test(name, async (t) => {
    const { acquireLock, lockPath } = await loadLock();
    const { databaseFile, lockFile } = lockedBy(t, lockPath, GHOST_PID);
    const { fake } = recordingSpawnSync({ status: 0, stdout });

    const lock = acquireLock(databaseFile, { platform: 'win32', kill: killSaysAlive, spawnSync: fake });
    t.after(() => lock.release());

    assert.equal(ownerOf(lockFile), process.pid);
  });
}

test('t690 AT3 — win32, kill says alive, tasklist shows the pid → LockHeldError confirmed', async (t) => {
  const { acquireLock, lockPath, LockHeldError } = await loadLock();
  const { databaseFile, lockFile } = lockedBy(t, lockPath, GHOST_PID);
  const { fake } = recordingSpawnSync({ status: 0, stdout: OWNER_ROW });

  assert.throws(
    () => acquireLock(databaseFile, { platform: 'win32', kill: killSaysAlive, spawnSync: fake, uptime: BOOT_LONG_AGO }),
    assertHeld(LockHeldError, lockFile, 'confirmed by tasklist'),
  );
  assert.equal(ownerOf(lockFile), GHOST_PID, 'the refused attempt does not touch the lock');
});

test('t690 AT4 — win32, EPERM from kill, tasklist shows the pid → LockHeldError confirmed', async (t) => {
  const { acquireLock, lockPath, LockHeldError } = await loadLock();
  const { databaseFile, lockFile } = lockedBy(t, lockPath, GHOST_PID);
  const { fake } = recordingSpawnSync({ status: 0, stdout: OWNER_ROW });

  assert.throws(
    () => acquireLock(databaseFile, { platform: 'win32', kill: killThrows('EPERM'), spawnSync: fake, uptime: BOOT_LONG_AGO }),
    assertHeld(LockHeldError, lockFile, 'confirmed by tasklist'),
  );
  assert.equal(ownerOf(lockFile), GHOST_PID);
});

test('t690 AT5 — win32, tasklist rows that only resemble the pid are not a match', async (t) => {
  const { acquireLock, lockPath, LockHeldError } = await loadLock();

  const lookalikes =
    `"a.exe","${GHOST_PID}1","Console","1","10 K"\r\n` +
    `"b.exe","${String(GHOST_PID).slice(0, 5)}","Console","1","10 K"\r\n` +
    `"c.exe","7","Console","1","${GHOST_PID} K"\r\n` +
    `"${GHOST_PID}.exe","8","Console","1","10 K"\r\n`;
  {
    const { databaseFile, lockFile } = lockedBy(t, lockPath, GHOST_PID);
    const { fake } = recordingSpawnSync({ status: 0, stdout: lookalikes });
    const lock = acquireLock(databaseFile, { platform: 'win32', kill: killSaysAlive, spawnSync: fake });
    t.after(() => lock.release());
    assert.equal(ownerOf(lockFile), process.pid, 'lookalike rows are not the owner');
  }

  // The image name is the FIRST field and may hold a comma: quoted-field parsing.
  {
    const { databaseFile, lockFile } = lockedBy(t, lockPath, GHOST_PID);
    const { fake } = recordingSpawnSync({
      status: 0,
      stdout: `"my, app.exe","${GHOST_PID}","Console","1","10 K"\r\n`,
    });
    assert.throws(
      () => acquireLock(databaseFile, { platform: 'win32', kill: killSaysAlive, spawnSync: fake, uptime: BOOT_LONG_AGO }),
      assertHeld(LockHeldError, lockFile, 'confirmed by tasklist'),
    );
  }
});

for (const [label, reply] of [
  ['ENOENT', { error: Object.assign(new Error('spawn tasklist.exe ENOENT'), { code: 'ENOENT' }), status: null }],
  ['ETIMEDOUT', { error: Object.assign(new Error('spawnSync tasklist.exe ETIMEDOUT'), { code: 'ETIMEDOUT' }), status: null }],
  ['status 1', { status: 1, stdout: '', stderr: 'ERROR: Access denied\r\n' }],
  ['stdout not a string', { status: 0, stdout: null }],
] as const) {
  test(`t690 AT6 — win32, tasklist fails to run (${label}) → LockHeldError assumed alive`, async (t) => {
    const { acquireLock, lockPath, LockHeldError } = await loadLock();
    const { databaseFile, lockFile } = lockedBy(t, lockPath, GHOST_PID);
    const { fake } = recordingSpawnSync(reply);

    assert.throws(
      () => acquireLock(databaseFile, { platform: 'win32', kill: killSaysAlive, spawnSync: fake, uptime: BOOT_LONG_AGO }),
      assertHeld(LockHeldError, lockFile, 'tasklist unavailable, assumed alive'),
    );
    assert.equal(ownerOf(lockFile), GHOST_PID, 'fails closed: the lock is respected');
  });
}

test('t690 AT7 — win32, kill throws ESRCH → taken over without calling tasklist', async (t) => {
  const { acquireLock, lockPath } = await loadLock();
  const { databaseFile, lockFile } = lockedBy(t, lockPath, GHOST_PID);
  const { fake, calls } = recordingSpawnSync({ status: 0, stdout: OWNER_ROW });

  const lock = acquireLock(databaseFile, { platform: 'win32', kill: killThrows('ESRCH'), spawnSync: fake });
  t.after(() => lock.release());

  assert.equal(ownerOf(lockFile), process.pid);
  assert.equal(calls.length, 0, 'a pid the kernel does not know needs no confirmation');
});

test('t690 AT8 — win32 tasklist invocation is exact', async (t) => {
  const { acquireLock, lockPath } = await loadLock();
  const { databaseFile } = lockedBy(t, lockPath, GHOST_PID);
  const { fake, calls } = recordingSpawnSync({ status: 0, stdout: NO_TASKS });

  const lock = acquireLock(databaseFile, { platform: 'win32', kill: killSaysAlive, spawnSync: fake });
  t.after(() => lock.release());

  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.command, 'tasklist.exe');
  assert.deepEqual(calls[0]?.args, ['/FI', `PID eq ${GHOST_PID}`, '/NH', '/FO', 'CSV']);
  assert.equal(calls[0]?.options.encoding, 'utf8');
  assert.equal(calls[0]?.options.timeout, 5000);
  assert.equal(calls[0]?.options.windowsHide, true);
  assert.ok(!calls[0]?.options.shell, 'no shell is ever involved');
});

for (const platform of ['linux', 'darwin'] as const) {
  test(`t690 AT9 — ${platform}: tasklist is never called`, async (t) => {
    const { acquireLock, lockPath, LockHeldError } = await loadLock();

    {
      const { databaseFile, lockFile } = lockedBy(t, lockPath, GHOST_PID);
      // t1629 amends this block: off Windows the start time is now asked of
      // `ps` (never `tasklist.exe`), and `NO_TASKS` is no date, so with a boot
      // before `since` nothing settles ownership and the refusal says how to check.
      const { fake, calls } = recordingSpawnSync({ status: 0, stdout: NO_TASKS });
      assert.throws(
        () =>
          acquireLock(databaseFile, {
            platform,
            kill: killSaysAlive,
            spawnSync: fake,
            uptime: BOOT_LONG_AGO,
          }),
        (error: unknown) => {
          assert.ok(error instanceof LockHeldError);
          assert.equal(
            error.message,
            `cartografo: another control plane already owns ${lockFile} (pid ${GHOST_PID}). ` +
              'The process start time did not settle who owns the lock. To check, run in a terminal: ' +
              `ps -p ${GHOST_PID} -o lstart,command (if that process is not cartografo, ` +
              `delete ${lockFile} and start again).`,
          );
          assert.equal(error.liveness, undefined);
          return true;
        },
      );
      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.command, 'ps');
    }

    {
      const { databaseFile, lockFile } = lockedBy(t, lockPath, GHOST_PID);
      const { fake, calls } = recordingSpawnSync({ status: 0, stdout: OWNER_ROW });
      const lock = acquireLock(databaseFile, { platform, kill: killThrows('ESRCH'), spawnSync: fake });
      t.after(() => lock.release());
      assert.equal(ownerOf(lockFile), process.pid);
      assert.equal(calls.length, 0);
    }
  });
}

// ---------------------------------------------------------------------------
// t1623 — `tasklist` proves that a process holds the pid, not that it is the
// owner: Windows hands the pid of a rebooted machine's owner to something else.
// A process created after the lock was written cannot be the one that wrote it.
// The fake below answers by command, so `tasklist` and the creation-time query
// can disagree the way they do on a real machine.
// ---------------------------------------------------------------------------

const SINCE = '2026-10-13T12:00:00.000Z';
const SINCE_MS = Date.parse(SINCE);

/** `tasklist` listing exactly this pid. */
function listing(pid: number): Record<string, unknown> {
  return { status: 0, stdout: `"node.exe","${pid}","Console","1","50,000 K"\r\n` };
}

/** The creation-time query answering with epoch milliseconds, as PowerShell prints them. */
function createdAt(milliseconds: number): Record<string, unknown> {
  return { status: 0, stdout: `${milliseconds}\r\n` };
}

/** A `spawnSync` that answers `tasklist.exe` and `powershell.exe` separately. */
function commandSpawnSync(replies: {
  tasklist: (args: readonly string[]) => Record<string, unknown>;
  powershell: (args: readonly string[]) => Record<string, unknown>;
}): { fake: SpawnSyncFake; calls: SpawnCall[]; commands: () => string[] } {
  const calls: SpawnCall[] = [];
  const fake = ((command: string, args: readonly string[], options: Record<string, unknown>) => {
    calls.push({ command, args, options });
    if (command === 'tasklist.exe') return replies.tasklist(args);
    if (command === 'powershell.exe') return replies.powershell(args);
    throw new Error(`unexpected command: ${command}`);
  }) as unknown as SpawnSyncFake;
  return { fake, calls, commands: () => calls.map((call) => call.command) };
}

/** A database file whose lock holds exactly `contents`. */
function lockHolding(
  t: { after: (fn: () => void) => void },
  lockPath: (p: string) => string,
  contents: Record<string, unknown>,
) {
  const databaseFile = path.join(temporaryArea(t), 'cartografo.db');
  const lockFile = lockPath(databaseFile);
  const written = `${JSON.stringify(contents)}\n`;
  writeFileSync(lockFile, written, 'utf8');
  return { databaseFile, lockFile, written };
}

/** The refusal of a proven owner: the message of before this ticket, unchanged. */
function provenMessage(lockFile: string, pid: number): string {
  return (
    `cartografo: another control plane already owns ${lockFile} (pid ${pid}). ` +
    'Windows liveness check: confirmed by tasklist.'
  );
}

/** What is appended when ownership could not be decided. */
function manualCheck(lockFile: string, pid: number): string {
  return (
    'The process creation time could not be compared with the lock. To check, run in PowerShell: ' +
    `Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" | ` +
    'Format-List Name,CreationDate,CommandLine. ' +
    `If that process is not cartografo, delete ${lockFile} and start again.`
  );
}

/** Asserts a `LockHeldError` with exactly this pid, liveness and message. */
function refusal(
  LockHeldError: typeof LockModule.LockHeldError,
  expected: { pid: number; liveness: string; message: string },
): (error: unknown) => boolean {
  return (error: unknown) => {
    assert.ok(error instanceof LockHeldError, `refusal has to be a LockHeldError: ${String(error)}`);
    assert.equal(error.pid, expected.pid);
    assert.equal(error.liveness, expected.liveness);
    assert.equal(error.message, expected.message);
    return true;
  };
}

/** A real process that has nothing to do with the lock, killed at the end of the test. */
function unrelatedProcess(t: { after: (fn: () => void) => void }): number {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => {
    child.kill('SIGKILL');
  });
  assert.ok(typeof child.pid === 'number' && child.pid > 0, 'the long-lived child had no pid');
  return child.pid;
}

test('t1623 AT1 — win32, the process was created 1 ms after since → lock is taken over', async (t) => {
  const { acquireLock, lockPath } = await loadLock();
  const { databaseFile, lockFile } = lockHolding(t, lockPath, { pid: GHOST_PID, since: SINCE });
  const { fake } = commandSpawnSync({
    tasklist: () => listing(GHOST_PID),
    powershell: () => createdAt(SINCE_MS + 1),
  });

  const lock = acquireLock(databaseFile, { platform: 'win32', kill: killSaysAlive, spawnSync: fake });
  t.after(() => lock.release());

  assert.equal(ownerOf(lockFile), process.pid);
});

for (const [label, created] of [
  ['before since', SINCE_MS - 1],
  ['exactly at since', SINCE_MS],
] as const) {
  test(`t1623 AT2 — win32, the process was created ${label} → refused as before`, async (t) => {
    const { acquireLock, lockPath, LockHeldError } = await loadLock();
    const { databaseFile, lockFile, written } = lockHolding(t, lockPath, {
      pid: GHOST_PID,
      since: SINCE,
    });
    const { fake, commands } = commandSpawnSync({
      tasklist: () => listing(GHOST_PID),
      powershell: () => createdAt(created),
    });

    assert.throws(
      () => acquireLock(databaseFile, { platform: 'win32', kill: killSaysAlive, spawnSync: fake, uptime: BOOT_LONG_AGO }),
      refusal(LockHeldError, {
        pid: GHOST_PID,
        liveness: 'confirmed by tasklist',
        message: provenMessage(lockFile, GHOST_PID),
      }),
    );
    assert.equal(readFileSync(lockFile, 'utf8'), written, 'the lock is not touched');
    assert.deepEqual(commands(), ['tasklist.exe', 'powershell.exe']);
  });
}

test('t1623 AT3 — win32 creation-time query invocation is exact', async (t) => {
  const { acquireLock, lockPath } = await loadLock();
  const { databaseFile } = lockHolding(t, lockPath, { pid: GHOST_PID, since: SINCE });
  const { fake, calls } = commandSpawnSync({
    tasklist: () => listing(GHOST_PID),
    powershell: () => createdAt(SINCE_MS + 1),
  });

  const lock = acquireLock(databaseFile, { platform: 'win32', kill: killSaysAlive, spawnSync: fake });
  t.after(() => lock.release());

  const queries = calls.filter((call) => call.command === 'powershell.exe');
  assert.equal(queries.length, 1);
  assert.deepEqual(queries[0]?.args, [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    `([DateTimeOffset](Get-CimInstance -ClassName Win32_Process -Filter 'ProcessId=${GHOST_PID}').CreationDate).ToUnixTimeMilliseconds()`,
  ]);
  assert.deepEqual(queries[0]?.options, { encoding: 'utf8', timeout: 15000, windowsHide: true });
});

for (const [label, reply] of [
  ['spawn ENOENT', { error: Object.assign(new Error('spawn powershell.exe ENOENT'), { code: 'ENOENT' }), status: null }],
  ['ETIMEDOUT', { error: Object.assign(new Error('spawnSync powershell.exe ETIMEDOUT'), { code: 'ETIMEDOUT' }), status: null }],
  ['status 1', { status: 1, stdout: `${SINCE_MS + 1}\r\n`, stderr: 'Access denied\r\n' }],
  ['stdout null', { status: 0, stdout: null }],
  ['empty stdout', { status: 0, stdout: '' }],
  ['non-numeric text', { status: 0, stdout: 'Get-CimInstance : Access denied\r\n' }],
  ['a number surrounded by other text', { status: 0, stdout: `created ${SINCE_MS + 1} ms\r\n` }],
] as const) {
  test(`t1623 AT4 — win32, creation time unreadable (${label}) → refused with the manual check`, async (t) => {
    const { acquireLock, lockPath, LockHeldError } = await loadLock();
    const { databaseFile, lockFile, written } = lockHolding(t, lockPath, {
      pid: GHOST_PID,
      since: SINCE,
    });
    const { fake } = commandSpawnSync({
      tasklist: () => listing(GHOST_PID),
      powershell: () => reply,
    });

    const message = `${provenMessage(lockFile, GHOST_PID)} ${manualCheck(lockFile, GHOST_PID)}`;
    assert.equal(message.split('\n').length, 1, 'one single line');
    assert.throws(
      () => acquireLock(databaseFile, { platform: 'win32', kill: killSaysAlive, spawnSync: fake, uptime: BOOT_LONG_AGO }),
      refusal(LockHeldError, { pid: GHOST_PID, liveness: 'confirmed by tasklist', message }),
    );
    assert.equal(readFileSync(lockFile, 'utf8'), written, 'the lock is not touched');
  });
}

for (const [label, contents] of [
  ['absent', { pid: GHOST_PID }],
  ['a number', { pid: GHOST_PID, since: SINCE_MS }],
  ['an unparseable string', { pid: GHOST_PID, since: 'yesterday' }],
] as const) {
  test(`t1623 AT5 — win32, since is ${label} → refused without a creation-time query`, async (t) => {
    const { acquireLock, lockPath, LockHeldError } = await loadLock();
    const { databaseFile, lockFile, written } = lockHolding(t, lockPath, contents);
    const { fake, commands } = commandSpawnSync({
      tasklist: () => listing(GHOST_PID),
      powershell: () => createdAt(SINCE_MS + 1),
    });

    assert.throws(
      () => acquireLock(databaseFile, { platform: 'win32', kill: killSaysAlive, spawnSync: fake, uptime: BOOT_LONG_AGO }),
      refusal(LockHeldError, {
        pid: GHOST_PID,
        liveness: 'confirmed by tasklist',
        message: `${provenMessage(lockFile, GHOST_PID)} ${manualCheck(lockFile, GHOST_PID)}`,
      }),
    );
    assert.equal(readFileSync(lockFile, 'utf8'), written, 'the lock is not touched');
    assert.deepEqual(commands(), ['tasklist.exe']);
  });
}

test('t1623 AT6 — win32, tasklist fails → assumed alive with the manual check, no query', async (t) => {
  const { acquireLock, lockPath, LockHeldError } = await loadLock();
  const { databaseFile, lockFile, written } = lockHolding(t, lockPath, {
    pid: GHOST_PID,
    since: SINCE,
  });
  const { fake, commands } = commandSpawnSync({
    tasklist: () => ({ status: 1, stdout: '' }),
    powershell: () => createdAt(SINCE_MS + 1),
  });

  assert.throws(
    () => acquireLock(databaseFile, { platform: 'win32', kill: killSaysAlive, spawnSync: fake, uptime: BOOT_LONG_AGO }),
    refusal(LockHeldError, {
      pid: GHOST_PID,
      liveness: 'tasklist unavailable, assumed alive',
      message:
        `cartografo: another control plane already owns ${lockFile} (pid ${GHOST_PID}). ` +
        `Windows liveness check: tasklist unavailable, assumed alive. ${manualCheck(lockFile, GHOST_PID)}`,
    }),
  );
  assert.equal(readFileSync(lockFile, 'utf8'), written, 'the lock is not touched');
  assert.deepEqual(commands(), ['tasklist.exe']);
});

test('t1623 AT7 — a live unrelated process reusing the pid does not keep the lock (#73)', async (t) => {
  const { acquireLock, lockPath } = await loadLock();
  const reused = unrelatedProcess(t);
  const { databaseFile, lockFile } = lockHolding(t, lockPath, {
    pid: reused,
    since: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
  });
  const { fake } = commandSpawnSync({
    tasklist: () => listing(reused),
    powershell: () => createdAt(Date.now()),
  });

  // The default `kill`: the child is really there, as `SearchFilterHost.exe` was.
  const lock = acquireLock(databaseFile, { platform: 'win32', spawnSync: fake });
  t.after(() => lock.release());

  assert.equal(ownerOf(lockFile), process.pid);
});

test('t1623 AT8 — a lock rewritten while it was being judged is not removed', async (t) => {
  const { acquireLock, lockPath, LockHeldError } = await loadLock();
  const { databaseFile, lockFile } = lockHolding(t, lockPath, { pid: GHOST_PID, since: SINCE });
  const secondPid = 525252;
  const secondSince = '2026-10-13T13:00:00.000Z';
  const second = `${JSON.stringify({ pid: secondPid, since: secondSince })}\n`;
  const pidOf = (args: readonly string[]): number =>
    Number(/(?:PID eq |ProcessId=)(\d+)/.exec(args.join(' '))?.[1]);
  const { fake } = commandSpawnSync({
    tasklist: (args) => listing(pidOf(args)),
    powershell: (args) => {
      if (pidOf(args) === secondPid) return createdAt(Date.parse(secondSince) - 1000);
      // A faster starter takes the orphaned lock over while this one is still asking.
      writeFileSync(lockFile, second, 'utf8');
      return createdAt(SINCE_MS + 1);
    },
  });

  assert.throws(
    () => acquireLock(databaseFile, { platform: 'win32', kill: killSaysAlive, spawnSync: fake, uptime: BOOT_LONG_AGO }),
    refusal(LockHeldError, {
      pid: secondPid,
      liveness: 'confirmed by tasklist',
      message: provenMessage(lockFile, secondPid),
    }),
  );
  assert.equal(readFileSync(lockFile, 'utf8'), second, "the second owner's lock is intact");
});

test(
  't1623 AT9 — on a real Windows host the creation time decides who owns the lock',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const { acquireLock, lockPath, LockHeldError } = await loadLock();
    const pid = unrelatedProcess(t);
    const hour = 60 * 60 * 1000;

    {
      const { databaseFile, lockFile } = lockHolding(t, lockPath, {
        pid,
        since: new Date(Date.now() - hour).toISOString(),
      });
      const lock = acquireLock(databaseFile);
      t.after(() => lock.release());
      assert.equal(ownerOf(lockFile), process.pid);
    }

    {
      const { databaseFile, lockFile, written } = lockHolding(t, lockPath, {
        pid,
        since: new Date(Date.now() + hour).toISOString(),
      });
      assert.throws(
        () => acquireLock(databaseFile),
        refusal(LockHeldError, {
          pid,
          liveness: 'confirmed by tasklist',
          message: provenMessage(lockFile, pid),
        }),
      );
      assert.equal(readFileSync(lockFile, 'utf8'), written);
    }
  },
);

// ---------------------------------------------------------------------------
// t1629 — a lock taken before the last boot is orphaned whatever its pid, and
// Linux and macOS compare the process start time too (#73). Every test injects
// `platform`, `kill`, `spawnSync` and `uptime`; none chooses a path from the
// real `process.platform` except AT12, which exercises the real `ps`.
// ---------------------------------------------------------------------------

const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;
const PLATFORMS = ['win32', 'linux', 'darwin'] as const;
const POSIX_PLATFORMS = ['linux', 'darwin'] as const;
type Platform = (typeof PLATFORMS)[number];

/** An `uptime` seam whose boot falls at the wanted instant. */
function bootAt(bootMs: number): () => number {
  return () => (Date.now() - bootMs) / 1000;
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** An instant the way `LC_ALL=C TZ=UTC0 ps -o lstart=` prints it: `Thu Dec  3 17:23:02 2026`. */
function lstart(milliseconds: number): string {
  const at = new Date(milliseconds);
  const two = (n: number): string => String(n).padStart(2, '0');
  return (
    `${WEEKDAYS[at.getUTCDay()]} ${MONTHS[at.getUTCMonth()]} ${String(at.getUTCDate()).padStart(2, ' ')} ` +
    `${two(at.getUTCHours())}:${two(at.getUTCMinutes())}:${two(at.getUTCSeconds())} ${at.getUTCFullYear()}`
  );
}

/** A start-time query that cannot answer. */
const UNREADABLE = { status: 1, stdout: '', stderr: 'denied\n' };

/** The pid a fake query is asked about, whatever the command. */
function queriedPid(command: string, args: readonly string[]): number {
  if (command === 'ps') return Number(args[args.indexOf('-p') + 1]);
  return Number(/(?:PID eq |ProcessId=)(\d+)/.exec(args.join(' '))?.[1]);
}

/**
 * A `spawnSync` for one platform: `tasklist.exe` and `powershell.exe` on
 * `win32`, `ps` elsewhere; any other command is a test failure. `tasklist`
 * lists whichever pid it is asked about unless told otherwise. `start` is the
 * start time read, `null` for an unreadable one, or a raw reply.
 */
function hostSpawnSync(
  platform: Platform,
  replies: {
    start: number | null | Record<string, unknown>;
    tasklist?: Record<string, unknown>;
  },
): { fake: SpawnSyncFake; calls: SpawnCall[]; commands: () => string[] } {
  const calls: SpawnCall[] = [];
  const startReply = (asPowershell: boolean): Record<string, unknown> => {
    const { start } = replies;
    if (start === null) return UNREADABLE;
    if (typeof start !== 'number') return start;
    return asPowershell ? createdAt(start) : { status: 0, stdout: `${lstart(start)}\n` };
  };
  const fake = ((command: string, args: readonly string[], options: Record<string, unknown>) => {
    calls.push({ command, args, options });
    if (platform === 'win32' && command === 'tasklist.exe') {
      return replies.tasklist ?? listing(queriedPid(command, args));
    }
    if (platform === 'win32' && command === 'powershell.exe') return startReply(true);
    if (platform !== 'win32' && command === 'ps') return startReply(false);
    throw new Error(`unexpected command on ${platform}: ${command}`);
  }) as unknown as SpawnSyncFake;
  return { fake, calls, commands: () => calls.map((call) => call.command) };
}

/** The bare refusal of a proven owner off Windows: the text of before t1629. */
function bareMessage(lockFile: string, pid: number): string {
  return `cartografo: another control plane already owns ${lockFile} (pid ${pid})`;
}

/** The refusal off Windows when the start time did not settle ownership (FR8). */
function posixUndecidedMessage(lockFile: string, pid: number): string {
  return (
    `${bareMessage(lockFile, pid)}. The process start time did not settle who owns the lock. ` +
    `To check, run in a terminal: ps -p ${pid} -o lstart,command ` +
    `(if that process is not cartografo, delete ${lockFile} and start again).`
  );
}

/** What a proven owner's refusal looks like on each platform. */
function provenOn(platform: Platform, lockFile: string, pid: number) {
  return platform === 'win32'
    ? { pid, liveness: 'confirmed by tasklist', message: provenMessage(lockFile, pid) }
    : { pid, liveness: undefined, message: bareMessage(lockFile, pid) };
}

/** What a refusal that could not settle ownership looks like on each platform. */
function undecidedOn(platform: Platform, lockFile: string, pid: number) {
  return platform === 'win32'
    ? {
        pid,
        liveness: 'confirmed by tasklist',
        message: `${provenMessage(lockFile, pid)} ${manualCheck(lockFile, pid)}`,
      }
    : { pid, liveness: undefined, message: posixUndecidedMessage(lockFile, pid) };
}

/** Asserts a one-line `LockHeldError` with exactly this pid, liveness and message. */
function refusedAs(
  LockHeldError: typeof LockModule.LockHeldError,
  expected: { pid: number; liveness: string | undefined; message: string },
): (error: unknown) => boolean {
  return (error: unknown) => {
    assert.ok(error instanceof LockHeldError, `refusal has to be a LockHeldError: ${String(error)}`);
    assert.equal(error.pid, expected.pid);
    assert.equal(error.liveness, expected.liveness);
    assert.equal(error.message, expected.message);
    assert.equal(error.message.split('\n').length, 1, 'one single line');
    return true;
  };
}

for (const platform of PLATFORMS) {
  test(`t1629 AT1 — ${platform}: boot after since, live pid, start time unreadable → taken over`, async (t) => {
    const { acquireLock, lockPath } = await loadLock();
    const { databaseFile, lockFile } = lockHolding(t, lockPath, { pid: GHOST_PID, since: SINCE });
    const { fake } = hostSpawnSync(platform, { start: null });

    const lock = acquireLock(databaseFile, {
      platform,
      kill: killSaysAlive,
      spawnSync: fake,
      uptime: bootAt(SINCE_MS + HOUR),
    });
    t.after(() => lock.release());

    assert.equal(ownerOf(lockFile), process.pid);
  });

  test(`t1629 AT2 — ${platform}: boot after since, start time 2 h after since → taken over`, async (t) => {
    const { acquireLock, lockPath } = await loadLock();
    const { databaseFile, lockFile } = lockHolding(t, lockPath, { pid: GHOST_PID, since: SINCE });
    const { fake } = hostSpawnSync(platform, { start: SINCE_MS + 2 * HOUR });

    const lock = acquireLock(databaseFile, {
      platform,
      kill: killSaysAlive,
      spawnSync: fake,
      uptime: bootAt(SINCE_MS + HOUR),
    });
    t.after(() => lock.release());

    assert.equal(ownerOf(lockFile), process.pid);
  });
}

for (const platform of POSIX_PLATFORMS) {
  test(`t1629 AT3 — ${platform}: boot before since, the start time decides`, async (t) => {
    const { acquireLock, lockPath, LockHeldError } = await loadLock();
    const uptime = bootAt(SINCE_MS - HOUR);

    {
      const { databaseFile, lockFile } = lockHolding(t, lockPath, { pid: GHOST_PID, since: SINCE });
      const { fake, commands } = hostSpawnSync(platform, { start: SINCE_MS + 10 * MINUTE });
      const lock = acquireLock(databaseFile, { platform, kill: killSaysAlive, spawnSync: fake, uptime });
      t.after(() => lock.release());
      assert.equal(ownerOf(lockFile), process.pid, 'a process started after the lock is not its owner');
      assert.deepEqual(commands(), ['ps']);
    }

    for (const [label, started] of [
      ['an hour before since', SINCE_MS - HOUR],
      ['exactly at since', SINCE_MS],
    ] as const) {
      const { databaseFile, lockFile, written } = lockHolding(t, lockPath, {
        pid: GHOST_PID,
        since: SINCE,
      });
      const { fake, commands } = hostSpawnSync(platform, { start: started });
      assert.throws(
        () => acquireLock(databaseFile, { platform, kill: killSaysAlive, spawnSync: fake, uptime }),
        refusedAs(LockHeldError, provenOn(platform, lockFile, GHOST_PID)),
        label,
      );
      assert.equal(readFileSync(lockFile, 'utf8'), written, `the lock is not touched (${label})`);
      assert.deepEqual(commands(), ['ps'], label);
    }
  });

  test(`t1629 AT4 — ${platform}: a start time within the tolerance is undecided`, async (t) => {
    const { acquireLock, lockPath, LockHeldError } = await loadLock();
    const uptime = bootAt(SINCE_MS - HOUR);

    {
      const { databaseFile, lockFile, written } = lockHolding(t, lockPath, {
        pid: GHOST_PID,
        since: SINCE,
      });
      const { fake } = hostSpawnSync(platform, { start: SINCE_MS + 60 * 1000 });
      assert.throws(
        () => acquireLock(databaseFile, { platform, kill: killSaysAlive, spawnSync: fake, uptime }),
        refusedAs(LockHeldError, undecidedOn(platform, lockFile, GHOST_PID)),
      );
      assert.equal(readFileSync(lockFile, 'utf8'), written);
    }

    {
      const { databaseFile, lockFile } = lockHolding(t, lockPath, { pid: GHOST_PID, since: SINCE });
      const { fake } = hostSpawnSync(platform, { start: SINCE_MS + 61 * 1000 });
      const lock = acquireLock(databaseFile, { platform, kill: killSaysAlive, spawnSync: fake, uptime });
      t.after(() => lock.release());
      assert.equal(ownerOf(lockFile), process.pid);
    }
  });
}

for (const platform of PLATFORMS) {
  test(`t1629 AT4 — ${platform}: the boot rule has a tolerance too`, async (t) => {
    const { acquireLock, lockPath, LockHeldError } = await loadLock();

    {
      const { databaseFile, lockFile, written } = lockHolding(t, lockPath, {
        pid: GHOST_PID,
        since: SINCE,
      });
      const { fake } = hostSpawnSync(platform, { start: null });
      assert.throws(
        () =>
          acquireLock(databaseFile, {
            platform,
            kill: killSaysAlive,
            spawnSync: fake,
            uptime: bootAt(SINCE_MS + 30 * 1000),
          }),
        refusedAs(LockHeldError, undecidedOn(platform, lockFile, GHOST_PID)),
      );
      assert.equal(readFileSync(lockFile, 'utf8'), written);
    }

    {
      const { databaseFile, lockFile } = lockHolding(t, lockPath, { pid: GHOST_PID, since: SINCE });
      const { fake } = hostSpawnSync(platform, { start: null });
      const lock = acquireLock(databaseFile, {
        platform,
        kill: killSaysAlive,
        spawnSync: fake,
        uptime: bootAt(SINCE_MS + 120 * 1000),
      });
      t.after(() => lock.release());
      assert.equal(ownerOf(lockFile), process.pid);
    }
  });

  test(`t1629 AT5 — ${platform}: start time unreadable, boot before since → refused with the manual check`, async (t) => {
    const { acquireLock, lockPath, LockHeldError } = await loadLock();
    const { databaseFile, lockFile, written } = lockHolding(t, lockPath, {
      pid: GHOST_PID,
      since: SINCE,
    });
    const { fake } = hostSpawnSync(platform, { start: null });

    assert.throws(
      () =>
        acquireLock(databaseFile, {
          platform,
          kill: killSaysAlive,
          spawnSync: fake,
          uptime: bootAt(SINCE_MS - HOUR),
        }),
      refusedAs(LockHeldError, undecidedOn(platform, lockFile, GHOST_PID)),
    );
    assert.equal(readFileSync(lockFile, 'utf8'), written, 'the lock is not touched');
  });

  test(`t1629 AT6 — ${platform}: boot after since but the process is older than the lock → refused`, async (t) => {
    const { acquireLock, lockPath, LockHeldError } = await loadLock();
    const { databaseFile, lockFile, written } = lockHolding(t, lockPath, {
      pid: GHOST_PID,
      since: SINCE,
    });
    const { fake } = hostSpawnSync(platform, { start: SINCE_MS - HOUR });

    assert.throws(
      () =>
        acquireLock(databaseFile, {
          platform,
          kill: killSaysAlive,
          spawnSync: fake,
          uptime: bootAt(SINCE_MS + HOUR),
        }),
      refusedAs(LockHeldError, provenOn(platform, lockFile, GHOST_PID)),
    );
    assert.equal(readFileSync(lockFile, 'utf8'), written, 'the lock is not touched');
  });

  test(`t1629 AT7 — ${platform}: an unreadable boot time disables only the boot rule`, async (t) => {
    const { acquireLock, lockPath, LockHeldError } = await loadLock();
    const throwing = (): number => {
      throw new Error('uptime unavailable');
    };

    for (const [label, uptime] of [
      ['throws', throwing],
      ['returns 0', () => 0],
      ['returns NaN', () => Number.NaN],
    ] as const) {
      const { databaseFile, lockFile, written } = lockHolding(t, lockPath, {
        pid: GHOST_PID,
        since: SINCE,
      });
      const { fake } = hostSpawnSync(platform, { start: null });
      assert.throws(
        () => acquireLock(databaseFile, { platform, kill: killSaysAlive, spawnSync: fake, uptime }),
        refusedAs(LockHeldError, undecidedOn(platform, lockFile, GHOST_PID)),
        label,
      );
      assert.equal(readFileSync(lockFile, 'utf8'), written, label);
    }

    {
      const { databaseFile, lockFile } = lockHolding(t, lockPath, { pid: GHOST_PID, since: SINCE });
      const { fake } = hostSpawnSync(platform, { start: SINCE_MS + 2 * HOUR });
      const lock = acquireLock(databaseFile, {
        platform,
        kill: killSaysAlive,
        spawnSync: fake,
        uptime: throwing,
      });
      t.after(() => lock.release());
      assert.equal(ownerOf(lockFile), process.pid, 'the start time still decides');
    }
  });
}

for (const platform of POSIX_PLATFORMS) {
  for (const [label, reply] of [
    ['spawn ENOENT', { error: Object.assign(new Error('spawnSync ps ENOENT'), { code: 'ENOENT' }), status: null }],
    ['ETIMEDOUT', { error: Object.assign(new Error('spawnSync ps ETIMEDOUT'), { code: 'ETIMEDOUT' }), status: null }],
    ['status 1 with a valid date', { status: 1, stdout: `${lstart(SINCE_MS + 2 * HOUR)}\n` }],
    ['stdout null', { status: 0, stdout: null }],
    ['empty stdout', { status: 0, stdout: '' }],
    ['non-date text', { status: 0, stdout: 'ps: illegal option -- o\n' }],
    ['a date surrounded by other text', { status: 0, stdout: `started ${lstart(SINCE_MS + 2 * HOUR)} UTC\n` }],
  ] as const) {
    test(`t1629 AT8 — ${platform}: ps unreadable (${label}), boot before since → manual check`, async (t) => {
      const { acquireLock, lockPath, LockHeldError } = await loadLock();
      const { databaseFile, lockFile, written } = lockHolding(t, lockPath, {
        pid: GHOST_PID,
        since: SINCE,
      });
      const { fake, commands } = hostSpawnSync(platform, { start: reply });

      assert.throws(
        () =>
          acquireLock(databaseFile, {
            platform,
            kill: killSaysAlive,
            spawnSync: fake,
            uptime: bootAt(SINCE_MS - HOUR),
          }),
        refusedAs(LockHeldError, undecidedOn(platform, lockFile, GHOST_PID)),
      );
      assert.equal(readFileSync(lockFile, 'utf8'), written, 'the lock is not touched');
      assert.deepEqual(commands(), ['ps']);
    });
  }

  test(`t1629 AT9 — ${platform}: the ps invocation is exact`, async (t) => {
    const { acquireLock, lockPath } = await loadLock();
    const { databaseFile } = lockHolding(t, lockPath, { pid: GHOST_PID, since: SINCE });
    const { fake, calls } = hostSpawnSync(platform, { start: SINCE_MS + 2 * HOUR });

    const lock = acquireLock(databaseFile, {
      platform,
      kill: killSaysAlive,
      spawnSync: fake,
      uptime: bootAt(SINCE_MS - HOUR),
    });
    t.after(() => lock.release());

    assert.equal(calls.length, 1);
    const call = calls[0];
    assert.equal(call?.command, 'ps');
    assert.deepEqual(call?.args, ['-o', 'lstart=', '-p', String(GHOST_PID)]);
    assert.equal(call?.options.encoding, 'utf8');
    assert.equal(call?.options.timeout, 5000);
    assert.equal(call?.options.windowsHide, true);
    assert.ok(!call?.options.shell, 'no shell is ever involved');
    const env = call?.options.env as Record<string, string | undefined> | undefined;
    assert.equal(env?.LC_ALL, 'C');
    assert.equal(env?.TZ, 'UTC0');
    assert.equal(env?.PATH, process.env.PATH);
  });
}

test('t1629 AT10 — win32, tasklist fails and the boot is after since → taken over', async (t) => {
  const { acquireLock, lockPath } = await loadLock();
  const { databaseFile, lockFile } = lockHolding(t, lockPath, { pid: GHOST_PID, since: SINCE });
  const { fake, commands } = hostSpawnSync('win32', {
    start: SINCE_MS - HOUR,
    tasklist: { status: 1, stdout: '' },
  });

  const lock = acquireLock(databaseFile, {
    platform: 'win32',
    kill: killSaysAlive,
    spawnSync: fake,
    uptime: bootAt(SINCE_MS + HOUR),
  });
  t.after(() => lock.release());

  assert.equal(ownerOf(lockFile), process.pid);
  assert.deepEqual(commands(), ['tasklist.exe']);
});

for (const platform of PLATFORMS) {
  test(`t1629 AT11 — ${platform}: a second start after a boot-rule takeover is refused`, async (t) => {
    const { acquireLock, lockPath, LockHeldError } = await loadLock();
    const { databaseFile, lockFile } = lockHolding(t, lockPath, { pid: GHOST_PID, since: SINCE });
    const { fake } = hostSpawnSync(platform, { start: null });
    const seams = {
      platform,
      kill: killSaysAlive,
      spawnSync: fake,
      uptime: bootAt(SINCE_MS + HOUR),
    };

    const lock = acquireLock(databaseFile, seams);
    t.after(() => lock.release());
    assert.equal(ownerOf(lockFile), process.pid);
    const taken = readFileSync(lockFile, 'utf8');

    for (let round = 0; round < 2; round += 1) {
      assert.throws(
        () => acquireLock(databaseFile, seams),
        refusedAs(LockHeldError, undecidedOn(platform, lockFile, process.pid)),
      );
      assert.equal(readFileSync(lockFile, 'utf8'), taken, 'the new lock is not touched');
    }
  });
}

test(
  't1629 AT12 — on a real POSIX host the process start time decides who owns the lock',
  { skip: process.platform === 'win32' },
  async (t) => {
    const { acquireLock, lockPath, LockHeldError } = await loadLock();
    const pid = unrelatedProcess(t);

    {
      const { databaseFile, lockFile } = lockHolding(t, lockPath, {
        pid,
        since: new Date(Date.now() - HOUR).toISOString(),
      });
      const lock = acquireLock(databaseFile);
      t.after(() => lock.release());
      assert.equal(ownerOf(lockFile), process.pid, 'a process started after the lock is not its owner');
    }

    {
      const { databaseFile, lockFile, written } = lockHolding(t, lockPath, {
        pid,
        since: new Date(Date.now() + HOUR).toISOString(),
      });
      assert.throws(
        () => acquireLock(databaseFile),
        refusedAs(LockHeldError, { pid, liveness: undefined, message: bareMessage(lockFile, pid) }),
      );
      assert.equal(readFileSync(lockFile, 'utf8'), written);
    }
  },
);

test('t1629 AT13 — the default boot time comes from the host', async (t) => {
  const { acquireLock, lockPath } = await loadLock();
  const { databaseFile, lockFile } = lockHolding(t, lockPath, {
    pid: GHOST_PID,
    since: '2000-01-01T00:00:00.000Z',
  });
  const { fake } = recordingSpawnSync(UNREADABLE);

  const lock = acquireLock(databaseFile, { platform: 'linux', kill: killSaysAlive, spawnSync: fake });
  t.after(() => lock.release());

  assert.equal(ownerOf(lockFile), process.pid);
});

for (const platform of PLATFORMS) {
  for (const [label, contents] of [
    ['absent', { pid: GHOST_PID }],
    ['a number', { pid: GHOST_PID, since: SINCE_MS }],
    ["'yesterday'", { pid: GHOST_PID, since: 'yesterday' }],
  ] as const) {
    test(`t1629 AT14 — ${platform}: since is ${label} → refused as before, the boot rule does not apply`, async (t) => {
      const { acquireLock, lockPath, LockHeldError } = await loadLock();
      const { databaseFile, lockFile, written } = lockHolding(t, lockPath, contents);
      const { fake, commands } = hostSpawnSync(platform, { start: SINCE_MS + 2 * HOUR });

      assert.throws(
        () => acquireLock(databaseFile, { platform, kill: killSaysAlive, spawnSync: fake, uptime: () => 1 }),
        refusedAs(
          LockHeldError,
          platform === 'win32'
            ? undecidedOn(platform, lockFile, GHOST_PID)
            : provenOn(platform, lockFile, GHOST_PID),
        ),
      );
      assert.equal(readFileSync(lockFile, 'utf8'), written, 'the lock is not touched');
      assert.deepEqual(commands(), platform === 'win32' ? ['tasklist.exe'] : []);
    });
  }
}
