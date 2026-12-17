/**
 * What a retained tree has to say about itself (t2198): which files were dirty,
 * how many there were and how many commits the session made.
 *
 * It exists because an `uncommitted_work` block used to name only the
 * directory, so whoever read it could not tell a disposable cache from lost
 * work, nor whether the session had committed, without opening that directory on
 * the runner's machine.
 *
 * Git only, and reports only: what a dirty tree MEANS stays with whoever called
 * the manager (`session-worktree.ts`), and nothing here ignores, discards or
 * commits a file.
 */

import { spawn } from 'node:child_process';

/** One dirty file, as `git status --porcelain=v1` names it. */
export interface UncommittedEntry {
  /** The two-character XY code, verbatim, spaces included. */
  status: string;
  /** Relative to the worktree root, unquoted; the NEW path of a rename or copy. */
  path: string;
}

/**
 * The detail of a tree retained because it was dirty.
 *
 * Spelled like the keys of the block's `data`, which it is spread into as is.
 */
export interface UncommittedReport {
  /** Tracked entries first, then untracked, cut to {@link LISTED_LIMIT}. */
  uncommitted: UncommittedEntry[];
  /** How many entries there were before the cut. */
  uncommitted_total: number;
  /** Commits the session made; `null` when it could not be measured. */
  session_commits: number | null;
}

/** How many dirty files a report lists. */
const LISTED_LIMIT = 20;

/** Exit code reported when `git` itself could not be executed. */
export const SPAWN_FAILURE = -1;

/** What one `git` invocation answered. */
export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Runs git and reads the whole of what it printed, never throwing.
 *
 * `spawn` and not `execFile`, whose `maxBuffer` (1 MiB by default) a status that
 * lists every untracked file exceeds.
 *
 * @param cwd Directory the command runs against.
 * @param args The command, minus `git -C <cwd>`.
 * @param input Written to stdin, for what would not fit in argv.
 * @returns Exit code and both streams.
 */
export function readGit(cwd: string, args: readonly string[], input = ''): Promise<GitResult> {
  return new Promise((resolve) => {
    const failed = (error: unknown): void => {
      resolve({ code: SPAWN_FAILURE, stdout: '', stderr: String(error) });
    };
    try {
      const child = spawn('git', ['-C', cwd, ...args], { windowsHide: true });
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
      child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
      child.on('error', failed);
      // A git that exits before reading its input closes the pipe under us; the
      // exit code is what says what happened.
      child.stdin.on('error', () => {});
      child.on('close', (code) => {
        resolve({
          code: code ?? SPAWN_FAILURE,
          stdout: Buffer.concat(stdout).toString('utf8'),
          stderr: Buffer.concat(stderr).toString('utf8'),
        });
      });
      child.stdin.end(input);
    } catch (error) {
      failed(error);
    }
  });
}

/**
 * Reads the output of `git status --porcelain=v1 -z`.
 *
 * Each entry is `XY <path>` and ends in NUL. A rename or a copy is followed by
 * one more NUL-terminated field, the original path, which is consumed here.
 */
function parseStatus(output: string): UncommittedEntry[] {
  const fields = output.split('\0');
  const entries: UncommittedEntry[] = [];
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index];
    if (field === '') continue;
    const status = field.slice(0, 2);
    entries.push({ status, path: field.slice(3) });
    if (/[RC]/.test(status)) index += 1;
  }
  return entries;
}

/**
 * The report of a dirty tree, out of the status that decided to retain it.
 *
 * @param status Output of `git status --porcelain=v1 -z --untracked-files=all`.
 * @param sessionCommits What {@link countSessionCommits} answered.
 */
export function uncommittedReport(status: string, sessionCommits: number | null): UncommittedReport {
  const entries = parseStatus(status);
  const tracked = entries.filter((entry) => entry.status !== '??');
  const untracked = entries.filter((entry) => entry.status === '??');
  return {
    uncommitted: [...tracked, ...untracked].slice(0, LISTED_LIMIT),
    uncommitted_total: entries.length,
    session_commits: sessionCommits,
  };
}

/**
 * The three keys a report adds to a block's `data`, `null` without a report:
 * an unknown value is never `0` nor an empty list.
 */
export function uncommittedData(report: UncommittedReport | undefined): Record<string, unknown> {
  return { uncommitted: null, uncommitted_total: null, session_commits: null, ...report };
}

/**
 * Every commit id the repository already holds when a tree is cut: the tree's
 * `HEAD` and every branch, remote-tracking ref and tag.
 *
 * @returns The ids, or `null` when git could not say.
 */
export async function snapshotRefs(worktreePath: string): Promise<string[] | null> {
  const head = await readGit(worktreePath, ['rev-parse', '--verify', 'HEAD']);
  const refs = await readGit(worktreePath, [
    'for-each-ref',
    '--format=%(objectname)',
    'refs/heads',
    'refs/remotes',
    'refs/tags',
  ]);
  if (head.code !== 0 || refs.code !== 0) return null;
  return [...new Set(`${head.stdout}${refs.stdout}`.split('\n').filter((id) => id !== ''))];
}

/**
 * How many commits `HEAD` reaches that nothing in the snapshot did.
 *
 * So the commits of earlier attempts on the same branch, and existing commits
 * the session merged in, are not counted, while its own merge commit is.
 *
 * @param worktreePath The tree the session worked in.
 * @param snapshot What {@link snapshotRefs} answered when it was cut.
 * @returns The count, or `null` without a snapshot or when git could not say.
 */
export async function countSessionCommits(
  worktreePath: string,
  snapshot: readonly string[] | null,
): Promise<number | null> {
  if (snapshot === null) return null;
  const revisions = ['HEAD', ...snapshot.map((id) => `^${id}`)];
  const counted = await readGit(
    worktreePath,
    ['rev-list', '--count', '--stdin'],
    `${revisions.join('\n')}\n`,
  );
  return counted.code === 0 ? Number(counted.stdout.trim()) : null;
}
