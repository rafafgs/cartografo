/**
 * Session repository — the run of an agent by an EngineAdapter.
 *
 * In flowpilot this was a mutable row born `pending` and updated until
 * `completed`. Here there are TWO facts (`session.opened`, `session.finished`)
 * and a projection derived from them — consequence 2 of the taxonomy's
 * append-only rule.
 *
 * The care that runs through the file: an absent `usage` is `null`, never zero.
 * Zero tokens is a measurement; absence is the engine not having reported
 * anything, and collapsing the two destroys the only cost metric the PoC will
 * have.
 *
 * The TABLE and its columns are English since D20's fourth child (t229) and the
 * event-type strings since its second (t227). {@link Session} is English too,
 * and is the object `/v1` publishes: t286 deleted the alias-and-translate layer
 * between the two, which renamed nothing a client could see.
 *
 * Two columns stayed behind, and had to: `transcricao_truncada` and
 * `transcricao_tamanho_original` have no row in `docs/spec/glossary-wire.md`
 * §4.2 — it registers `transcricao` and neither of its siblings — so moving them
 * is a migration, not a rename. They keep their spelling on {@link SessionRow},
 * and {@link toSession} builds `transcript_truncated` and
 * `transcript_original_size` off them by hand.
 */

import { text as readAsText } from 'node:stream/consumers';

import type { ArtifactStore } from '../artifacts/store.ts';
import type { Database } from '../db/connection.ts';
import { getEventsByEntity, recordEvent } from '../db/events.ts';
import { requireValidData, ValidationError, type Event } from '../db/event-validation.ts';
import { validateAgainstJsonSchema } from '../domain/manifest.ts';
import { decodeSessionText } from '../domain/session-log.ts';
import { isObject } from '../util/is-object.ts';
import { createArtifact, getArtifact, getArtifactContent } from './artifacts.ts';
import { getVersion } from './graphs.ts';
import { announceFinishedExecution, blockOnRepeatedFailure } from './job.ts';
import { getSkill } from './skill.ts';
import {
  RUNNER_ACTOR,
  DEFAULT_PROJECT,
  now,
  asBoolean,
  asInteger,
  integerOrNull,
  integerOrDefault,
  jsonOrNull,
  resolveActor,
} from './common.ts';

/** Token totals frozen at the end of the session's life. */
export interface SessionUsage {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens: number;
  cache_read_input_tokens: number;
}

/**
 * Ceiling of a stored transcript, in bytes (t159, FR2).
 *
 * A fixed constant, not a setting: v0 has one number to get roughly right, and
 * a knob nobody turns is a knob that rots. 1 MiB is generous for the sessions
 * this PoC runs and small enough that a runaway loop printing gigabytes cannot
 * take the database with it.
 */
export const TRANSCRIPT_CAP_BYTES = 1_048_576;

/** Session projection, as the API returns it. */
export interface Session {
  id: number;
  job_id: number | null;
  execution_id: number | null;
  node_id: string | null;
  engine: string;
  engine_session_ref: string | null;
  working_dir: string;
  prompt: string;
  timeout_seconds: number | null;
  /**
   * Inactivity budget the session was opened with (t163). `null` is "this
   * session declares no policy" — which is also what every row from before the
   * second watchdog existed reads as, and never a budget of zero seconds.
   */
  silence_seconds: number | null;
  /**
   * The capability the node asked for when this session opened (t1282).
   *
   * What was ASKED for, beside `models`, which is what RAN: the two may differ.
   * `null` means no capability was asked for, which is also what every row from
   * before the column existed reads as.
   */
  capability: 'general' | 'advanced' | null;
  /**
   * The column's value, which is also the wire's word since t227.
   *
   * There is no map either way, and for the OPPOSITE reason there used to be
   * one: the column takes whatever `session.finished`'s `data.status` carries,
   * and since D20's second child that is `completed`, `failed`, `timed_out`, …
   * — so `/finish` accepts the same word it answers, with nothing in between.
   * The column has no `CHECK` (migration `0003`), which is why the value could
   * simply change; the fourth child (t229) renamed identifiers only and moved no
   * stored value.
   */
  status: string;
  exit_code: number | null;
  /** Which watchdog stopped it, when one did (t163). `null` = not applicable. */
  timeout_reason: string | null;
  usage: SessionUsage | null;
  /**
   * Which models the engine reported having run this session (t172).
   *
   * A list because a session runs more than one — a real single-turn run
   * already reported two — and collapsing to "the" model would charge the whole
   * bill to the wrong one. `null` is "the engine named none", which is also
   * what every row from before this column existed reads as; `[]` is not a way
   * to say that and never gets stored.
   */
  models: string[] | null;
  transcript: string | null;
  /**
   * Whether the 1 MiB cap bit (t159, FR2).
   *
   * One of the two fields whose COLUMN is still Portuguese
   * (`transcricao_truncada`), so the name is built by {@link toSession} rather
   * than read straight off the row.
   */
  transcript_truncated: boolean;
  /** Size in bytes before the cap; the other Portuguese-column field. */
  transcript_original_size: number | null;
  /**
   * The artifact holding the WHOLE transcript, when the cap bit (t424, RF-40).
   *
   * `null` is "nothing overflowed" — which is also what every row written
   * before this column existed reads as, and there is no backfill that could
   * say otherwise: the head those sessions lost is gone. When it is set, the
   * three fields above still describe the ROW (the tail, the flag, the pre-cut
   * size) and this one says where the rest is. `GET /v1/sessions/:id/transcript`
   * is what puts the two back together — see {@link getSessionTranscript}.
   *
   * Born in English, unlike its two neighbours, so it is read straight off the
   * row by {@link toSession}'s spread with nothing built by hand.
   */
  transcript_artifact_id: number | null;
  /**
   * The node's structured result, as the session reported it at `/finish`
   * (t253).
   *
   * This is the half of the node input projection that WRITES: `domain/context.
   * ts` reads it back out of every completed session of a job and merges it into
   * the object the next node's `input` schema declares. `null` is "nothing
   * structured was reported" — the same reading `usage` and `models` have — and
   * it is ALSO what a report that did not match the skill's `output` schema
   * leaves behind, with the reason recorded in the event instead of here.
   *
   * Published, unlike `output_schema_error`: this is the value the projection is
   * built out of, and a client that wants to know what a node produced has one
   * place to read it. WHY a report was refused is telemetry of the log, not part
   * of the session — see {@link finishSession}.
   */
  output: Record<string, unknown> | null;
  /**
   * What the session is writing right now, decoded (t465, FR4).
   *
   * The freshest value and never a history of them: the runner resends the
   * whole decoded buffer every few seconds, each tick overwriting the last, and
   * {@link finishSession} clears it on every close. So a `null` here means one
   * of exactly two things — the session is open and has not written a tick's
   * worth yet, or it is over — and neither of them is a value anybody replays.
   *
   * It is decoded PROSE, held against no schema, which is why it does not live
   * beside {@link Session.output}'s structured report: the two are the same
   * session seen from opposite ends, one still being written and one checked at
   * the finish.
   *
   * Born in English, like `transcript_artifact_id`, so `toSession` spreads it
   * and builds nothing.
   */
  partial_text: string | null;
  opened_at: string;
  finished_at: string | null;
}

interface SessionRow
  extends Omit<
    Session,
    'usage' | 'models' | 'output' | 'transcript_truncated' | 'transcript_original_size'
  > {
  usage: string | null;
  models: string | null;
  output: string | null;
  /** The column `Session.transcript_truncated` is built from; see {@link COLUMNS}. */
  transcricao_truncada: number;
  /** The column `Session.transcript_original_size` is built from. */
  transcricao_tamanho_original: number | null;
}

/**
 * The columns {@link SessionRow} is made of — every one under its own name (t286).
 *
 * Nothing is aliased any more, the two residual names least of all: an alias
 * over `transcricao_truncada` would invent a schema spelling
 * `glossary-wire.md` §4.2 does not carry, which is what the glossary exists to
 * prevent. {@link toSession} builds the two English names instead.
 */
const COLUMNS = `
  id, job_id, execution_id, node_id,
  engine, engine_session_ref, working_dir,
  prompt, timeout_seconds, silence_seconds, capability, status, exit_code, timeout_reason,
  usage, models, transcript,
  transcricao_truncada, transcricao_tamanho_original, transcript_artifact_id, output,
  partial_text, opened_at, finished_at
`;

/**
 * The row as {@link Session} publishes it.
 *
 * The two residual columns are destructured OUT before the spread, and that is
 * the care this function exists for: a bare `{...row}` would carry
 * `transcricao_truncada` and `transcricao_tamanho_original` out beside the
 * English names built from them, and an extra key on a projection fails nothing
 * — it just reaches `/v1` under a name no client was ever told about.
 * `test/no-leaked-row-keys.test.ts` is the gate that says so.
 *
 * @param row The session's row, as it is in the table.
 * @returns The projection.
 */
function toSession(row: SessionRow): Session {
  const {
    transcricao_truncada: truncated,
    transcricao_tamanho_original: originalSize,
    ...rest
  } = row;
  return {
    ...rest,
    usage: jsonOrNull<SessionUsage>(row.usage),
    // Same JSON-in-a-column convention `usage` above already uses, and the same
    // reading of a NULL: nothing was reported. A row written before t172 lands
    // here as `null` with no backfill and no special case.
    models: jsonOrNull<string[]>(row.models),
    // ...and the third one, for the same two reasons (t253).
    output: jsonOrNull<Record<string, unknown>>(row.output),
    transcript_truncated: asBoolean(truncated),
    transcript_original_size: originalSize,
  };
}

/** What the cap left of an incoming transcript, and what it cost. */
interface CappedTranscript {
  /** The text to store; `null` when nothing was reported. */
  text: string | null;
  /** Whether the cap bit. Reported whether it did or not — silence is the bug. */
  truncated: boolean;
  /** Size in BYTES before the cap, or `null` when nothing was reported. */
  originalBytes: number | null;
}

/**
 * Applies {@link TRANSCRIPT_CAP_BYTES} to what the runner reported (FR1, FR2).
 *
 * Three states, and they are three different facts:
 *
 * - **absent/null** — nobody reported anything. Stores a real NULL, never an
 *   empty string, the same discipline `usage` has had in this file since t102;
 * - **`''`** — the session ran and printed nothing. That is a measurement, and
 *   it is stored as given;
 * - **over the cap** — the TAIL survives, because the end of a stream is where
 *   a crash's evidence lives, and the row says so out loud: the flag plus the
 *   size the transcript had BEFORE the cut. Reporting the capped size instead
 *   would erase how much was lost.
 *
 * The cut lands on a character boundary, never inside a rune: slicing UTF-8 at
 * an arbitrary byte and decoding anyway prints a `U+FFFD` no engine ever
 * emitted, and re-encoding it can push the result back over the cap. Dropping
 * the broken head costs at most three bytes.
 *
 * Deliberately outside `requireValidData`: the transcript is not part of the
 * `session.finished` contract and never enters the event log, so its own type
 * check lives here — and still raises the `ValidationError` the route already
 * turns into a 400.
 *
 * @param value What came in the body, if it came.
 * @returns The text to store, the flag and the original size.
 * @throws {ValidationError} When it is present and is not a string.
 */
function capTranscript(value: unknown): CappedTranscript {
  if (value === undefined || value === null) {
    return { text: null, truncated: false, originalBytes: null };
  }
  if (typeof value !== 'string') {
    throw new ValidationError(['transcript has to be a string, or absent']);
  }

  const bytes = Buffer.from(value, 'utf8');
  if (bytes.byteLength <= TRANSCRIPT_CAP_BYTES) {
    return { text: value, truncated: false, originalBytes: bytes.byteLength };
  }

  // `0b10xxxxxx` is a UTF-8 continuation byte: walking forward off them lands
  // on the first byte of a whole character.
  let start = bytes.byteLength - TRANSCRIPT_CAP_BYTES;
  while (start < bytes.byteLength && (bytes[start] & 0b1100_0000) === 0b1000_0000) start += 1;

  return {
    text: bytes.subarray(start).toString('utf8'),
    truncated: true,
    originalBytes: bytes.byteLength,
  };
}

function readRow(db: Database, id: number): SessionRow | undefined {
  return db.prepare(`SELECT ${COLUMNS} FROM session WHERE id = ?`).get(id) as
    | SessionRow
    | undefined;
}

/**
 * The project this session was opened under (t157, FR3/FR4).
 *
 * Exported since t422, and by one word: `repositories/artifacts.ts` scopes an
 * artifact through the session that owns it, and re-deriving the same answer
 * there would be the second implementation of one rule — the kind that agrees
 * with the first until the day it does not.
 *
 * The `session` table has no `project_id` column: `openSession` resolves the
 * project — the served job's, or the one declared in the body — and records it
 * in the envelope of `session.opened`, and that event is where it lives. Every
 * later event of the session reads it from there.
 *
 * Deriving it again from `job` (which is what this file did until t157)
 * quietly loses the answer for a session with no job — a discovery session, a
 * conversation turn, the very case `session.opened`'s contract calls out: the
 * join finds nothing and the end of the session gets filed under
 * `DEFAULT_PROJECT`, whatever project it actually opened under. The log already
 * knew; nobody was asking it.
 *
 * Read-only, over the `event` table: the append-only rule is untouched.
 *
 * @param db Open handle.
 * @param id Session id.
 * @returns The project of the opening event; `DEFAULT_PROJECT` only for a
 *   session with no opening event, which `openSession`'s transaction makes
 *   unreachable in practice.
 */
export function sessionProject(db: Database, id: number): number {
  const opening = getEventsByEntity(db, 'session', id).find(
    (event) => event.type === 'session.opened',
  );
  return opening?.project_id ?? DEFAULT_PROJECT;
}

/**
 * Gets a session by its projection.
 *
 * @param db Open handle.
 * @param id Session id.
 * @returns The session, or `null` if it does not exist.
 */
export function getSession(db: Database, id: number): Session | null {
  const row = readRow(db, id);
  return row === undefined ? null : toSession(row);
}

/** Body of `POST /v1/sessions`. */
export interface OpenSessionInput {
  job_id?: unknown;
  node_id?: unknown;
  engine?: unknown;
  engine_session_ref?: unknown;
  working_dir?: unknown;
  prompt?: unknown;
  timeout_seconds?: unknown;
  silence_seconds?: unknown;
  capability?: unknown;
  execution_id?: unknown;
  project_id?: unknown;
  actor?: unknown;
}

/**
 * Opens the session and records `session.opened` (FR10).
 *
 * `execution_id` and `project_id` are inherited from the job served when there is
 * one — the session belongs to the job's round, and asking the caller to repeat
 * that would invite divergence. Without a job (a discovery session, a
 * conversation turn), what came in the body holds.
 *
 * @param db Open handle.
 * @param input Request body.
 * @returns The open session, or `null` if the given `job_id` does not exist.
 * @throws {ValidationError} When a required field is missing.
 */
export function openSession(db: Database, input: OpenSessionInput): Session | null {
  const data = requireValidData('session.opened', {
    job_id: input.job_id,
    node_id: input.node_id,
    engine: input.engine,
    engine_session_ref: input.engine_session_ref,
    working_dir: input.working_dir,
    prompt: input.prompt,
    timeout_seconds: input.timeout_seconds,
    silence_seconds: input.silence_seconds,
    capability: input.capability,
  });

  const jobId = data.job_id as number | null;
  const owner =
    jobId === null
      ? undefined
      : (db
          .prepare(
            'SELECT project_id, execution_id FROM job WHERE id = ?',
          )
          .get(jobId) as
          | { project_id: number; execution_id: number | null }
          | undefined);
  if (jobId !== null && owner === undefined) return null;

  const projectId =
    owner?.project_id ?? integerOrDefault('project_id', input.project_id, DEFAULT_PROJECT);
  const executionId = owner?.execution_id ?? integerOrNull('execution_id', input.execution_id);
  const actor = resolveActor(input.actor, RUNNER_ACTOR);

  const open = db.transaction((): Session => {
    const timestamp = now();
    const result = db
      .prepare(
        `INSERT INTO session (
           job_id, execution_id, node_id, engine, engine_session_ref, working_dir,
           prompt, timeout_seconds, silence_seconds, capability, status, exit_code, usage,
           opened_at, finished_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', NULL, NULL, ?, NULL)`,
      )
      .run(
        jobId,
        executionId,
        data.node_id as string | null,
        data.engine as string,
        data.engine_session_ref as string | null,
        data.working_dir as string,
        data.prompt as string,
        data.timeout_seconds as number | null,
        data.silence_seconds as number | null,
        data.capability as string | null,
        timestamp,
      );

    const id = Number(result.lastInsertRowid);
    recordEvent(db, {
      type: 'session.opened',
      project_id: projectId,
      execution_id: executionId,
      entity: { type: 'session', id },
      actor,
      occurred_at: timestamp,
      data,
    });

    return toSession(readRow(db, id) as SessionRow);
  });

  return open();
}

/** Body of `PATCH /v1/sessions/:id/finish`. */
export interface FinishSessionInput {
  status?: unknown;
  exit_code?: unknown;
  timeout_reason?: unknown;
  /**
   * What KIND of failure this was, when `failed` alone does not say (t265,
   * t296).
   *
   * Three values. `engine_refusal`: the engine refused the request before
   * working. `quota`: the ACCOUNT answered `429`, which is not the work's fault
   * and stops being true by itself. `invalid_report` (t1580): the session
   * completed, but the report it printed is not valid JSON — the runner closes
   * it `failed`, with the parse failure in `error`, so the node runs again.
   * Each rides in the event and in nothing else — no column, no field on
   * `GET /v1/sessions` — because the
   * consumers it has are the log, the block reason and the guard below, and
   * promoting it to the projection before a reader exists is how a schema grows
   * fields nobody reads.
   */
  failure_kind?: unknown;
  /** How the engine classified its own refusal, when it did (t265). */
  refusal_category?: unknown;
  usage?: unknown;
  models?: unknown;
  transcript?: unknown;
  /**
   * The node's structured result (t253, FR1).
   *
   * Absent and `null` are the same fact — "nothing structured was reported" —
   * the posture `usage` and `models` above already have. What the object has to
   * look like is not this envelope's business: it is checked against the
   * `output` schema of the skill the node pins, by {@link resolveOutputSchema}
   * below.
   */
  output?: unknown;
  /**
   * Why the runner closed this session on its own account (t1313): a failure
   * after the engine ended, before the ordinary closure could run. Lands in
   * `session.finished`'s `data.error` and nowhere else — no column, no field on
   * the projection — so it needs no migration. Absent normalizes to `null`.
   */
  error?: unknown;
  /**
   * Top-level properties of `output` whose file is not uploaded yet (t1339).
   * Absent, `null` and `[]` are the same fact: nothing is pending. The list
   * rides in its own `session.artifacts_pending` event, never in
   * `session.finished`, and the stored report stays exactly as reported.
   */
  pending_artifacts?: unknown;
  actor?: unknown;
}

/**
 * Reads and checks the `pending_artifacts` of a closure (t1339, FR1–FR2).
 *
 * Everything here runs BEFORE the session closes, so a refusal leaves it open
 * and appends nothing. Four rules, each a {@link ValidationError}: a list of
 * distinct non-empty strings; only on a `completed` closure; every name a
 * top-level string property of the reported `output`; and, when the node pins an
 * `output` schema, every name declared `x-artifact: true` there. With no schema
 * pinned the last rule has nothing to hold the name against.
 *
 * @param pending What the body carried.
 * @param status The closure's status, already validated.
 * @param output The reported object, as reported.
 * @param schema The pinned `output` schema, or `null`.
 * @returns The names, in declaration order; `[]` when nothing is pending.
 * @throws {ValidationError} When any rule above fails.
 */
function checkPendingArtifacts(
  pending: unknown,
  status: unknown,
  output: Record<string, unknown> | null,
  schema: unknown,
): string[] {
  if (pending === undefined || pending === null) return [];
  if (
    !Array.isArray(pending) ||
    pending.some((name) => typeof name !== 'string' || name.length === 0) ||
    new Set(pending).size !== pending.length
  ) {
    throw new ValidationError([
      'pending_artifacts has to be a list of distinct non-empty strings',
    ]);
  }
  if (pending.length === 0) return [];

  const names = pending as string[];
  if (status !== 'completed') {
    throw new ValidationError(['pending_artifacts is only valid on a "completed" closure']);
  }

  const properties =
    isObject(schema) && isObject(schema.properties) ? schema.properties : null;
  const problems: string[] = [];
  for (const name of names) {
    if (output === null || typeof output[name] !== 'string') {
      problems.push(`pending_artifacts "${name}" is not a string property of the reported output`);
    } else if (
      isObject(schema) &&
      !(properties !== null && isObject(properties[name]) && properties[name]['x-artifact'] === true)
    ) {
      problems.push(`pending_artifacts "${name}" is not declared "x-artifact": true by the node's output`);
    }
  }
  if (problems.length > 0) throw new ValidationError(problems);
  return names;
}

/**
 * The `output` JSON Schema this session's node declares, when it declares one.
 *
 * The whole resolution path, and every step of it may honestly end in `null`:
 * session → its node id → its job → the job's `graph_version_id` → that
 * version's snapshot → the node inside it → the node's `skill_ref` → the
 * registry row at that exact `(id, version)` → its `output`.
 *
 * One branch since t638: a `subgraph` node pins nothing, and its report is
 * judged against the node's own `contract.output_schema` instead — the same
 * frozen snapshot, so still nothing resolved forward.
 *
 * **`null` is not a defect and is never reported as one.** A session with no
 * job (a discovery session, a conversation turn), a job created by hand with no
 * graph, a version the snapshot no longer carries the node of, a node with no
 * pin — all four are ordinary, and all four are what every dispatch looked like
 * before graphs existed. It is the same posture `resolveNode` writes on the
 * runner's side of the same read: the answer is "there is nothing to check this
 * against", never "this is wrong".
 *
 * Reads only, and only tables this package owns. `(id, version)` and never
 * "the latest": the graph is frozen during execution, and resolving forward
 * would judge a report against a schema nobody pinned (D4, D22).
 *
 * Versions and skills are stored per project (D25), so both are read in the
 * job's own project. A version or a pin that project does not hold is one more
 * chain that ends in `null`: there is no fallback to the default project.
 *
 * @param db Open handle.
 * @param row The session being closed, as it is in the table.
 * @returns The registered skill's `output` schema, or `null` when the chain
 *   does not reach one.
 */
function resolveOutputSchema(db: Database, row: SessionRow): unknown {
  if (row.node_id === null || row.job_id === null) return null;

  const owner = db
    .prepare('SELECT project_id, graph_version_id FROM job WHERE id = ?')
    .get(row.job_id) as { project_id: number; graph_version_id: string | null } | undefined;
  if (owner === undefined || owner.graph_version_id === null) return null;

  const version = getVersion(db, owner.graph_version_id, owner.project_id);
  if (version === undefined) return null;

  const node = version.snapshot.nodes?.find((candidate) => candidate.id === row.node_id);
  const pin = node === undefined ? undefined : node.skill_ref;
  if (!isObject(pin) || typeof pin.id !== 'string' || typeof pin.version !== 'string') {
    // The one node with no pin that still has an `output` contract to answer
    // to (t638): a subgraph node, whose report the runner assembles from its
    // children's work "through its own output contract". Every other pinless
    // node keeps resolving nothing.
    if (node?.node_type === 'subgraph' && isObject(node.contract)) {
      return node.contract.output_schema ?? null;
    }
    return null;
  }

  const skill = getSkill(db, pin.id, { version: pin.version }, owner.project_id);
  return skill === null ? null : skill.output;
}

/**
 * The reported object without the routing label, when it carries a usable one
 * (t269, FR1/FR3).
 *
 * `resultado` is the GRAPH's vocabulary, not the skill's: it names the
 * `condition` of the edge the session says its node took
 * (`docs/spec/graph.md`), and it rides inside the report only because the
 * fenced-block protocol has exactly one block (t161, t259,
 * `packages/runner/src/dispatch/parse-node-result.ts`). Holding it against the
 * pinned skill's `output` confused two schemas: a skill that closes its own —
 * `additionalProperties: false`, which `derrubar-tese@1.0.0` declares — refused
 * every conforming report of a routing node, and since t268 a refusal blocks the
 * node instead of passing silently. So the key never reaches the check, and
 * never reaches the row or the log either.
 *
 * The reading of "usable" is `build()`'s in that same parser, verbatim: present,
 * a string, non-empty after `.trim()`. Anything else is a session that did not
 * understand the protocol, and it comes back untouched — a strict schema refuses
 * it exactly as it did before this ficha, because laundering a key nobody can
 * route on would store an object beside a decision no edge can carry.
 *
 * The label itself is read and dropped: the runner decided the route from its
 * OWN parse of the block before `/finish` was called, the edge actually taken is
 * already telemetered by `job.transitioned`, and one that matched no edge rides
 * in the escalation's own question. A column for it would be the premature
 * projection the rule of two consumers exists to refuse.
 *
 * @param reported The object the session reported, as it reported it.
 * @returns The same object without `resultado`, or the object itself when there
 *   is no usable label to take out.
 */
function stripRouteLabel(reported: Record<string, unknown>): Record<string, unknown> {
  const label = reported.resultado;
  if (typeof label !== 'string' || label.trim() === '') return reported;

  const kept = { ...reported };
  delete kept.resultado;
  return kept;
}

/**
 * What a session that reported nothing is judged as (t333).
 *
 * An `output` schema describes the OBJECT a node produces, so the honest
 * stand-in for "it ran and delivered no field" is the object with no fields —
 * not `null`, which every such schema refuses on its type, including the ones
 * that ask for nothing and have to keep accepting this close.
 *
 * Frozen and shared: it is only ever read, by ajv, and no validator in this
 * package is configured to write defaults into what it checks
 * (`domain/manifest.ts`).
 */
const EMPTY_REPORT: Readonly<Record<string, unknown>> = Object.freeze({});

/**
 * What closing a session answers: the session, plus the verdict on the report
 * it carried (t268).
 *
 * The verdict exists because the runner asks a question this repository has
 * been able to answer since t253 and never did: it validates a reported
 * `output` against the pinned skill's schema, writes `null` and the reasons
 * when it refuses — and then handed back a session that cannot say any of it,
 * by design ({@link Session.output}'s own comment: WHY a report was refused is
 * telemetry of the log, not part of the session). The runner, with no answer,
 * routed the job from its OWN parse of the same block. So a report this file
 * rejected still moved the work along an edge.
 *
 * A return value and not a column: what the caller needs is synchronous, at the
 * one call that produced it. Nothing durable changes — the doctrine above holds
 * for every OTHER route, and a session still cannot answer "was my report
 * refused" after the fact.
 */
export interface FinishSessionResult {
  /** The closed session, exactly as it always came back. */
  session: Session;
  /**
   * Whether what the session reported — including reporting nothing — satisfies
   * the schema its node pins.
   *
   * Set on EVERY close, and `true` in two situations that are the same one for
   * the caller: there was no schema to hold anything against, and the report
   * satisfied the schema there was. An absent report is one of the things a
   * schema can be asked about, and since t333 it IS asked: a skill that
   * requires an output is not satisfied by a session that produced none, and
   * this comes back `false` for it exactly as it does for a report that was
   * present and wrong.
   */
  output_accepted: boolean;
  /** Why it was refused, when it was — the same list the event carries. */
  output_schema_error?: string[];
}

/**
 * Closes the session and records `session.finished` (FR11).
 *
 * Closing is exactly-once: the `UPDATE` is guarded by `status = 'open'` and a
 * lost claim throws before anything is appended, the same shape the sibling
 * repositories already use (t149). A second finish would rewrite the terminal
 * status and NULL the `usage` this whole file exists to protect — so it is refused
 * with a 409 by the route, and never silently applied.
 *
 * The transcript (t159) rides in the SAME transaction, and there is still no
 * second ENDPOINT for it: one write, one caller. It is the raw stream the engine
 * printed, capped by {@link capTranscript} — and it goes to the row only, never
 * into `data`, because the event schema does not know it exists.
 *
 * ## What overflows the cap, and where it goes now (t424, RF-40)
 *
 * There is a second WRITE, though, and it is not to the row. When
 * {@link capTranscript} reports that the cap bit, the whole reported string —
 * not the tail the column keeps — is handed to the {@link ArtifactStore} and
 * recorded as an `artifact` of this session, whose id lands in
 * `transcript_artifact_id`. The row is unchanged by any of it: the tail, the
 * flag and the pre-cut size are written exactly as they were before this ticket,
 * and {@link getSessionTranscript} is what puts the two halves back together for
 * a reader.
 *
 * That write happens BEFORE the transaction opens, and both halves of that are
 * deliberate. `better-sqlite3` transactions are synchronous, so an `await` could
 * not go inside one even if it wanted to; and a filesystem write of up to
 * `FINISH_BODY_LIMIT_BYTES` has no business holding a database lock open while
 * it lands. The cost is the failure mode on the far side: if the `UPDATE` below
 * then loses its `status = 'open'` claim, the artifact row survives with nothing
 * pointing at it. That is the same trade `createArtifact` already documents on
 * its own store-then-row ordering, and it falls the same way — an unreferenced
 * artifact is a row nobody reads, while a reference to content that was never
 * written is a route that fails forever.
 *
 * ## The draft is cleared here, and only here (t465, FR3)
 *
 * `partial_text = NULL` is a literal in the `UPDATE` below, with no parameter
 * and no condition: whoever SETTLES a session is who clears what it was
 * writing. That is what makes "a draft exists only while the session is open"
 * true by construction, instead of by a filter every read would have to
 * remember — and it is the reason {@link writePartialText} can be a plain
 * unguarded write with nothing to reconcile afterwards.
 *
 * ## The node's structured result, and why a bad one does not refuse (t253, FR4)
 *
 * `output` is what the next node's `input` projection is built out of, and it is
 * held against the `output` schema of the skill THIS node pins (D9) —
 * {@link resolveOutputSchema}. The check lives here and not in the runner
 * because core is the sole writer (D1): it is the one place that can look up the
 * registered skill without a second round trip, and the one place that must
 * never accept an event it cannot itself justify.
 *
 * A session that reported NOTHING is one of the reports that check reads, and
 * not a case that skips it (t333). The skip is what let a node whose skill
 * requires an output close accepted on a session that produced none: the work
 * then advanced, and the failure came back three ticks later as an `input` the
 * next dispatch could not assemble, naming a manifest that was in order. So
 * absence is held against the same schema, standing `{}` in for it — a skill
 * that asks for nothing still accepts it, and a skill that names a required
 * field refuses it and says which. What "nothing reported" never becomes is a
 * stored value: `output` is `null` on both sides of that verdict.
 *
 * A mismatch never blocks the close. `status`, `exit_code`, `usage`, `models`
 * and `transcript` are written exactly as they always were; the row's `output`
 * gets `null` and the event carries `output_schema_error` in place of the
 * reported value. The reasoning is the one the manifest format already states —
 * a work node's self-report is never evidence, a gate verifies with its own —
 * so losing the SESSION over a malformed self-report would be strictly worse
 * than losing the self-report: it would leave the session `open` forever, with
 * `/finish` answering 409 from then on and no route left to close it.
 *
 * @param db Open handle.
 * @param id Session id.
 * @param input Request body.
 * @param store Where a transcript over the cap is kept whole (t424).
 * @returns The closed session and the verdict on its report, or `null` if the
 *   session does not exist.
 * @throws {ValidationError} When the status is outside the enum, `usage`,
 *   `models` or `output` does not match the envelope's own contract, or
 *   `transcript` is present and is not a string.
 * @throws {Error} When the session stopped being open mid-flight.
 */
export async function finishSession(
  db: Database,
  id: number,
  input: FinishSessionInput,
  store: ArtifactStore,
): Promise<FinishSessionResult | null> {
  const row = readRow(db, id);
  if (row === undefined) return null;

  const data = requireValidData('session.finished', {
    status: input.status,
    exit_code: input.exit_code,
    timeout_reason: input.timeout_reason,
    failure_kind: input.failure_kind,
    refusal_category: input.refusal_category,
    usage: input.usage,
    models: input.models,
    output: input.output,
    error: input.error,
  });
  const usage = data.usage as SessionUsage | null;
  const models = data.models as string[] | null;
  const transcript = capTranscript(input.transcript);
  const actor = resolveActor(input.actor, RUNNER_ACTOR);
  const projectId = sessionProject(db, id);

  // Resolved before anything is written, because a bad `pending_artifacts` has
  // to refuse the closure whole (t1339): the session stays open and the
  // transcript below is never stored for a call that is about to be a 400. The
  // same schema then judges the report further down, so it is read once.
  const schema = resolveOutputSchema(db, row);
  const pendingNames = checkPendingArtifacts(
    input.pending_artifacts,
    data.status,
    data.output as Record<string, unknown> | null,
    schema,
  );

  // Only the overage travels (t424, FR2), and only what was ACTUALLY reported:
  // `truncated` is true exactly when `capTranscript` was handed a string too
  // long for the column, so the cast below is the flag's own guarantee, not an
  // assumption about the body.
  //
  // Through `createArtifact` and never through an `INSERT INTO artifact` of its
  // own: that table's shape belongs to `repositories/artifacts.ts`, and a second
  // writer here would be the copy that agrees with the first until the day the
  // columns move. It is also what puts the bytes in the store, which is why this
  // is awaited out here rather than folded into the transaction below — see this
  // function's own header for the ordering and what it costs.
  const stored = transcript.truncated
    ? await createArtifact(
        db,
        id,
        {
          name: 'transcript',
          mediaType: 'text/plain; charset=utf-8',
          buffer: Buffer.from(input.transcript as string, 'utf8'),
        },
        store,
      )
    : null;

  // The schema is resolved on every close, whether or not anything was reported
  // (t333). Until this ticket an absent `output` skipped the lookup to save the
  // read, and that saving decided the verdict by accident: `problems` was hard
  // `[]`, so a node whose pinned skill REQUIRES an output accepted a session
  // that produced none, and the work moved on to a node that then had nothing
  // to read.
  const reported = data.output as Record<string, unknown> | null;
  // The routing key comes out only when there IS a schema to hold the rest
  // against (t269, FR2): with nothing to check the report against, there is also
  // nothing to reserve a key from, and t253 AT3's doctrine stands — what was
  // reported is stored exactly as it was reported, `resultado` included.
  const judged = reported === null || schema === null ? reported : stripRouteLabel(reported);
  // `{}` and not `null` is what "reported nothing" is held against: the schemas
  // in question describe the OBJECT a node produces, and a `null` would be
  // refused by every one of them for its type — including the ones that ask for
  // nothing and must keep accepting this close. An empty object is the honest
  // reading of a node that ran and delivered no field: a schema with no
  // `required` takes it, and one that names a field says which.
  const problems =
    schema === null ? [] : validateAgainstJsonSchema(schema, judged ?? EMPTY_REPORT);
  // Never the stand-in: what is stored is what was reported, and nothing was.
  const output = problems.length === 0 ? judged : null;
  const accepted = problems.length === 0;
  // Written on every close, including the one where nothing was reported: the
  // event is where a reader reconstructs what happened, and an `output_accepted`
  // that appeared only on the refusal would make "was not checked" and "was not
  // refused" the same silence (t268).
  data.output_accepted = accepted;
  // The log carries what was KEPT, and it is the same object the row keeps:
  // `null` for a refused report, and — since t269 — the accepted one without the
  // routing key, so nobody reading the event later finds in it a field the
  // projection does not have.
  data.output = output;
  if (!accepted) {
    data.output_schema_error = problems;
  }

  const close = db.transaction((): Session => {
    const timestamp = now();
    const effect = db
      .prepare(
        `UPDATE session SET status = ?, exit_code = ?, timeout_reason = ?, usage = ?,
                models = ?, transcript = ?, transcricao_truncada = ?,
                transcricao_tamanho_original = ?, transcript_artifact_id = ?,
                output = ?, partial_text = NULL, finished_at = ?
          WHERE id = ? AND status = 'open'`,
      )
      .run(
        data.status as string,
        data.exit_code as number | null,
        // NULL is "no watchdog stopped this session" — for a natural end, for a
        // cancel somebody drove, and for an adapter that reported no cause.
        data.timeout_reason as string | null,
        // An absent `usage` writes a real NULL, never an object of zeros.
        usage === null ? null : JSON.stringify(usage),
        // ...and an absent `models` writes a real NULL, never an empty list:
        // "the engine named no model" and "it ran under zero models" are not
        // the same claim, and only the first one has ever been measured (t172).
        models === null ? null : JSON.stringify(models),
        // ...and the same reading for the transcript: NULL is "nothing was
        // reported", `''` is "the session printed nothing".
        transcript.text,
        asInteger(transcript.truncated),
        transcript.originalBytes,
        // NULL is "nothing overflowed", which is every session whose transcript
        // fit — and the row and this reference commit together, so a `true` flag
        // never points at an id that is not there yet (t424).
        stored === null ? null : stored.id,
        // ...and the same reading a third time (t253): NULL is "nothing
        // structured was reported", and it is also what a report the skill's
        // schema refused leaves behind — the reason travels in the event, so
        // nobody has to guess which of the two a NULL means.
        output === null ? null : JSON.stringify(output),
        timestamp,
        id,
      );

    // The whole transaction falls if the session stopped being open between the
    // route's check and this UPDATE: finishing twice is a 409, never a second
    // ending over the first (t149). Throwing HERE is what keeps the second
    // `session.finished` out of the log.
    if (effect.changes !== 1) {
      throw new Error(`session ${id} stopped being open during the finish`);
    }

    recordEvent(db, {
      type: 'session.finished',
      project_id: projectId,
      execution_id: row.execution_id,
      entity: { type: 'session', id },
      actor,
      occurred_at: timestamp,
      data,
    });

    // The declaration of files still to come (t1339, FR3), in the same
    // transaction as the closure so it never exists without it. Only for a
    // report the schema ACCEPTED: a refused one is stored as `null`, and a name
    // has nothing to refer to.
    if (accepted && pendingNames.length > 0) {
      recordEvent(db, {
        type: 'session.artifacts_pending',
        project_id: projectId,
        execution_id: row.execution_id,
        entity: { type: 'session', id },
        actor,
        occurred_at: timestamp,
        data: requireValidData('session.artifacts_pending', {
          names: pendingNames,
          job_id: row.job_id,
        }),
      });
    }

    // The third moment a round can end (t262, FR4). Since a final node that
    // pins a skill stops being `concluido` on arrival, the LAST thing that
    // happens in an ordinary traversal is this very closure — a final node has
    // no outgoing edge, so no transition follows it and `transitionJob`'s own
    // announcement can never fire. Without this call `GET /v1/executions`
    // would report `finished_at: null` forever for every real run of both
    // factory bundles.
    //
    // Unconditional, exactly like the two callers in `job.ts`: what decides is
    // `announceFinishedExecution`'s own three guards — no round, no jobs, not
    // every job arrived, or a lease still held — so an ordinary session closing
    // on an intermediate node costs one no-op. What it still cannot see is the
    // lease-release ordering the function's own header documents (t264): the
    // runner releases AFTER reporting, so a round finished by a dispatched
    // session is typically announced only when something else moves. That gap
    // is inherited here as-is (FR7), not closed and not worked around.
    announceFinishedExecution(db, row.execution_id, projectId, timestamp);

    // ...and the other thing a closure can trigger (t265, FR10): a job whose
    // sessions keep failing or timing out on the same node stops being
    // re-leased. Here and not in the runner because the streak spans leases and
    // runner processes, and only this side can see it (D1) — inside the same
    // transaction, so a flag never exists without the closure that raised it.
    //
    // Three closures ask (t1541, t1580). A `failed` one with no `failure_kind`:
    // a kind present there means the runner is already handling it on its own
    // account — blocking a refusal (t265) or waiting out a quota (t296) — and a
    // second owner is how a job ends up blocked with nothing pending, or blocked
    // for an account that will answer again in an hour. A `failed` one with
    // `invalid_report`, which the runner does NOT handle: it only retries the
    // node, so this cap is the one limit on it, counted exactly like a kind-less
    // failure. And a `timed_out` one unless it is an engine refusal, which the
    // runner blocks whatever the status: its quota cooldown handles only
    // `failed`, so nothing else would limit a timed-out session flagged `quota`.
    // A session with no job belongs to no streak at all.
    const invalidReport = data.status === 'failed' && data.failure_kind === 'invalid_report';
    const counts =
      (data.status === 'failed' && data.failure_kind === null) ||
      invalidReport ||
      (data.status === 'timed_out' && data.failure_kind !== 'engine_refusal');
    if (counts && row.job_id !== null) {
      // The closing session picks the words of the block (t1580): only when IT
      // is the unparseable report does the reason say so.
      const closing = invalidReport
        ? { sessionId: id, error: typeof data.error === 'string' ? data.error : null }
        : undefined;
      blockOnRepeatedFailure(db, row.job_id, row.node_id, timestamp, closing, {
        sessionId: id,
        status: data.status as string,
        failureKind: data.failure_kind as string | null,
      });
    }

    return toSession(readRow(db, id) as SessionRow);
  });

  return {
    session: close(),
    output_accepted: accepted,
    // Only on the refusal, exactly like the event's own field: the caller that
    // has to quote the reasons is the one being told there are some.
    ...(accepted ? {} : { output_schema_error: problems }),
  };
}

/**
 * Stores what the session is writing right now (t465, FR2).
 *
 * The runner sends the whole decoded buffer every few seconds while a session
 * runs, and every one of those writes is a full snapshot: no sequence number,
 * no delta, nothing to order. A tick that never lands costs one interval of
 * staleness and the next one carries the same text plus what arrived since —
 * which is why there is no retry anywhere on this path, on either side.
 *
 * Three refusals and one silence, and the silence is the interesting one:
 *
 * - a `text` that is absent or is not a string is a {@link ValidationError},
 *   which the route answers as a 400. Unlike the transcript's own reading,
 *   absence is not "nothing was reported" here — a tick with no text is a
 *   caller with nothing to say, and it should not have called;
 * - a session id that names no row answers `null`, which the route answers as
 *   a 404;
 * - a session that is no longer open changes NOTHING and still answers
 *   normally. `finishSession` throws on a lost `status = 'open'` claim because
 *   a second ending over the first is a real conflict; a draft landing just
 *   after the closure is the ordinary shape of a fire-and-forget write crossing
 *   a network, and answering 409 to it would be inventing an incident out of
 *   the expected case. What the row holds is already right: the closure NULLed
 *   it (FR3).
 *
 * No event is recorded, deliberately. `renewLease` writes `heartbeat_at` dozens
 * of times a minute with no append-only counterpart, on the reasoning that a
 * log built to answer "what happened" has no room for a value that is only ever
 * the freshest one. A draft is that, only more so — it is cleared wholesale at
 * the close, so there would be nothing for a replay to arrive at.
 *
 * The cap is the transcript's, reused rather than restated: {@link capTranscript}
 * cuts on a character boundary and keeps the TAIL, which is what a reader
 * watching a session write wants anyway. Only its `text` is kept — the flag and
 * the pre-cut size belong to the transcript's own contract, and there is no
 * column and no reader for them here.
 *
 * @param db Open handle.
 * @param id Session id.
 * @param input Request body.
 * @returns `true` once the session exists, whatever its status; `null` when the
 *   id names no session at all.
 * @throws {ValidationError} When `text` is absent or is not a string.
 */
export function writePartialText(
  db: Database,
  id: number,
  input: { text?: unknown },
): true | null {
  if (readRow(db, id) === undefined) return null;

  if (typeof input.text !== 'string') {
    throw new ValidationError(['text has to be a string']);
  }

  // Unguarded except for the status: zero rows affected is a session that
  // finished between the runner's tick and this write landing, and that is an
  // ordinary Tuesday, not a conflict to raise.
  db.prepare(`UPDATE session SET partial_text = ? WHERE id = ? AND status = 'open'`).run(
    capTranscript(input.text).text,
    id,
  );

  return true;
}

/**
 * What `GET /v1/sessions/:id/transcript` answers with (t232).
 *
 * The same three names {@link Session} publishes for the same three facts, and
 * deliberately not a shorter second spelling: `truncated` next to `/finish`'s
 * `transcript_truncated` would be one concept with two names, and a client that
 * reads the end of a session and then its transcript would parse both. Since
 * t286 it is also the object that LEAVES the process — there is no translation
 * step behind it any more.
 */
export interface SessionTranscript {
  transcript: string | null;
  transcript_truncated: boolean;
  transcript_original_size: number | null;
}

/**
 * The raw output of a session, as it was stored (t159, FR4).
 *
 * A route of its own — and not one more field a reader has to fish out of the
 * projection — because this is the one payload of the session that is measured
 * in megabytes: whoever is diagnosing a failure asks for it explicitly.
 *
 * `null`/`false`/`null` is a legitimate answer, not a 404: a session still
 * running has not reported anything yet, and one that finished before this
 * ticket existed never will. Both read back as "no transcript recorded", which
 * is the honest answer. Only a session id that names nothing is a 404.
 *
 * A session of ANOTHER project is one more such id (t411). The refusal is the
 * one a missing session already gets, and deliberately not a second one:
 * a reference may not cross a project boundary, so from outside there is no
 * session here — and a distinct code would leak which ids are taken elsewhere.
 * Which project the session belongs to is {@link sessionProject}'s answer, read
 * off its own `session.opened`, never derived from a job the session may not
 * have (t157). That check runs FIRST, before the artifact below is looked up
 * let alone opened: a boundary that answered 404 only after reading somebody
 * else's file would have read it anyway.
 *
 * ## What it answers when the cap bit (t424, RF-40)
 *
 * The row holds the tail. When `transcript_artifact_id` is set, the whole
 * transcript was stored through the {@link ArtifactStore} as the session closed
 * ({@link finishSession}), and THAT is what comes back — never the tail the
 * column happens to keep, which is the entire point of RF-40. The reference is
 * resolved through `repositories/artifacts.ts` and not by a `SELECT` of its own:
 * `storage_ref` is that module's business, and it is the one column deliberately
 * kept off every projection.
 *
 * And the payload then reports `transcript_truncated: false` with
 * `transcript_original_size: null`, rather than repeating the row's own `true`
 * and pre-cut size. What is being handed over is COMPLETE, and a caller of this
 * route never sees the row: "here is the whole thing, and by the way it is
 * truncated" is a contradiction, and the size that was lost is zero. The two
 * row-level facts are still published, unchanged, on the session projection —
 * which is where a reader asking about the column should be looking.
 *
 * @param db Open handle.
 * @param id Session id.
 * @param store Where a transcript over the cap was kept whole (t424).
 * @param projectId Scope of the caller; omitted, any project answers.
 * @returns The transcript payload, or `null` if the session does not exist in
 *   the scope asked for.
 */
export async function getSessionTranscript(
  db: Database,
  id: number,
  store: ArtifactStore,
  projectId?: number,
): Promise<SessionTranscript | null> {
  const row = readRow(db, id);
  if (row === undefined) return null;
  if (projectId !== undefined && sessionProject(db, id) !== projectId) return null;

  if (row.transcript_artifact_id !== null) {
    // No `projectId` on this read: the scope was already settled above, against
    // the session that owns both the row and the artifact. Asking the same
    // question twice would answer `null` for nobody's benefit.
    const content = getArtifactContent(db, row.transcript_artifact_id, store);
    // `null` here means the referenced row is not in the table, which
    // append-only makes unreachable — nothing updates a reference and nothing
    // deletes an artifact (RF-42). Falling through to the column rather than
    // throwing is the honest answer if it ever happens anyway: the tail, said
    // out loud to be a tail, beats a 500 on the one route somebody is using to
    // find out why a session died.
    if (content !== null) {
      return {
        transcript: await readAsText(content.stream),
        transcript_truncated: false,
        transcript_original_size: null,
      };
    }
  }

  return {
    transcript: row.transcript,
    transcript_truncated: asBoolean(row.transcricao_truncada),
    transcript_original_size: row.transcricao_tamanho_original,
  };
}

/** What `GET /v1/sessions/:id/log` answers with (t368, RF-39/RF-40). */
export interface SessionLog {
  session_id: number;
  node_id: string | null;
  engine: string;
  exit_code: number | null;
  /** The decoded text, or `null` when the session recorded no transcript. */
  text: string | null;
  transcript_truncated: boolean;
  transcript_original_size: number | null;
  /** The artifact holding the WHOLE transcript, when the cap bit; see {@link Session.transcript_artifact_id}. */
  transcript_artifact_id: number | null;
}

/**
 * The session's own transcript, decoded back into what the engine SAID
 * (t368, RF-39/RF-40).
 *
 * Reads the ROW's transcript — the tail `finishSession` kept, capped at
 * {@link TRANSCRIPT_CAP_BYTES} — and decodes THAT, never the whole artifact
 * `transcript_artifact_id` may point to. This is a view for a person reading
 * what already sits on the row; the complete original is reachable on its own
 * terms, through `GET /v1/artifacts/:id/content`, which is why the cut and the
 * size still ride along unchanged rather than being resolved away the way
 * {@link getSessionTranscript} resolves them. That route answers "give me the
 * whole thing"; this one answers "show me what happened, and tell me if I am
 * looking at all of it".
 *
 * Scoped exactly like {@link getSessionTranscript}: a session of another
 * project answers the same `404` an unknown id gets, and the check runs before
 * anything about the row is read.
 *
 * @param db Open handle.
 * @param id Session id.
 * @param projectId Scope of the caller; omitted, any project answers.
 * @returns The decoded log, or `null` if the session does not exist in the
 *   scope asked for.
 */
export function getSessionLog(db: Database, id: number, projectId?: number): SessionLog | null {
  const row = readRow(db, id);
  if (row === undefined) return null;
  if (projectId !== undefined && sessionProject(db, id) !== projectId) return null;

  return {
    session_id: row.id,
    node_id: row.node_id,
    engine: row.engine,
    exit_code: row.exit_code,
    text: row.transcript === null ? null : decodeSessionText(row.engine, row.transcript),
    transcript_truncated: asBoolean(row.transcricao_truncada),
    transcript_original_size: row.transcricao_tamanho_original,
    transcript_artifact_id: row.transcript_artifact_id,
  };
}

/**
 * Every event whose entity is this session, in log order (t1313).
 *
 * The read `GET /v1/sessions/:id/events` answers. It exists because the job's
 * timeline (`GET /v1/jobs/:id/events`) carries `session.finished` by design
 * never (`db/events.ts`, `EventFilter.job_id`), and widening that shared read
 * would change what its other consumers receive. So whoever wants the end of a
 * session — `cartografo job`, for the error a runner closure carries — asks the
 * session, which is what that comment always said to do.
 *
 * Scoped like {@link getSessionLog}: an unknown id and a session of another
 * project are the same `null`.
 *
 * @param db Open handle.
 * @param id Session id.
 * @param projectId The project the caller resolved; omitted, no scope check.
 * @returns The events, oldest first, or `null` when the session is not there.
 */
export function listSessionEvents(db: Database, id: number, projectId?: number): Event[] | null {
  if (readRow(db, id) === undefined) return null;
  if (projectId !== undefined && sessionProject(db, id) !== projectId) return null;
  return getEventsByEntity(db, 'session', id);
}

/* -------------------------------------------------------------------------- */
/* t1339 — a completed session whose declared files are not uploaded yet.      */
/* -------------------------------------------------------------------------- */

/** What `GET /v1/sessions/:id/artifact-settlements` answers with (t1339, FR6). */
export interface ArtifactSettlements {
  session_id: number;
  /** Declared names with no settlement yet, in declaration order. */
  pending: string[];
  /** One entry per settlement, in the order they were recorded. */
  settled: Array<{ name: string; artifact_id: number; settled_at: string }>;
}

/** The settlement refused because of the state of the session (a `409`). */
export class SettlementConflictError extends Error {}

/**
 * Derives the pending/settled state from the session's own events.
 *
 * Nothing is stored for it: the state IS the two event types, which is what
 * keeps the repository append-only — a mutable column would have to overwrite
 * the report or a flag, and events cannot.
 *
 * @param events The session's events, in log order.
 * @param sessionId Session id.
 * @returns The declared names still pending and the settlements so far.
 */
function settlementsOf(events: Event[], sessionId: number): ArtifactSettlements {
  const declared: string[] = [];
  const settled: ArtifactSettlements['settled'] = [];
  for (const event of events) {
    if (event.type === 'session.artifacts_pending') {
      declared.push(...(event.data.names as string[]));
    } else if (event.type === 'session.artifact_settled') {
      settled.push({
        name: event.data.name as string,
        artifact_id: event.data.artifact_id as number,
        settled_at: event.occurred_at,
      });
    }
  }
  const done = new Set(settled.map((entry) => entry.name));
  return {
    session_id: sessionId,
    pending: declared.filter((name) => !done.has(name)),
    settled,
  };
}

/**
 * Which files a completed session declared pending, and which are settled
 * (t1339, FR6).
 *
 * Scoped like {@link getSessionLog}: a session of another project answers the
 * `null` an unknown id answers.
 *
 * @param db Open handle.
 * @param id Session id.
 * @param projectId The project the caller resolved; omitted, no scope check.
 * @returns The state, or `null` when the session is not there.
 */
export function getArtifactSettlements(
  db: Database,
  id: number,
  projectId?: number,
): ArtifactSettlements | null {
  if (readRow(db, id) === undefined) return null;
  if (projectId !== undefined && sessionProject(db, id) !== projectId) return null;
  return settlementsOf(getEventsByEntity(db, 'session', id), id);
}

/** Body of `POST /v1/sessions/:id/artifact-settlements`. */
export interface SettleArtifactInput {
  name?: unknown;
  artifact_id?: unknown;
  actor?: unknown;
}

/**
 * Records the artifact that settles one pending property (t1339, FR4–FR5).
 *
 * Append-only, like everything else: one `session.artifact_settled` event, and
 * the report the session closed with is never touched. The whole check-then-
 * append runs in one transaction, so two racing settlements cannot both pass
 * the "not settled yet" test.
 *
 * Order of the refusals: the body's shape (400), the session's state (409),
 * whether the name was ever declared (409), then the artifact itself (400: it
 * has to exist, belong to THIS session and carry the property's name — the
 * runner uploads with `x-artifact-name` equal to the key, so a mismatch is a
 * mis-bound id), and last a conflicting earlier settlement (409). The exact
 * repeat of a settlement is answered before the artifact is looked at again,
 * and appends nothing.
 *
 * @param db Open handle.
 * @param id Session id.
 * @param input Request body.
 * @returns The new state with whether an event was appended, or `null` for an
 *   unknown session.
 * @throws {ValidationError} For a malformed body or an artifact that cannot
 *   settle this name.
 * @throws {SettlementConflictError} For a session that is not `completed`, a
 *   name never declared, or a name settled by a different artifact.
 */
export function settleArtifact(
  db: Database,
  id: number,
  input: SettleArtifactInput,
): { state: ArtifactSettlements; created: boolean } | null {
  const row = readRow(db, id);
  if (row === undefined) return null;

  const { name, artifact_id: artifactId } = input;
  if (typeof name !== 'string' || name.length === 0) {
    throw new ValidationError(['name has to be a non-empty string']);
  }
  if (typeof artifactId !== 'number' || !Number.isInteger(artifactId) || artifactId < 1) {
    throw new ValidationError(['artifact_id has to be an integer >= 1']);
  }
  const actor = resolveActor(input.actor, RUNNER_ACTOR);
  const projectId = sessionProject(db, id);

  const settle = db.transaction((): { state: ArtifactSettlements; created: boolean } => {
    if (row.status !== 'completed') {
      throw new SettlementConflictError(`session ${id} is "${row.status}", not "completed"`);
    }
    const before = settlementsOf(getEventsByEntity(db, 'session', id), id);
    const earlier = before.settled.find((entry) => entry.name === name);
    if (earlier === undefined && !before.pending.includes(name)) {
      throw new SettlementConflictError(`"${name}" was never declared pending on session ${id}`);
    }
    if (earlier?.artifact_id === artifactId) return { state: before, created: false };

    const artifact = getArtifact(db, artifactId);
    if (artifact === null) {
      throw new ValidationError([`artifact ${artifactId} does not exist`]);
    }
    if (artifact.session_id !== id) {
      throw new ValidationError([`artifact ${artifactId} belongs to another session`]);
    }
    if (artifact.name !== name) {
      throw new ValidationError([
        `artifact ${artifactId} is named "${artifact.name}", not "${name}"`,
      ]);
    }
    if (earlier !== undefined) {
      throw new SettlementConflictError(
        `"${name}" is already settled by artifact ${earlier.artifact_id}`,
      );
    }

    recordEvent(db, {
      type: 'session.artifact_settled',
      project_id: projectId,
      execution_id: row.execution_id,
      entity: { type: 'session', id },
      actor,
      occurred_at: now(),
      data: requireValidData('session.artifact_settled', {
        name,
        artifact_id: artifactId,
        job_id: row.job_id,
      }),
    });
    return { state: settlementsOf(getEventsByEntity(db, 'session', id), id), created: true };
  });

  return settle();
}

/**
 * The report of a completed session as a NEXT node may read it (t1339, FR7).
 *
 * A name declared pending still carries the worktree path the session wrote, and
 * a downstream node expects an artifact id there. So the path never leaves: a
 * pending name is omitted, and a settled one reads as the artifact id in the
 * decimal-string form the runner's upload writes. The session's own `output` is
 * not touched — this is a view for the job's input, not a rewrite of the report.
 *
 * @param db Open handle.
 * @param session A session projection.
 * @returns `session.output`, unchanged when nothing was declared pending.
 */
export function effectiveOutput(db: Database, session: Session): Record<string, unknown> | null {
  const output = session.output;
  if (output === null || session.status !== 'completed') return output;

  const events = getEventsByEntity(db, 'session', session.id);
  if (!events.some((event) => event.type === 'session.artifacts_pending')) return output;

  const state = settlementsOf(events, session.id);
  const effective = { ...output };
  for (const name of state.pending) delete effective[name];
  for (const entry of state.settled) {
    if (output[entry.name] !== undefined) {
      effective[entry.name] = String(entry.artifact_id);
    }
  }
  return effective;
}

/** Body of `POST /v1/sessions/:id/permission-denials`. */
export interface PermissionDenialInput {
  resource?: unknown;
  tool?: unknown;
  reason?: unknown;
  actor?: unknown;
}

/**
 * Records an attempt at a tool the session's permission policy denied
 * (t125, FR9).
 *
 * **Event only: the `session` row does not move.** A denial is an incident, not
 * an outcome — the session goes on, and may be denied again. Writing a status
 * here would turn "it tried a closed door" into "it ended", which is a
 * different fact about a session that is still running.
 *
 * @param db Open handle.
 * @param id Session id.
 * @param input Request body.
 * @returns The session, unchanged, or `null` if it does not exist.
 * @throws {ValidationError} When the resource is outside the enum or a field is missing.
 */
export function recordPermissionDenial(
  db: Database,
  id: number,
  input: PermissionDenialInput,
): Session | null {
  const row = readRow(db, id);
  if (row === undefined) return null;

  const data = requireValidData('session.permission_denied', {
    resource: input.resource,
    tool: input.tool,
    reason: input.reason,
  });
  const actor = resolveActor(input.actor, RUNNER_ACTOR);

  // No transaction: there is a single append and nothing to keep atomic with
  // it. `finishSession` needs one because it also moves the projection row.
  recordEvent(db, {
    type: 'session.permission_denied',
    project_id: sessionProject(db, id),
    execution_id: row.execution_id,
    entity: { type: 'session', id },
    actor,
    occurred_at: now(),
    data,
  });

  return toSession(row);
}

/**
 * The sessions of one execution, or of one job (FR12; t107 FR2).
 *
 * The slice by job exists because the screen's timeline needs the END of the
 * sessions, and `GET /v1/jobs/:id/events` does not deliver it: the payload of
 * `session.finished` does not carry `job_id`, and the comment in
 * `src/db/events.ts` already said where to send whoever wants that fact —
 * "whoever wants the end of the session asks the session". Only the way to ask
 * was missing.
 *
 * The three filters add up as AND: they are slices, not modes.
 *
 * The slice by project is the one that is NOT a column (t411, D25): `session`
 * carries no `project_id` on purpose, and the scope is read off the session's
 * own `session.opened` — the same place {@link sessionProject} reads it.
 *
 * A join to `job` would be shorter and would be wrong. `session.job_id` is
 * nullable, so an inner join silently drops every job-less session — the
 * discovery session, the conversation turn — from the listing of the project
 * that owns it, trading a cross-project leak for a same-project data loss on
 * exactly the case t157 exists to protect.
 *
 * @param db Open handle.
 * @param filter Optional slices by execution, by job and by project.
 * @returns Sessions in id order.
 */
export function listSessions(
  db: Database,
  filter: { execution_id?: number; job_id?: number; project_id?: number } = {},
): Session[] {
  const conditions: string[] = [];
  const values: unknown[] = [];

  if (filter.execution_id !== undefined) {
    conditions.push('execution_id = ?');
    values.push(filter.execution_id);
  }
  if (filter.job_id !== undefined) {
    conditions.push('job_id = ?');
    values.push(filter.job_id);
  }
  if (filter.project_id !== undefined) {
    // `event.entity_id` is TEXT for every entity of the log, so the id is
    // compared as text — the same way `getEventsByEntity` binds it.
    conditions.push(
      `EXISTS (SELECT 1 FROM event
                WHERE event.entity_type = 'session'
                  AND event.entity_id = CAST(session.id AS TEXT)
                  AND event.type = 'session.opened'
                  AND event.project_id = ?)`,
    );
    values.push(filter.project_id);
  }

  const where = conditions.length === 0 ? '' : `WHERE ${conditions.join(' AND ')}`;
  const rows = db
    .prepare(`SELECT ${COLUMNS} FROM session ${where} ORDER BY id`)
    .all(...values) as SessionRow[];
  return rows.map(toSession);
}
