/**
 * Everything the engine needs to open the session, read and assembled in one
 * place (t223).
 *
 * Two reads and one object. It came out of `dispatch.ts` because it is the last
 * stretch of that file that was not orchestration: the timeline and the answered
 * questions are fetched, `buildPrompt` turns them into text, and the result is
 * packed into the `SessionSpec` the adapter is handed. Nothing here decides
 * anything the sequence depends on — no write happens, and a failure is an
 * ordinary rejection the caller's `catch` already covers, on the path where the
 * worktree is retained and no session exists yet.
 *
 * It runs AFTER the worktree is acquired and the caller keeps it there, which is
 * why `workingDir` is a parameter and not something this module could find out:
 * the directory a session runs in is its entire write scope
 * (`docs/formats/engine-adapter.md`, invariant 7), and a module that could
 * choose one would be a second place able to choose one.
 *
 * **The conditional spreads are the content of this file.** `model`,
 * `modelTier`, `capability`, `envOverrides` and `permissions` are all "absent or a value",
 * never "present holding nothing": `buildCommand` reads absence, not falsiness,
 * so a `model: undefined` key that survived into the spec would reach the CLI as
 * an empty `--model` and kill the session on a flag nobody typed.
 *
 * English per D18.
 */

import type { SessionPermissions, SessionSpec } from '../engine/types.ts';
import { withProject, type ControlPlaneCall } from './control-plane-client.ts';
import type { Job } from './options.ts';
import { buildPrompt, type Event, type Question } from './prompt.ts';
import { resolveCapability, resolveModel } from './resolve-engine.ts';
import type { ResolvedNode } from './resolve-node.ts';

/** What the caller has already resolved by the time a spec can be built. */
export interface SessionSpecConfig {
  /** The worktree this session may write in, and nothing outside it. */
  workingDir: string;
  /** The node's rendered skill, or the dispatch's fallback text. */
  instructions: string;
  /** Wall-clock limit, already resolved against its default. */
  timeoutSeconds: number;
  /** Silence limit, already resolved against the server ceiling. */
  silenceSeconds: number;
  /** Opaque additions to the engine's environment, when the wiring passes any. */
  envOverrides?: Readonly<Record<string, string>>;
  /** The manifest's policy when there is one, the dispatch's otherwise. */
  permissions?: SessionPermissions;
  /**
   * The command this node RUNS, for a node whose skill declares one (t332).
   *
   * The only field here with no fallback of its own, and that is the point: a
   * command comes from the registered manifest or it does not exist. There is no
   * dispatch-level default to inherit — `DEFAULT_INSTRUCTIONS` can stand in for
   * a body nobody registered, and nothing can stand in for a program nobody
   * declared.
   */
  command?: { readonly argv: readonly string[]; readonly envAllowlist?: readonly string[] };
  /**
   * The project the work's timeline is read in (t410).
   *
   * `GET /v1/jobs/:id/events` reads one project since that ticket, and a
   * timeline read in the wrong one comes back `404`. Absent means the server's
   * default project, which is what every wiring written before the partition
   * meant.
   */
  projectId?: number;
}

/**
 * Reads what the prompt needs and packs the session's whole specification.
 *
 * The two reads are the work's own timeline and every question already asked AND
 * answered for it. That second block is what keeps a re-dispatch from asking the
 * same thing forever: engine-native resume is out of scope for the v0 adapter,
 * so "resuming" is always a fresh session that was told what happened
 * (`docs/formats/engine-adapter.md`, "Fora de escopo (v0)").
 *
 * The answered questions are asked for in the dispatch's project and for this
 * work alone (`status`, `job_id` and `project_id`, all three of them parameters
 * the route has), and filtered by `job_id` again here as a second line of
 * defence. The project is not optional: an absent one is the server's default,
 * so a session of project 2 to 5 was handed project 1's answers, filtered by
 * the id of another project's work, and the prompt never carried the block (t1961).
 *
 * @param call The dispatch's one control-plane client.
 * @param job The work being dispatched.
 * @param resolved The node it stands on, or `null` for a work with no graph.
 * @param config What the caller resolved before the session could be specified.
 * @returns The spec to hand `EngineAdapter.startSession`.
 */
export async function buildSessionSpec(
  call: ControlPlaneCall,
  job: Job,
  resolved: ResolvedNode | null,
  config: SessionSpecConfig,
): Promise<SessionSpec> {
  const { events } = await call<{ events: Event[] }>(
    withProject(`/v1/jobs/${job.id}/events`, config.projectId),
    'GET',
  );
  // `?status=` is a QUERY PARAMETER of the read side, which t226 translated: the
  // route maps `answered` back to the column's `respondida` at its own boundary.
  const { input_requests: questions } = await call<{ input_requests: Question[] }>(
    withProject(`/v1/input-requests?status=answered&job_id=${String(job.id)}`, config.projectId),
    'GET',
  );

  const prompt = buildPrompt(
    job,
    events,
    questions.filter((question) => question.job_id === job.id),
  );

  // Read from the SAME resolved node the engine came from.
  const model = resolveModel(resolved);

  // The neutral level the graph asked for (t1282), read from the same node. Like
  // `modelTier`, it is THIS layer's vocabulary: which model and effort it buys is
  // the adapter's answer, from its own environment, and an absent one stays an
  // absent key.
  const capability = resolveCapability(resolved);

  // The tier comes off the WORK, not off the node — it is a property of what is
  // being done, not of the step doing it, so it is set once and travels to
  // whichever engine this node resolved to. Which model that buys is the
  // adapter's answer, below boundary 1, where model names live. `null` is the
  // ordinary "nobody triaged this", and it reaches the adapters as an absent key
  // rather than a present one holding nothing.
  const modelTier = job.tier ?? undefined;

  return {
    workingDir: config.workingDir,
    instructions: config.instructions,
    prompt,
    timeoutSeconds: config.timeoutSeconds,
    silenceSeconds: config.silenceSeconds,
    ...(model === undefined ? {} : { model }),
    ...(modelTier === undefined ? {} : { modelTier }),
    ...(capability === undefined ? {} : { capability }),
    ...(config.envOverrides === undefined ? {} : { envOverrides: config.envOverrides }),
    ...(config.permissions === undefined ? {} : { permissions: config.permissions }),
    // Absent for every agent node, which is every node of every graph registered
    // before t332: the two agent adapters read absence, and the spec they get is
    // byte-identical to the one they got before this field existed.
    ...(config.command === undefined ? {} : { command: config.command }),
  };
}
