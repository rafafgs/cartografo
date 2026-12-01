/**
 * A report that is not valid JSON is a failed attempt of its node (t1580).
 *
 * The incident (data-engineering-factory#66): an `objectify` session completed
 * and printed its whole entry in the `resultado` block, with one comma missing.
 * The parser read "no report", `/finish` carried no `output`, the control plane
 * refused the empty object against the pinned skill's schema, and the job
 * blocked on the first occurrence with a reason that sent the operator to the
 * node's contract. The content was right and only the syntax was wrong — and it
 * happened in 1 run out of 80, so the next attempt almost always works.
 *
 * So such a session is closed `failed`, with `failure_kind: "invalid_report"`
 * and the parse failure in `error`, and the dispatch rejects like it does for
 * any other failed session: the job stays on its node and the next tick runs it
 * again. The CAP is the control plane's streak guard (`max_consecutive_failures`),
 * which counts these closures like any other `failed` one and, when the attempts
 * run out, says the report did not parse. No second counter lives here.
 *
 * What is NOT reclassified, each on purpose:
 *
 * - a session that did not complete: it already failed on its own account;
 * - a job with no graph, or a node with no `output_schema`: nobody asked that
 *   session for a block, so a malformed one is not a broken promise;
 * - a session with a usable report: the last VALID block wins, and garbage
 *   written after it does not erase it (`parse-fenced-json.ts`);
 * - a session that asked a question: asking is the stronger fact, and the
 *   question is raised as before.
 *
 * Everything else — no block at all, and valid JSON that fails the schema —
 * keeps its behaviour, which this module never sees: `describeUnparseableReport`
 * answers `null` for both.
 */

import { parseInputRequest } from './parse-input-request.ts';
import { describeUnparseableReport, parseNodeResult } from './parse-node-result.ts';
import type { Outcome } from './report.ts';
import type { ResolvedNode } from './resolve-node.ts';
import { hasOutputSchema } from './result-protocol.ts';

/** The outcome the dispatch goes on with, and the parse failure when it changed. */
export interface ReportClassification {
  /** The engine's outcome untouched, or the same one closed `failed`. */
  outcome: Outcome;
  /** Present only when the session was reclassified: what `/finish` sends as `error`. */
  error?: string;
}

/**
 * Reclassifies a completed session whose report is not valid JSON.
 *
 * Run before the artifact upload and before the worktree release, so that a
 * reclassified session uploads nothing and keeps its tree like any failed one.
 *
 * @param outcome What the engine reported.
 * @param resolved The node the job stands on, or `null` without a graph.
 * @param output The session's decoded text.
 * @returns The same `outcome` object when nothing changes; otherwise a copy
 *   closed `failed` with `failure_kind: "invalid_report"`, and the parse failure.
 *   The exit code, usage and models stay as the engine reported them.
 */
export function classifyInvalidReport(
  outcome: Outcome,
  resolved: ResolvedNode | null,
  output: string,
): ReportClassification {
  if (outcome.status !== 'completed') return { outcome };
  if (resolved === null || !hasOutputSchema(resolved.node.contract?.output_schema)) {
    return { outcome };
  }
  if (parseNodeResult(output) !== null) return { outcome };

  const error = describeUnparseableReport(output);
  if (error === null || parseInputRequest(output) !== null) return { outcome };

  return { outcome: { ...outcome, status: 'failed', failureKind: 'invalid_report' }, error };
}

/**
 * The message the dispatch rejects with for a reclassified session.
 *
 * @param jobId The job whose node runs again.
 * @param error The parse failure.
 * @returns One line.
 */
export function invalidReportMessage(jobId: number, error: string): string {
  return (
    `the session of job ${String(jobId)} completed, but its report was not valid JSON ` +
    `(${error}); the node runs again`
  );
}
