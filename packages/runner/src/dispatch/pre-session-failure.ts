/**
 * Which pre-session failures are worth blocking a work over, and with what
 * reason (t252, FR1/FR2; t272, FR1).
 *
 * A dispatch does six reads before it acquires a worktree — the work, the graph
 * version, the engine route, the executor environment, the node's declared
 * external inputs and the pinned skill — and seven of the failures they raise
 * reproduce IDENTICALLY on every retry: a placeholder the input does not carry,
 * a skill nobody registered, a pin that stopped matching, an engine with no
 * route, a `graph_version_id` the control plane no longer has, — since t270 — a
 * test bench `git` ran on and refused (a `git` that could not even start is
 * transient and retried — issue #4), and — since t370 — an external input no MCP
 * server would hand over. Until this ficha every one of them travelled up through `tick()` into
 * `cli/run.ts`, which logged one line and turned the loop again — and two
 * seconds later the same job was at the head of the same queue, being dispatched
 * into the same throw. Forever, with nothing a human could see, and with no
 * other job of the project ever tried, because the queue's head never moved.
 *
 * **The whole subject of this module is that boundary.** A reason means the work
 * gets blocked: it leaves the candidate list (`GET /v1/jobs` filters
 * `blocked === false`), somebody reads `block_reason` in the inbox, and the
 * existing `POST /v1/jobs/:id/unblocks` is how it comes back. `null` means the
 * failure is transient — a 5xx, a network timeout, a control plane restarting —
 * and for those the retry IS the right answer; blocking one would make a person
 * undo a hiccup by hand.
 *
 * So the nine are a CLOSED set, each matching a reproduction somebody actually
 * hit. Everything else classifies to `null`, including the two error families'
 * own siblings: a wider net here is a work blocked over something that would
 * have healed itself, which is the failure mode in the other direction. The
 * bench read sits exactly on that line: it blocks only when `git` ran and
 * refused, and a `git` that could not start (low memory, a signal kill, a
 * Windows 0xC0000142) classifies to `null` like the control plane's bad day. The
 * set grew twice, with t270 and t272, and both times it grew the way it is meant to
 * — a cause somebody reproduced arrived, its refusal reproduces on every retry,
 * and a cause nobody classifies is a loop nobody sees.
 *
 * **The ninth arrived with t689**, and it is the first one that measures rather
 * than reads: a shell skill's argv that the platform cannot spawn
 * (`command-line-limit.ts`). It is decided at render time, before the worktree,
 * from the final argv and the templates it was built from, so the reason can
 * name the placeholder to switch to `{{input_file.<path>}}`.
 * t1905 added a second measured cause beside it: an agent node whose rendered
 * input values are over the prompt cap, refused at the same render time so that
 * no session ever opens on a cut input (`input_values_too_large`).
 *
 * **The eighth arrived with t370**, and it is the one that reaches off this
 * machine: a node declares `external.inputs`, the runner calls the named MCP
 * server before the session exists, and the five ways that call can fail —
 * a server this machine's engine does not name, a connection nobody can read,
 * an argument the input does not carry, a tool that is not on the server, a
 * server that went quiet — each answer identically on the next tick. It is
 * classified for the reason the sixth was: a new pre-session read appeared, and
 * a cause nobody classifies is a loop nobody sees. The five reasons stay five
 * in the block text, because they are fixed in five different places.
 *
 * **The seventh arrived with t272, and it is the first one from AFTER the
 * worktree.** The t109 game run put a real job through `desenvolvimento-de-
 * software`: `testar-alpha` declares a domain-scoped `network`,
 * `resolvePermissions` cannot express that on this engine, and
 * `ClaudeCodeAdapter.startSession` refuses before the spawn and before
 * `POST /v1/sessions` — 38 leases in two minutes, not one session opened. The
 * refusal is deterministic in the same strong sense the six above are: the same
 * skill hash resolves to the same policy, and the same policy gets the same
 * refusal on every tick. What is NOT in the set is the rest of
 * {@link SessionStartError}, which is one class for four causes. Since t688 the
 * spawn shapes carry their cause's `code` (`error.cause.code`), and one code
 * joins the set — `ENAMETOOLONG`/`E2BIG`, a command line the platform refuses,
 * which fails identically on every retry. A binary that is genuinely missing, an
 * `EMFILE` or an `EACCES` still say nothing about whether a retry would behave
 * differently, so they keep classifying to `null` and get the weaker treatment
 * `pre-session-retry.ts` gives them: bounded, not blocked.
 *
 * The prefix is imported from the `claude-code` adapter and matches BOTH
 * adapters: `codex-permission-policy.ts` declares the identical literal
 * independently, and deduplicating the two is another ficha's (t272, Out of
 * Scope). If they ever drift, this classification silently stops recognizing
 * codex's half — which is the reason the duplication is written down here as
 * well as there.
 *
 * **Why an `ControlPlaneClientError` with `status === 404` can only be the graph
 * version.** The skill registry's 404 is translated into
 * {@link SkillNotRegisteredError} inside `renderSkillInstructions` before it can
 * reach this function, and the work's own read happens outside the window this
 * classifies. What is left in the window is `resolveNode`, which rethrows
 * whatever the read threw (`resolve-node.ts`) — so a raw 404 arriving here is a
 * dangling `graph_version_id` and nothing else.
 *
 * Pure by construction: no HTTP, no client, no state. Who posts the block is
 * `report.ts`, who decides to is `dispatch.ts`, and this module only answers what
 * happened — which is what makes the boundary testable without a server.
 *
 * English, the reasons included (D24, t309). They were Portuguese deliberately,
 * as "content a PERSON reads in the inbox" — which is the one argument in this
 * package that never rested on the prompt exemption, and it survives the
 * translation intact: they still speak in the voice `blockForUncommittedWork`
 * and `blockWithNobodyToAsk` write in, and they are still not the terse
 * `Error.message` these classes carry for a log. Only the language changed.
 */

import { ControlPlaneClientError } from '../controller/control-plane-client.ts';
import { PERMISSION_REFUSAL_PREFIX } from '../engine/claude-code-adapter.ts';
import { CAPABILITY_REFUSAL_PREFIX } from '../engine/capability.ts';
import { COMMAND_LINE_TOO_LONG_CODES } from '../engine/process-lifecycle.ts';
import { SessionStartError } from '../engine/types.ts';
import { ExternalInputResolutionError } from '../mcp/resolve-external-inputs.ts';
import type { RunnerBlock, RunnerBlockCode } from './block-codes.ts';
import { CommandLineTooLongError } from './command-line-limit.ts';
import { InputValuesTooLargeError } from './render-input-values.ts';
import {
  SkillNotRegisteredError,
  SkillPinMismatchError,
  UnresolvedPlaceholderError,
} from './render-skill-instructions.ts';
import { UnknownEngineError } from './resolve-engine.ts';
import {
  classifyGitFailure,
  describeGitFailure,
  ExecutorEnvironmentError,
} from './resolve-executor-environment.ts';

/**
 * The part of a work this classification names.
 *
 * Declared here rather than imported from `options.ts`, the same rule
 * `report.ts`'s {@link JobRef} follows: this module owes the orchestrator
 * nothing, and structural typing means the dispatch's own `Job` satisfies it
 * without either file naming the other.
 */
export interface PreSessionJob {
  /** The node the work is standing on. */
  current_node_id: string;
  /** The version it traverses, which is the one that may be dangling. */
  graph_version_id?: string | null;
}

/**
 * What the reason calls a graph version the work points at.
 *
 * The absent case cannot happen through `resolveNode` — a work with no version
 * resolves `null` without reading anything, so nothing 404s — and it is written
 * out anyway: a reason that renders `undefined` into the text a person reads is
 * worse than one that says out loud it has no id to show.
 */
function versionOf(job: PreSessionJob): string {
  const declared = job.graph_version_id;
  return declared === undefined || declared === null || declared === ''
    ? 'that the job does not declare'
    : '`' + declared + '`';
}

/** Whether a start error's cause carries one of the oversize-command-line codes. */
function hasTooLongCode(cause: unknown): boolean {
  if (typeof cause !== 'object' || cause === null) return false;
  const code = (cause as { code?: unknown }).code;
  return typeof code === 'string' && COMMAND_LINE_TOO_LONG_CODES.includes(code);
}

/**
 * The reason alone, of {@link classifyPreSessionBlock}.
 *
 * @param error Whatever the window threw, unopened.
 * @param job The work being dispatched.
 * @returns The block reason, or `null` when the dispatch should keep throwing.
 */
export function classifyPreSessionFailure(error: unknown, job: PreSessionJob): string | null {
  return classifyPreSessionBlock(error, job)?.reason ?? null;
}

/**
 * Classifies an error thrown anywhere before a session exists — the window
 * between the work being read and the worktree being acquired, and, since t272,
 * the refusal `startSession` raises before it spawns anything.
 *
 * @param error Whatever the window threw, unopened.
 * @param job The work being dispatched.
 * @returns The block — reason, code and data (t1716) — when the failure will
 *   reproduce on every retry; `null` when it will not, and the dispatch should
 *   keep throwing.
 */
export function classifyPreSessionBlock(error: unknown, job: PreSessionJob): RunnerBlock | null {
  const at = (code: RunnerBlockCode, data: Record<string, unknown>, reason: string): RunnerBlock => ({
    reason,
    code,
    data: { node_id: job.current_node_id, ...data },
  });

  if (error instanceof UnresolvedPlaceholderError) {
    return at(
      'skill_input_unresolved',
      { skill_id: error.skillId, paths: [...error.paths] },
      `Skill \`${error.skillId}\` of node \`${error.nodeId}\` names input this dispatch ` +
      `does not carry: ${error.paths.join(', ')}. No session was opened — a placeholder ` +
      'that does not resolve never reaches the model as text, and nothing about that ' +
      'changes between one tick and the next. Assemble the input of the node (or fix the ' +
      'manifest) and unblock.'
    );
  }

  if (error instanceof SkillNotRegisteredError) {
    return at(
      'skill_not_registered',
      { skill_id: error.skillId },
      `Node \`${error.nodeId}\` pins skill \`${error.skillId}\`, which is not in the ` +
      'registry. No session was opened: a skill nobody registered does not become ' +
      'generic instruction (D4). Register the manifest and unblock.'
    );
  }

  if (error instanceof SkillPinMismatchError) {
    return at(
      'skill_pin_mismatch',
      { skill_id: error.skillId, declared_hash: error.declared, registered_hash: error.registered },
      `Node \`${error.nodeId}\` pins skill \`${error.skillId}\` at hash ` +
      `\`${error.declared}\`, but the registry carries \`${error.registered}\`. No ` +
      'session was opened: a pin that stopped matching means the content moved ' +
      'underneath a graph somebody validated (D4). Check which of the two changed and ' +
      'unblock.'
    );
  }

  if (error instanceof UnknownEngineError) {
    const known = error.known.length === 0 ? 'none' : error.known.join(', ');
    return at(
      'engine_unknown',
      { engine: error.engine, known_engines: [...error.known] },
      `Node \`${error.nodeId}\` asks for engine \`${error.engine}\`, which has no route ` +
      `in this runner (registered: ${known}). No session was opened: dispatching on ` +
      'another engine would run the work on a motor nobody chose, and would record that ' +
      'motor as though the graph had asked for it. Configure the route (or fix the graph) ' +
      'and unblock.'
    );
  }

  // The PREFIX is what decides, and only it: the other three causes this one
  // class carries — a spawn that failed, a session that did not come up, a
  // codex resume nothing asks for yet — say nothing about whether a retry
  // would behave differently.
  if (error instanceof SessionStartError && error.message.startsWith(PERMISSION_REFUSAL_PREFIX)) {
    return at(
      'permission_policy_refused',
      {},
      `Node \`${job.current_node_id}\` pins a permission policy this engine does not ` +
      `know how to apply, and it refused before opening: ${error.message}. No session ` +
      'was opened: an engine that cannot express the policy either refuses or runs ' +
      'enforcing less than was declared, and the second is the one outcome a permission ' +
      'system may never have (D4). The same skill, at the same hash, is refused again on ' +
      'every retry — fix what the message points at in the manifest and unblock.'
    );
  }

  // The capability refusal (t1282), by the same road: the prefix decides. The
  // installation has not mapped the level this node asked for, which is a fact
  // about the runner's environment — the same on every retry until somebody
  // sets the variable — so spending the pre-session ceiling on it would be
  // spending attempts on a cause that cannot change on its own.
  if (error instanceof SessionStartError && error.message.startsWith(CAPABILITY_REFUSAL_PREFIX)) {
    const asked = /^capability unmapped: (\S+) (\S+)(?: \(set (\S+)\))?/.exec(error.message);
    const [, engine = 'unknown', level = 'unknown', variable] = asked ?? [];
    return at(
      'capability_unmapped',
      { engine: asked?.[1] ?? null, capability: asked?.[2] ?? null, variable: variable ?? null },
      `Node \`${job.current_node_id}\` asks for the \`${level}\` capability, and this ` +
      `runner has no model mapped for it on engine \`${engine}\`: ${error.message}. No ` +
      'session was opened: there is no default model, because a guessed identifier either ' +
      'kills the session or runs the work on a model nobody chose. Map the level in the ' +
      `runner's environment (${variable === undefined ? 'the model variable of that level' : `\`${variable}\``}), ` +
      'restart the runner and unblock.'
    );
  }

  // The ninth (t688). `spawn` throws a command line the platform refuses
  // synchronously, and the same argv is refused again on every retry. The CODE
  // on the cause is what decides, never the message text: it is the one field
  // that tells this from a missing binary or an `EMFILE`. It reads after the
  // prefix branch, which stays as it was.
  if (error instanceof SessionStartError && hasTooLongCode(error.cause)) {
    return at(
      'command_line_too_long',
      { platform_code: (error.cause as { code: string }).code, measured: null, limit: null },
      `Node \`${job.current_node_id}\` runs a command line that exceeds the limit of ` +
      `this platform (${(error.cause as { code: string }).code}). No session was opened: ` +
      'the process could not even be started, and the same argv fails on every retry. ' +
      'Pass large inputs by file rather than on the command line, change the input of ' +
      'the node and unblock.'
    );
  }

  // The status is what decides, and only this one: every other refusal is the
  // control plane having a bad day, and a bad day passes.
  if (error instanceof ControlPlaneClientError && error.status === 404) {
    return at(
      'graph_version_missing',
      { graph_version_id: job.graph_version_id || null },
      `The job points at graph version ${versionOf(job)}, and the control plane ` +
      'answered 404: the reference is dangling. No session was opened — without the ' +
      'snapshot there is no node, no contract and no outgoing edge, and the read answers ' +
      'the same 404 on every retry. Point the job at a registered version and unblock.'
    );
  }

  // The bench read, which t270 brought in with the read that produces it. A
  // `git` that RAN and refused is a configuration error of THIS runner — a path
  // that is not a repository, a main branch that does not resolve, a checkout
  // somebody moved — and it answers identically on every retry, so leaving it
  // unclassified would have reopened t252's loop for the one failure mode this
  // ficha invented. A `git` that could not START (issue #4: a spawn ENOMEM, a
  // signal kill, a Windows exit 0xC0000142 with no output) says nothing about
  // the configuration and heals itself, so it classifies to `null` and takes the
  // bounded retry. The code decides (`classifyGitFailure`), never the text.
  if (error instanceof ExecutorEnvironmentError) {
    if (classifyGitFailure(error) === 'transient') return null;
    const how = describeGitFailure(error);
    return at(
      'executor_environment_failed',
      { command: error.command },
      `The runner could not read the execution environment of this node: ` +
      `\`${error.command}\` failed (${error.stderr === '' ? 'no output' : error.stderr}` +
      `${how === '' ? '' : `; ${how}`}). ` +
      'No session was opened — the test bench path and the reference commit are ' +
      'configuration of THIS process, and a bench that does not answer answers the same ' +
      'way on every retry. Fix the bench configuration (`--test-bench-path`, ' +
      '`--reference-repo`, `--main-branch`) and unblock.'
    );
  }

  // The eighth (t370). An external input a node declared and the runner could
  // not fetch: five reasons, one class, and every one of them reproduces
  // identically until a person changes something on the machine, in the graph
  // or on the server. The reason names all four coordinates because they point
  // at four different places to go and fix it.
  if (error instanceof ExternalInputResolutionError) {
    return at(
      'external_input_failed',
      { input_name: error.inputName, server: error.server, tool: error.tool, failure: error.reason },
      `Node \`${error.nodeId}\` declares external input \`${error.inputName}\`, which the ` +
      `runner could not fetch from MCP server \`${error.server}\` (tool \`${error.tool}\`): ` +
      `${error.reason}${error.detail === '' ? '' : ` — ${error.detail}`}. No session was ` +
      'opened: an input the node declared and did not get would open a session with a gap ' +
      'in it, and the same declaration gets the same answer on every retry. Fix the server, ' +
      'the tool, or the network, and unblock.'
    );
  }

  // The ninth (t689). A shell skill's argv that the platform cannot spawn: the
  // same manifest and the same input measure the same on every retry, so it is
  // as permanent as an unresolved placeholder. The reason names the argv element
  // and the placeholder to switch, because that is the whole fix.
  if (error instanceof CommandLineTooLongError) {
    const where = `argv element ${String(error.position)}`;
    const fix =
      error.placeholders.length === 0
        ? `That element is a literal in the manifest: move its content into a file the ` +
          'command reads instead of passing it as an argument.'
        : `Switch ${error.placeholders.map((name) => `\`{{input.${name}}}\``).join(', ')} to ` +
          `${error.placeholders.map((name) => `\`{{input_file.${name}}}\``).join(', ')} in that ` +
          'element, and have the command read the file whose path it receives.';
    return at(
      'command_line_too_long',
      // Measured before any spawn, so there is no platform error code to give.
      { platform_code: null, measured: error.measured, limit: error.limit },
      `Node \`${error.nodeId}\` pins skill \`${error.skillId}\`, whose command line measures ` +
      `${String(error.measured)} ${error.unit} on ${error.platform}, over the limit of ` +
      `${String(error.limit)} (${where}, the longest). ${fix} No session was opened and nothing ` +
      'was spawned: the same manifest and the same input fail the same way on every retry. ' +
      'Fix the manifest and unblock.'
    );
  }

  // t1905. The input values of an agent node measured over the prompt cap at
  // render time. The same input measures the same on every retry, so it blocks
  // on the first failure; the reason names the heaviest keys because that is
  // where the fix starts.
  if (error instanceof InputValuesTooLargeError) {
    const heaviest = error.largestKeys
      .map((entry) => `\`${entry.key}\` (${String(entry.bytes)} bytes)`)
      .join(', ');
    return at(
      'input_values_too_large',
      {
        skill_id: error.skillId,
        measured_bytes: error.measuredBytes,
        cap_bytes: error.capBytes,
        largest_keys: error.largestKeys.map((entry) => ({ key: entry.key, bytes: entry.bytes })),
      },
      `Node \`${error.nodeId}\` pins skill \`${error.skillId}\`, whose input values measure ` +
      `${String(error.measuredBytes)} bytes, over the prompt cap of ${String(error.capBytes)}` +
      `${heaviest === '' ? '' : ` (largest: ${heaviest})`}. No session was opened: a session ` +
      'never starts on an input that was cut, and the same input measures the same on every ' +
      'retry. Shrink or split what the upstream node produces, or narrow the skill\'s declared ' +
      '`input` (its `properties`/`required` select what renders), and unblock.'
    );
  }

  return null;
}
