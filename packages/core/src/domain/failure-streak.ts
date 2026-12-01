/**
 * The words of the streak cap: what a person reads on a job whose sessions on one
 * node kept ending `failed` or `timed_out` (t265, t1541) — and, since t1580,
 * when the last of them printed a report that is not valid JSON.
 *
 * Pure: no database and no clock. The repository counts the run and hands it
 * over; what is here is only how it reads, so the exact text and the durations
 * can be tested without timing noise.
 */

/** One session of a trailing run, in the columns the reason quotes. */
export interface StreakSession {
  id: number;
  status: string;
  timeout_reason: string | null;
  opened_at: string | null;
  finished_at: string | null;
}

/**
 * How long a session ran, in whole seconds, rounded down, with the leading zero
 * units left out: `4s`, `6m 12s`, `1h 0m 0s`, and `0s` under one second.
 *
 * @param openedAt When the session opened.
 * @param finishedAt When it was closed.
 * @returns The duration, or `an unknown time` when a stamp is missing or
 *   unparseable, or the end is before the start.
 */
export function formatRunDuration(openedAt: string | null, finishedAt: string | null): string {
  const elapsed = Date.parse(finishedAt ?? '') - Date.parse(openedAt ?? '');
  if (!Number.isFinite(elapsed) || elapsed < 0) return 'an unknown time';

  const total = Math.floor(elapsed / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = `${String(total % 60)}s`;

  if (hours > 0) return `${String(hours)}h ${String(minutes)}m ${seconds}`;
  return minutes > 0 ? `${String(minutes)}m ${seconds}` : seconds;
}

/**
 * The closing session of a run, when its report was not valid JSON (t1580).
 *
 * The runner closes such a session `failed` with `failure_kind:
 * "invalid_report"` and the parse failure in `error`.
 */
export interface InvalidReportClosure {
  sessionId: number;
  /** The parser's own message, or `null` when the closure carried none. */
  error: string | null;
}

/** One timed-out session as the list names it. */
function describeTimedOut(session: StreakSession): string {
  const watchdog = session.timeout_reason === null ? '' : ` (${session.timeout_reason})`;
  const ran = formatRunDuration(session.opened_at, session.finished_at);
  return `session ${String(session.id)} ran ${ran}${watchdog}`;
}

/**
 * The reason on a job the streak cap stopped.
 *
 * It names the node and the count because those two are what tells whoever opens
 * the job which sessions to go and read. A run with no timeout in it reads as it
 * did before timeouts were counted; one with timeouts also says how long each of
 * them ran and which watchdog ended it, because that is what tells a budget set
 * too low from an agent that hangs.
 *
 * When the session that reached the cap is an unparseable report, the reason
 * says that instead of sending the reader to the transcripts: the content was
 * very likely right and only the syntax was wrong, so the remedy is another run
 * of the node, not a change to it. Only the CLOSING session decides this; an
 * earlier invalid report in the run changes nothing.
 *
 * @param nodeId The node the sessions ran on.
 * @param run The trailing run, oldest first.
 * @param invalidReport The closing session, when its report was not valid JSON.
 * @returns One line of text.
 */
export function failureStreakReason(
  nodeId: string,
  run: readonly StreakSession[],
  invalidReport?: InvalidReportClosure,
): string {
  const total = String(run.length);
  const timedOut = run.filter((session) => session.status === 'timed_out');
  const failed = run.length - timedOut.length;

  let happened = `failed ${total} sessions in a row`;
  if (timedOut.length > 0) {
    happened =
      failed === 0
        ? `timed out ${total} sessions in a row`
        : `failed or timed out ${total} sessions in a row ` +
          `(${String(timedOut.length)} timed out, ${String(failed)} failed)`;
  }

  const head =
    `Node \`${nodeId}\` ${happened}, which is the cap for this problem class. The job ` +
    'stopped here instead of going on being leased: every attempt costs a whole session';
  const timedOutList =
    timedOut.length === 0 ? '' : ` Timed out: ${timedOut.map(describeTimedOut).join('; ')}.`;

  if (invalidReport !== undefined) {
    const parseError =
      invalidReport.error === null ? '' : ` Parse error: ${invalidReport.error}.`;
    return (
      `${head}.${timedOutList} The report of the last one, session ` +
      `${String(invalidReport.sessionId)}, was not valid JSON, so nothing was recorded.` +
      `${parseError} Running the node again is the remedy: unblock the job.`
    );
  }

  const evidence = timedOut.length === 0 ? ' and the last ones all ended the same way.' : `.${timedOutList}`;

  return `${head}${evidence} Read the transcripts of those sessions, fix what they point at, and unblock.`;
}
