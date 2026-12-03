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
 * On Windows the pid alone is not a liveness test. Windows recycles pids fast,
 * so a number that once named the owner may now name something unrelated; and a
 * process ended with `taskkill /T /F` whose handle is still held elsewhere keeps
 * `OpenProcess` — hence `process.kill(pid, 0)` — succeeding. There `tasklist` is
 * the first confirmation: it has to list that exact pid. A listed pid proves
 * only that SOME process holds the number, so the creation time of that process
 * is then compared with the lock's `since`: a process created after the lock was
 * written cannot be the one that wrote it, and the lock is orphaned. Whenever
 * either question cannot be answered the lock is respected (fail closed), with
 * the refusal saying which path decided and how to check by hand.
 *
 * The assumption, stated: one local filesystem and pids that mean something on
 * it. It is the same assumption the rest of the runner and CLI already make,
 * and the database is a local file by decision (D17).
 */

import { spawnSync } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs';
import path from 'node:path';

/** What `acquireLock` writes, and the only thing it knows how to read back. */
interface LockContents {
  /** Process that owns the lock. */
  pid: number;
  /** When it took it. Read on Windows, to tell the owner from a later process reusing its pid. */
  since: string;
}

/** What could be read back from a lock file: a usable pid, and `since` exactly as found. */
interface Owner {
  readonly pid: number;
  /** Not validated: only the Windows creation-time check cares what it holds. */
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
 * When Windows could not decide whether that pid is the owner, the same line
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
   * @param liveness Which Windows path decided; omitted off Windows.
   * @param undecided Ownership could not be decided: append the manual check.
   */
  constructor(pid: number, lockFilePath: string, liveness?: WindowsLiveness, undecided = false) {
    let message = `cartografo: another control plane already owns ${lockFilePath} (pid ${pid})`;
    if (liveness !== undefined) message += `. Windows liveness check: ${liveness}.`;
    if (undecided) message += ` ${manualCheck(pid, lockFilePath)}`;
    super(message);
    this.name = 'LockHeldError';
    this.pid = pid;
    this.path = lockFilePath;
    this.liveness = liveness;
  }
}

/** How a Windows refusal knows the owner is alive: `tasklist` said so, or could not say. */
export type WindowsLiveness = 'confirmed by tasklist' | 'tasklist unavailable, assumed alive';

/** Test seams of the liveness check: the platform, `kill` and `spawnSync`. */
export interface LockSeams {
  /** Default `process.platform`. */
  readonly platform?: NodeJS.Platform;
  /** Default `process.kill`, called as `kill(pid, 0)`. */
  readonly kill?: typeof process.kill;
  /** Default `node:child_process`'s `spawnSync`. */
  readonly spawnSync?: typeof spawnSync;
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
 * - `dead`: nobody holds the lock (no such process, or one created after it).
 * - `alive`: off Windows, the pid can be signalled.
 * - `confirmed`: on Windows, the listed process is old enough to have written it.
 * - `uncompared`: listed, but its creation time could not be compared with `since`.
 * - `unconfirmed`: `tasklist` could not answer.
 */
type Verdict = 'dead' | 'alive' | 'confirmed' | 'uncompared' | 'unconfirmed';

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

/**
 * Could the listed process under the owner's pid have written the lock?
 *
 * Strictly later than `since` means it could not: the pid was reused. An unusable
 * `since` costs no query, because there would be nothing to compare it with.
 *
 * @returns `dead` for a reused pid, `confirmed` for a process old enough to be
 *   the owner, `uncompared` when either time is missing.
 */
function compareWithCreationTime(owner: Owner, run: typeof spawnSync): Verdict {
  const since = typeof owner.since === 'string' ? Date.parse(owner.since) : Number.NaN;
  if (!Number.isFinite(since)) return 'uncompared';
  const created = creationTimeOf(owner.pid, run);
  if (created === null) return 'uncompared';
  return created > since ? 'dead' : 'confirmed';
}

/**
 * Is the process that wrote the lock still there?
 *
 * Signal `0` runs no handler: it only asks the kernel whether the pid can be
 * signalled. `EPERM` counts as ALIVE — it means the process exists and belongs
 * to somebody else, and reading it as dead would hand the database to two
 * writers on a machine where two users share it.
 *
 * On Windows that answer is only the beginning: see the header for why,
 * {@link confirmWithTasklist} and {@link compareWithCreationTime} for the rest.
 *
 * @param owner Pid and `since` read from the lock file.
 * @returns See {@link Verdict}; `alive` is only ever returned off Windows.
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
  if (platform !== 'win32') return 'alive';
  const run = seams.spawnSync ?? spawnSync;
  const listing = confirmWithTasklist(pid, run);
  return listing === 'listed' ? compareWithCreationTime(owner, run) : listing;
}

/** The refusal that goes with a verdict other than `dead`. */
function refusalFor(pid: number, lockFile: string, verdict: Verdict): LockHeldError {
  if (verdict === 'unconfirmed') {
    return new LockHeldError(pid, lockFile, 'tasklist unavailable, assumed alive', true);
  }
  if (verdict === 'alive') return new LockHeldError(pid, lockFile);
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
 * A lock left behind by a process that no longer exists (on Windows, even if a
 * later process now holds its pid) is taken over with no error and no ceremony:
 * nobody is holding anything, and demanding a manual cleanup after a `kill -9`
 * would trade a real failure mode for a fake one — the cost falls on the one-command start, which is a recorded quality
 * non-negotiable (`notes/2026-08-14-extension-and-quality.md`).
 *
 * Judging can take seconds on Windows, so the file is read again before it is
 * removed: a lock that changed in the meantime belongs to a faster starter and
 * is judged on its own in the next round.
 *
 * @param databaseFilePath Path of the database file to be guarded.
 * @param seams Platform, `kill` and `spawnSync` of the liveness check; the real ones by default.
 * @returns The lock, with what gives it back.
 * @throws {LockHeldError} When a LIVE process already owns the file, or when
 *   Windows cannot tell whether it does.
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
