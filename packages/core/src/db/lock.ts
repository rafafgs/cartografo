/**
 * Single-process guard over the database file (t209, D1).
 *
 * D1 — only the server writes to the database — has a static half already:
 * `scripts/check-single-writer.mjs` keeps the driver confined to this directory,
 * at lint time. What it cannot see is a SECOND `cartografo up` against the same
 * `CARTOGRAFO_DB_PATH`: two processes, each of them a legitimate single writer,
 * migrating the same file and racing to mint the operator credential — a race
 * whose prize is two different tokens announced as if each were the only one.
 * This module is the runtime half of the same rule.
 *
 * A sidecar file and not `PRAGMA locking_mode = EXCLUSIVE`, deliberately: an
 * OS-level lock dies with the process holding it, leaving nothing to inspect,
 * and a control plane that took a `kill -9` would then be indistinguishable
 * from one that never ran. A file naming a pid can be READ — and a pid that
 * names nothing is exactly what makes a takeover safe instead of a guess. It
 * also keeps SQLite's own semantics untouched: how the database is opened does
 * not change, so whatever reads that file next (a backup, an operator's
 * `sqlite3 -readonly`) goes on working.
 *
 * A pid that can be signalled is not proof of an owner, on any platform. Every
 * operating system hands pids out again, and after a restart without a clean
 * stop the number in the lock may name anything at all (#73: a Windows system
 * process). So `since`, the instant the lock was written, is load-bearing on
 * every platform, and two facts are compared with it:
 *
 * - The START TIME of the process now holding the pid. A process that started
 *   after the lock was written cannot be the one that wrote it, and the lock is
 *   orphaned. A process that started before it may be the owner.
 * - The machine's last BOOT, as `Date.now() - os.uptime()`. A lock written
 *   before the last boot belongs to a process that no longer exists, whatever
 *   holds its pid now. This needs no fact about another process, so it covers
 *   the case where that process's start time cannot be read.
 *
 * The start time decides when it can be read; the boot rule decides only when
 * it cannot. A readable start time that does not make the process later than
 * the lock wins over the boot rule: a process older than a lock that is older
 * than the boot means one of the clocks is wrong, and the lock is respected.
 *
 * On Windows `process.kill(pid, 0)` is not even a liveness test: a process
 * ended with `taskkill /T /F` whose handle is still held elsewhere keeps
 * `OpenProcess` succeeding. There `tasklist` has to list that exact pid first,
 * and the creation time comes from PowerShell, compared strictly with `since`.
 * On Linux and macOS it comes from `ps -o lstart=`, in UTC under the C locale.
 * `lstart` truncates to the earlier second, which errs towards "owner".
 *
 * The tolerance M (`CLOCK_TOLERANCE_MS`, one minute) applies to the boot rule
 * on every platform and to the POSIX start-time rule. cartografo takes the lock
 * within moments of starting, and `os.uptime()` and a Linux start time are both
 * derived from a clock that small corrections move; without a margin a live
 * owner could look newer than its own lock. The price: a lock written less than
 * a minute before the boot, or a pid reused within a minute of the lock, is
 * still refused, with the manual check. The Windows creation-time comparison
 * stays strict (t1623).
 *
 * Whenever no rule can decide, the lock is respected (fail closed), with the
 * refusal saying how to check by hand. No rule takes over a lock on a fact it
 * could not read. Known limits, stated:
 *
 * - Fast Startup. A Windows shutdown with Fast Startup hibernates the kernel
 *   session. libuv reads the Windows uptime from `GetTickCount64`, which
 *   Microsoft documents as including sleep and hibernation; the pages read say
 *   nothing about Fast Startup. If the counter is not reset there, the boot rule
 *   does not fire and the creation-time rule is the only one for that case. Not
 *   verified on a real Windows.
 * - Clock steps. A clock set back never causes a takeover through the boot
 *   rule. A clock stepped FORWARD by more than M after the lock was written can.
 *   On Windows and macOS a readable, recorded creation time prevents it (it wins
 *   over the boot rule). On Linux the start time is derived from the boot time
 *   and moves with the clock, so it does not: a known limit.
 * - A `ps` that is missing or does not accept these options (slim container
 *   images) leaves the start time unreadable: only the boot rule applies.
 *
 * The assumption, stated: one local filesystem and pids that mean something on
 * it. It is the same assumption the rest of the runner and CLI already make,
 * and the database is a local file by decision (D17).
 */

import { spawnSync } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs';
import { uptime as osUptime } from 'node:os';
import path from 'node:path';

/**
 * M: how far two clocks may disagree before a start time or a boot settles
 * ownership. See the module header for why it exists and what it costs.
 */
const CLOCK_TOLERANCE_MS = 60_000;

/** What `acquireLock` writes, and the only thing it knows how to read back. */
interface LockContents {
  /** Process that owns the lock. */
  pid: number;
  /**
   * When it took it. Load-bearing on every platform: compared with the start
   * time of whatever holds the pid now, and with the machine's last boot, to
   * tell the owner from a later process reusing its pid.
   */
  since: string;
}

/** What could be read back from a lock file: a usable pid, and `since` exactly as found. */
interface Owner {
  readonly pid: number;
  /** Not validated here: see {@link sinceOf} for when it is usable. */
  readonly since: unknown;
}

/**
 * Path of the lock that guards a database file.
 *
 * @param databaseFilePath Path of the database file.
 * @returns Path of the sidecar, next to the database.
 */
export function lockPath(databaseFilePath: string): string {
  return `${databaseFilePath}.lock`;
}

/**
 * Another control plane is already up over this database.
 *
 * It carries the pid and the path because the message is the whole answer the
 * operator gets: the number to look for (or to `kill`) and the file to look at.
 * When it could not be decided whether that pid is the owner, the same line
 * also says how to check and which file to delete.
 */
export class LockHeldError extends Error {
  /** Process that holds the lock. */
  readonly pid: number;
  /** Lock file it holds. */
  readonly path: string;
  /** Which Windows path decided "alive"; `undefined` off Windows. */
  readonly liveness: WindowsLiveness | undefined;

  /**
   * @param pid Process the lock names.
   * @param lockFilePath Lock file naming it.
   * @param liveness Which Windows path decided; omitted off Windows, which is
   *   also what selects the POSIX manual check.
   * @param undecided Ownership could not be decided: append the manual check.
   */
  constructor(pid: number, lockFilePath: string, liveness?: WindowsLiveness, undecided = false) {
    let message = `cartografo: another control plane already owns ${lockFilePath} (pid ${pid})`;
    if (liveness !== undefined) {
      message += `. Windows liveness check: ${liveness}.`;
      if (undecided) message += ` ${manualCheck(pid, lockFilePath)}`;
    } else if (undecided) {
      message += `. ${posixManualCheck(pid, lockFilePath)}`;
    }
    super(message);
    this.name = 'LockHeldError';
    this.pid = pid;
    this.path = lockFilePath;
    this.liveness = liveness;
  }
}

/** How a Windows refusal knows the owner is alive: `tasklist` said so, or could not say. */
export type WindowsLiveness = 'confirmed by tasklist' | 'tasklist unavailable, assumed alive';

/** Test seams of the liveness check: the platform, `kill`, `spawnSync` and `uptime`. */
export interface LockSeams {
  /** Default `process.platform`. */
  readonly platform?: NodeJS.Platform;
  /** Default `process.kill`, called as `kill(pid, 0)`. */
  readonly kill?: typeof process.kill;
  /** Default `node:child_process`'s `spawnSync`: `tasklist` and PowerShell on Windows, `ps` elsewhere. */
  readonly spawnSync?: typeof spawnSync;
  /**
   * Seconds since the last boot, default `node:os`'s `uptime`. The boot is
   * `Date.now() - uptime() * 1000`; it is unreadable when this throws or
   * returns anything but a finite number above zero.
   */
  readonly uptime?: () => number;
}

/** How an operator settles by hand what the Linux and macOS check could not. */
function posixManualCheck(pid: number, lockFilePath: string): string {
  return (
    'The process start time did not settle who owns the lock. ' +
    `To check, run in a terminal: ps -p ${pid} -o lstart,command ` +
    `(if that process is not cartografo, delete ${lockFilePath} and start again).`
  );
}

/** How an operator settles by hand what the Windows check could not. */
function manualCheck(pid: number, lockFilePath: string): string {
  return (
    'The process creation time could not be compared with the lock. To check, run in PowerShell: ' +
    `Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" | ` +
    'Format-List Name,CreationDate,CommandLine. ' +
    `If that process is not cartografo, delete ${lockFilePath} and start again.`
  );
}

/**
 * What the liveness check concluded about a lock owner:
 *
 * - `dead`: nobody holds the lock: no such process, one started more than the
 *   tolerance after it (strictly after it on Windows), or, when that start time
 *   cannot be read, a lock written before the last boot.
 * - `alive`: off Windows, the process holding the pid started no later than
 *   `since`, or `since` is unusable and the pid can be signalled.
 * - `undecided`: off Windows, the start time is within the tolerance after
 *   `since`, or unreadable while the boot rule did not fire.
 * - `confirmed`: on Windows, the listed process is old enough to have written it.
 * - `uncompared`: on Windows, listed, but its creation time could not be
 *   compared with `since` and the boot rule did not fire.
 * - `unconfirmed`: `tasklist` could not answer and the boot rule did not fire.
 */
type Verdict = 'dead' | 'alive' | 'undecided' | 'confirmed' | 'uncompared' | 'unconfirmed';

/** A lock taken. Releasing it is the only thing its holder can do. */
export interface Lock {
  /** Gives the lock back. Idempotent, and never touches somebody else's. */
  release: () => void;
}

/**
 * Reads the owner the lock file names.
 *
 * @param lockFile Path of the lock file.
 * @returns The pid and `since`, or `null` when the file is gone, unreadable or names no
 *   usable pid — a process killed between the `open` and the `write` leaves an
 *   empty file, and the three cases are one and the same to whoever asks.
 */
function readOwner(lockFile: string): Owner | null {
  let contents: string;
  try {
    contents = readFileSync(lockFile, 'utf8');
  } catch {
    return null;
  }

  let parsed: Partial<LockContents>;
  try {
    parsed = JSON.parse(contents) as Partial<LockContents>;
  } catch {
    return null;
  }

  const { pid, since } = parsed;
  return typeof pid === 'number' && Number.isInteger(pid) && pid > 0 ? { pid, since } : null;
}

/** Whether two reads of the lock file name the same pid and the same `since`. */
function sameOwner(a: Owner | null, b: Owner | null): boolean {
  // Serialized, so that a `since` that is not a string still equals itself.
  return a?.pid === b?.pid && JSON.stringify(a?.since) === JSON.stringify(b?.since);
}

/**
 * Splits one CSV row into its fields, honouring `"..."` quoting (a quoted field
 * may hold commas, and `""` inside it is a literal quote).
 */
function csvFields(row: string): string[] {
  const fields: string[] = [];
  let current = '';
  let quoted = false;
  for (let i = 0; i < row.length; i += 1) {
    const char = row[i];
    if (quoted) {
      if (char === '"' && row[i + 1] === '"') {
        current += '"';
        i += 1;
      } else if (char === '"') {
        quoted = false;
      } else {
        current += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ',') {
      fields.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  fields.push(current);
  return fields;
}

/**
 * Asks `tasklist` whether a process with exactly this pid exists.
 *
 * Only CSV rows are read, never message text: with nothing to list `tasklist`
 * prints a localized `INFO:` line and still exits 0. A row matches when its
 * SECOND field is the decimal pid — the image name before it may hold a comma,
 * and the pid appearing in another field (or as part of another pid) is no match.
 *
 * @returns `listed`, `dead` when a clean run lists no such row, `unconfirmed`
 *   when `tasklist` could not answer (fail closed).
 */
function confirmWithTasklist(
  pid: number,
  run: typeof spawnSync,
): 'listed' | 'dead' | 'unconfirmed' {
  const result = run('tasklist.exe', ['/FI', `PID eq ${pid}`, '/NH', '/FO', 'CSV'], {
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true,
  });
  if (result.error !== undefined || result.status !== 0 || typeof result.stdout !== 'string') {
    return 'unconfirmed';
  }
  const listed = result.stdout
    .split(/\r?\n/)
    .some((row) => csvFields(row)[1] === String(pid));
  return listed ? 'listed' : 'dead';
}

/**
 * Asks PowerShell when the process under this pid was created.
 *
 * The script holds no double quote, so Windows argument quoting never comes into
 * play. Only a bare run of digits is an answer: anything around it means the
 * output is not what was asked for.
 *
 * @returns Epoch milliseconds, or `null` when they could not be read.
 */
function creationTimeOf(pid: number, run: typeof spawnSync): number | null {
  const script =
    `([DateTimeOffset](Get-CimInstance -ClassName Win32_Process -Filter 'ProcessId=${pid}')` +
    '.CreationDate).ToUnixTimeMilliseconds()';
  const result = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    timeout: 15000,
    windowsHide: true,
  });
  if (result.error !== undefined || result.status !== 0 || typeof result.stdout !== 'string') {
    return null;
  }
  const printed = result.stdout.trim();
  return /^\d+$/.test(printed) ? Number(printed) : null;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** One `lstart` date under the C locale, e.g. `Thu Dec  3 17:23:02 2026`, and nothing else. */
const LSTART = /^([A-Z][a-z]{2}) ([A-Z][a-z]{2}) {1,2}(\d{1,2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/;

/**
 * Asks `ps` when the process under this pid started (Linux and macOS).
 *
 * `LC_ALL=C` fixes the English day and month names and `TZ=UTC0` makes the
 * printed time UTC, so it is converted with `Date.UTC` and never with a
 * local-time parse. Only one whole date is an answer, and it has to name a real
 * instant (the weekday included): anything else means the output is not what
 * was asked for.
 *
 * @returns Epoch milliseconds, truncated to the second, or `null` when they could not be read.
 */
function startTimeOf(pid: number, run: typeof spawnSync): number | null {
  const result = run('ps', ['-o', 'lstart=', '-p', String(pid)], {
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true,
    env: { ...process.env, LC_ALL: 'C', TZ: 'UTC0' },
  });
  if (result.error !== undefined || result.status !== 0 || typeof result.stdout !== 'string') {
    return null;
  }
  const match = LSTART.exec(result.stdout.trim());
  if (match === null) return null;
  const [, weekday, monthName, day, hours, minutes, seconds, year] = match;
  const month = MONTHS.indexOf(monthName ?? '');
  if (month < 0) return null;
  const started = Date.UTC(
    Number(year),
    month,
    Number(day),
    Number(hours),
    Number(minutes),
    Number(seconds),
  );
  const at = new Date(started);
  const exact =
    at.getUTCDate() === Number(day) &&
    at.getUTCMonth() === month &&
    at.getUTCHours() === Number(hours) &&
    at.getUTCMinutes() === Number(minutes) &&
    at.getUTCSeconds() === Number(seconds) &&
    WEEKDAYS[at.getUTCDay()] === weekday;
  return exact ? started : null;
}

/**
 * The lock's `since` as epoch milliseconds, when it is usable: a string that
 * `Date.parse` turns into a finite number. An unusable `since` costs no query
 * and disables every rule that compares with it.
 */
function sinceOf(owner: Owner): number | null {
  const since = typeof owner.since === 'string' ? Date.parse(owner.since) : Number.NaN;
  return Number.isFinite(since) ? since : null;
}

/**
 * Was the lock written before the machine's last boot (by more than the tolerance)?
 *
 * The boot is `Date.now() - uptime() * 1000`: a synchronous kernel read, with no
 * process spawned and no time zone involved. An unreadable uptime (it throws,
 * or is not a finite number above zero) answers `false`: no takeover on a fact
 * that could not be read.
 */
function olderThanBoot(since: number, seams: LockSeams): boolean {
  let seconds: number;
  try {
    seconds = (seams.uptime ?? osUptime)();
  } catch {
    return false;
  }
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return false;
  const boot = Date.now() - seconds * 1000;
  return since < boot - CLOCK_TOLERANCE_MS;
}

/**
 * Could the listed Windows process under the owner's pid have written the lock?
 *
 * A readable creation time decides, strictly: later than `since` means it could
 * not (the pid was reused), otherwise it could, whatever the boot says. Only
 * when it cannot be read does the boot rule decide.
 *
 * @param since The lock's usable `since`, epoch milliseconds.
 * @returns `dead` for a reused pid or a lock older than the boot, `confirmed`
 *   for a process old enough to be the owner, `uncompared` otherwise.
 */
function compareWithCreationTime(
  pid: number,
  since: number,
  run: typeof spawnSync,
  seams: LockSeams,
): Verdict {
  const created = creationTimeOf(pid, run);
  if (created !== null) return created > since ? 'dead' : 'confirmed';
  return olderThanBoot(since, seams) ? 'dead' : 'uncompared';
}

/**
 * Could the process under the owner's pid have written the lock (Linux, macOS)?
 *
 * A readable start time decides: more than the tolerance after `since` means it
 * could not; no later than `since` means it could, whatever the boot says; in
 * between nothing is settled. Only when it cannot be read does the boot rule
 * decide.
 *
 * @param since The lock's usable `since`, epoch milliseconds.
 */
function compareWithStartTime(
  pid: number,
  since: number,
  run: typeof spawnSync,
  seams: LockSeams,
): Verdict {
  const started = startTimeOf(pid, run);
  if (started !== null) {
    if (started > since + CLOCK_TOLERANCE_MS) return 'dead';
    return started <= since ? 'alive' : 'undecided';
  }
  return olderThanBoot(since, seams) ? 'dead' : 'undecided';
}

/**
 * Is the process that wrote the lock still there?
 *
 * Signal `0` runs no handler: it only asks the kernel whether the pid can be
 * signalled. Failing with anything but `EPERM` is `dead`, and nothing else is
 * asked. `EPERM` counts as a process that EXISTS — it belongs to somebody else,
 * and reading it as dead would hand the database to two writers on a machine
 * where two users share it.
 *
 * That answer is only the beginning: an existing process is the owner only if
 * it is old enough to have written the lock. See the header for the rules,
 * {@link compareWithStartTime} and {@link compareWithCreationTime} for each
 * platform. With no usable `since` there is nothing to compare: off Windows the
 * pid alone refuses, on Windows `tasklist` alone decides.
 *
 * @param owner Pid and `since` read from the lock file.
 * @returns See {@link Verdict}.
 */
function judgeOwner(owner: Owner, seams: LockSeams): Verdict {
  const { pid } = owner;
  const platform = seams.platform ?? process.platform;
  const kill = seams.kill ?? process.kill;
  try {
    kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') return 'dead';
  }
  const since = sinceOf(owner);
  const run = seams.spawnSync ?? spawnSync;
  if (platform !== 'win32') {
    return since === null ? 'alive' : compareWithStartTime(pid, since, run, seams);
  }
  const listing = confirmWithTasklist(pid, run);
  if (listing === 'dead') return 'dead';
  if (since === null) return listing === 'listed' ? 'uncompared' : 'unconfirmed';
  if (listing === 'unconfirmed') return olderThanBoot(since, seams) ? 'dead' : 'unconfirmed';
  return compareWithCreationTime(pid, since, run, seams);
}

/** The refusal that goes with a verdict other than `dead`. */
function refusalFor(pid: number, lockFile: string, verdict: Verdict): LockHeldError {
  if (verdict === 'unconfirmed') {
    return new LockHeldError(pid, lockFile, 'tasklist unavailable, assumed alive', true);
  }
  if (verdict === 'alive') return new LockHeldError(pid, lockFile);
  if (verdict === 'undecided') return new LockHeldError(pid, lockFile, undefined, true);
  return new LockHeldError(pid, lockFile, 'confirmed by tasklist', verdict === 'uncompared');
}

/**
 * Creates the lock file, or fails with `EEXIST`.
 *
 * `'wx'` is `O_CREAT | O_EXCL`: create-if-absent and the test-and-create are one
 * single syscall. That indivisibility is the whole mechanism — a `existsSync`
 * followed by a `writeFileSync` would be the very check-then-act race this
 * module exists to close.
 *
 * @param lockFile Path of the lock file.
 */
function takeFile(lockFile: string): void {
  const handle = openSync(lockFile, 'wx');
  try {
    const contents: LockContents = { pid: process.pid, since: new Date().toISOString() };
    writeSync(handle, `${JSON.stringify(contents)}\n`);
  } finally {
    closeSync(handle);
  }
}

/** Removes the lock file, saying nothing if it is already gone. */
function removeFile(lockFile: string): void {
  try {
    unlinkSync(lockFile);
  } catch {
    // Somebody else got there first: the goal was for it not to be there.
  }
}

/**
 * Takes the lock over a database file, or refuses to start.
 *
 * A lock left behind by a process that no longer exists is taken over with no
 * error and no ceremony, even if a later process now holds its pid: one that
 * started after the lock was written, or, when its start time cannot be read,
 * any process at all once the lock predates the last boot (see the header).
 * Nobody is holding anything, and demanding a manual cleanup after a `kill -9`
 * or a restart would trade a real failure mode for a fake one — the cost falls
 * on the one-command start, which is a recorded quality non-negotiable
 * (`notes/2026-08-14-extension-and-quality.md`).
 *
 * Judging runs `ps` (up to 5 s), or `tasklist` and PowerShell (up to 5 s and
 * 15 s) on Windows, so the file is read again before it is removed: a lock that
 * changed in the meantime belongs to a faster starter and is judged on its own
 * in the next round.
 *
 * @param databaseFilePath Path of the database file to be guarded.
 * @param seams Platform, `kill`, `spawnSync` and `uptime` of the liveness check;
 *   the real ones by default.
 * @returns The lock, with what gives it back.
 * @throws {LockHeldError} When a process that may have written the lock still
 *   holds its pid, or when no rule could tell whether it does.
 */
export function acquireLock(databaseFilePath: string, seams: LockSeams = {}): Lock {
  const lockFile = lockPath(databaseFilePath);

  // The directory, which until t209 was created by `openDatabase` — and which
  // now nobody would have created yet, because taking the lock first is the
  // whole point. `npx cartografo` against a `CARTOGRAFO_DB_PATH` in a directory
  // that does not exist is the ordinary first run, not an edge case.
  mkdirSync(path.dirname(lockFile), { recursive: true });

  // Two rounds, never more: the second only ever runs after an abandoned file
  // was removed or replaced under us, and needing a third would mean somebody is
  // recreating it as fast as it is deleted — at which point "another control
  // plane owns it" has stopped being a guess.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      takeFile(lockFile);
      return {
        release: () => {
          // Only if it is still OURS. Between the takeover of a stale lock and
          // this call there may be another owner, and releasing the lock of a
          // running control plane would open the door this module closes.
          if (readOwner(lockFile)?.pid !== process.pid) return;
          removeFile(lockFile);
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;

      const holder = readOwner(lockFile);
      if (holder !== null) {
        const verdict = judgeOwner(holder, seams);
        if (verdict !== 'dead') throw refusalFor(holder.pid, lockFile, verdict);
      }
      // Remove only what was judged: see the note on re-reading above.
      if (sameOwner(readOwner(lockFile), holder)) removeFile(lockFile);
    }
  }

  const holder = readOwner(lockFile);
  if (holder !== null) throw new LockHeldError(holder.pid, lockFile);
  throw new Error(`cartografo: ${lockFile} is being recreated by another process`);
}
