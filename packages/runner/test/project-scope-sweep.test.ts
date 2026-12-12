/**
 * Sweep: every caller of a project-scoped route is accounted for (t1961, AT7).
 *
 * The dispatch's client now refuses an unscoped call (see
 * `dispatch/control-plane-client.ts`), but the runner is not the only caller of
 * the control plane, and the guard cannot see a call it was not wired into. This
 * sweep is the repository's pattern for that (`write-scope-guard.test.ts` and
 * `partition-guard.test.ts` in the core): derive the routes from the live
 * control plane, find every source file that names one, and require each to be
 * on an audited list — `scoped` (the file sends `project_id`) or
 * `default-by-design` (the server's default is the right answer, and why).
 *
 * A new caller that is on neither list fails here, and so a new caller cannot
 * quietly read project 1 for somebody who meant project 5.
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { probeGuardedReads } from './dispatch/guarded-routes-probe.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..', '..');

/** The directories swept, repository-relative. */
const SWEPT = [
  'packages/runner/src',
  'packages/cost-surveyor/src',
  'packages/surveyor/src',
  'packages/mcp/src',
  'packages/core/src/cli',
];

interface Audit {
  kind: 'scoped' | 'default-by-design';
  /** A file, or a directory when it ends in `/`. */
  reason: string;
}

/**
 * The audited list. A key ending in `/` covers every file under it.
 *
 * `scoped`: the file sends `project_id` (or the dispatch's `withProject`).
 * `default-by-design`: an absent project is the right answer there, and the
 * reason says why.
 */
const AUDITED: Record<string, Audit> = {
  'packages/runner/src/dispatch/': {
    kind: 'scoped',
    reason: 'the dispatch works one project and its client refuses an unscoped call (t1961)',
  },
  'packages/runner/src/synthesizer/control-plane-client.ts': {
    kind: 'scoped',
    reason: 'the synthesizer client takes the project of the class it works',
  },
  'packages/runner/src/mcp/write-external-outputs.ts': {
    kind: 'scoped',
    reason: 'it writes in the project of the job it settles',
  },
  'packages/runner/src/controller/control-plane-client.ts': {
    kind: 'scoped',
    reason: 'listJobs and getGraphVersion take the project the controller serves',
  },
  'packages/runner/src/intake/command-line.ts': {
    kind: 'scoped',
    reason: 'its --project flag scopes the class check and the draft; the routes here are help text',
  },
  'packages/runner/src/synthesizer/synthesize.ts': {
    kind: 'scoped',
    reason: 'it names the routes in help text and passes the project to its client',
  },
  'packages/surveyor/src/stream.ts': {
    kind: 'scoped',
    reason: 'the watcher always sends project_id on the event stream',
  },
  'packages/mcp/src/client.ts': {
    kind: 'scoped',
    reason: 'every tool with a project argument sends it, and the server refuses its omission when the installation holds several projects (t1961)',
  },
  'packages/mcp/src/tools.ts': {
    kind: 'scoped',
    reason: 'the tool schemas declare project_id and callTool requires it on a multi-project installation (t1961)',
  },
  'packages/runner/src/surveyor/proposal.ts': {
    kind: 'default-by-design',
    reason:
      'the flow surveyor refuses any project other than the default (packages/surveyor/src/cli.ts)',
  },
  'packages/cost-surveyor/src/client.ts': {
    kind: 'default-by-design',
    reason:
      'the cost surveyor refuses any project other than the default (packages/surveyor/src/cli.ts)',
  },
  'packages/runner/src/cli/prune.ts': {
    kind: 'default-by-design',
    reason: 'an unscoped job read answers 404 and leaves the entry alone (its own comment)',
  },
  'packages/core/src/cli/': {
    kind: 'default-by-design',
    reason: 'resolveProjectId always sends an id before any other call goes out',
  },
};

/**
 * What may follow a route in source: the end of a string, a query string or a
 * space. Anything else (`/blocks` after a job id) is ANOTHER route, which is not
 * necessarily a project-scoped one.
 */
const NOT_A_SEGMENT_CHAR = '(?=[?\'"`\\s]|$)';

/** One documented path as a pattern over source text: `{id}` is a segment or a `${...}`. */
function patternOf(documented: string): RegExp {
  const route = documented.slice(documented.indexOf(' ') + 1);
  const source = route
    .split(/(\{[^}]+\})/)
    .map((part) =>
      part.startsWith('{') ? '(?:[^/\'"`\\s]+|\\$\\{[^}]*\\})' : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
    )
    .join('');
  return new RegExp(`/v1${source}${NOT_A_SEGMENT_CHAR}`);
}

/** Source files under a directory, as absolute paths. */
function sourceFiles(directory: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') found.push(...sourceFiles(full));
    } else if (/\.(?:ts|mjs|js)$/.test(entry.name)) {
      found.push(full);
    }
  }
  return found;
}

/** The file's lines that are not a comment: naming a route in prose is not calling it. */
function codeOf(file: string): string {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => !/^\s*(?:\/\/|\/\*|\*)/.test(line))
    .join('\n');
}

/**
 * Every source file under `roots` that names one of the routes.
 *
 * @param roots Absolute directories to scan.
 * @param routes Documented routes (`GET /jobs/{id}`).
 * @returns Absolute paths, sorted.
 */
function filesNamingARoute(roots: readonly string[], routes: readonly string[]): string[] {
  const patterns = routes.map(patternOf);
  const hits: string[] = [];
  for (const root of roots) {
    for (const file of sourceFiles(root)) {
      const code = codeOf(file);
      if (patterns.some((pattern) => pattern.test(code))) hits.push(file);
    }
  }
  return hits.sort();
}

/** The audit that covers a repository-relative file, if any. */
function auditOf(relative: string): { key: string; audit: Audit } | undefined {
  for (const [key, audit] of Object.entries(AUDITED)) {
    if (key.endsWith('/') ? relative.startsWith(key) : relative === key) return { key, audit };
  }
  return undefined;
}

/** Calls of `createDispatchControlPlaneClient(` that do not name a project. */
function clientsWithoutProject(root: string): string[] {
  const offenders: string[] = [];
  for (const file of sourceFiles(root)) {
    const text = codeOf(file);
    for (const match of text.matchAll(/createDispatchControlPlaneClient\(/g)) {
      const before = text.slice(Math.max(0, match.index - 10), match.index);
      if (/function\s*$/.test(before)) continue;
      let depth = 1;
      let end = match.index + match[0].length;
      while (end < text.length && depth > 0) {
        if (text[end] === '(') depth += 1;
        if (text[end] === ')') depth -= 1;
        end += 1;
      }
      const argument = text.slice(match.index + match[0].length, end - 1).trim();
      // The dispatch hands over its own options, which carry `projectId`.
      const carries = /\bprojectId\b/.test(argument) || argument === 'options';
      if (!carries) offenders.push(`${path.relative(REPO_ROOT, file)}: (${argument.slice(0, 60)}…)`);
    }
  }
  return offenders;
}

test('t1961 AT7 — every file that names a project-scoped route is audited', async (t) => {
  const { guarded } = await probeGuardedReads(t);
  const roots = SWEPT.map((directory) => path.join(REPO_ROOT, directory));
  const named = filesNamingARoute(roots, guarded).map((file) => path.relative(REPO_ROOT, file));

  // Self-proof: the scanner sees files it must see, so an empty sweep cannot pass.
  assert.ok(
    named.includes('packages/runner/src/dispatch/session-spec.ts'),
    'the scanner finds the file that reads the answered questions',
  );

  const unlisted = named.filter((file) => auditOf(file) === undefined);
  assert.deepEqual(
    unlisted,
    [],
    `these files name a project-scoped route and are on neither audited list: ${unlisted.join(', ')}`,
  );

  // A route path is also the path of a WRITE (`POST /v1/sessions` shares the path
  // of `GET /v1/sessions`), so a directory entry is held to this as a whole: what
  // it covers, taken together, has to send the project. A single-file entry is
  // held to it alone. The dispatch's directory is also guarded at run time.
  const sendsProject = new Map<string, boolean>();
  for (const file of named) {
    const found = auditOf(file);
    assert.ok(found !== undefined);
    if (found.audit.kind !== 'scoped') continue;
    const mentions = /project_id|projectId|withProject/.test(
      readFileSync(path.join(REPO_ROOT, file), 'utf8'),
    );
    sendsProject.set(found.key, (sendsProject.get(found.key) ?? false) || mentions);
  }
  for (const [key, sends] of sendsProject) {
    assert.ok(sends, `${key} is audited as scoped and nothing it covers mentions the project`);
  }
});

test('t1961 AT7 — the audited list is well-formed and names files that exist', () => {
  for (const [key, audit] of Object.entries(AUDITED)) {
    assert.ok(audit.reason.trim() !== '', `${key} has no reason`);
    const full = path.join(REPO_ROOT, key);
    if (key.endsWith('/')) {
      assert.ok(sourceFiles(full).length > 0, `${key} holds no source file`);
    } else {
      assert.ok(readFileSync(full, 'utf8').length > 0, `${key} does not exist`);
    }
  }
});

test('t1961 AT7 — every dispatch client in the runner is built with a project', () => {
  const offenders = clientsWithoutProject(path.join(REPO_ROOT, 'packages/runner/src'));
  assert.deepEqual(offenders, [], `built without a projectId: ${offenders.join('; ')}`);
});

test('t1961 AT7 — self-proof: an unlisted file naming a project-scoped route is flagged', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'cartografo-t1961-sweep-'));
  try {
    mkdirSync(path.join(directory, 'src'));
    writeFileSync(
      path.join(directory, 'src', 'planted.ts'),
      "export const route = '/v1/input-requests?status=answered';\n",
    );
    writeFileSync(path.join(directory, 'src', 'quiet.ts'), "export const route = '/v1/runners';\n");
    const hits = filesNamingARoute([path.join(directory, 'src')], ['GET /input-requests']);
    assert.deepEqual(hits.map((file) => path.basename(file)), ['planted.ts']);
    assert.equal(auditOf('src/planted.ts'), undefined, 'and it is on no list');

    writeFileSync(
      path.join(directory, 'src', 'client.ts'),
      'const call = createDispatchControlPlaneClient({ urlBase });\n',
    );
    assert.equal(clientsWithoutProject(directory).length, 1);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
