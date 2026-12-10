/**
 * The VALUES a session's input carries, rendered into its prompt (t267).
 *
 * Until this ficha, the only way a value reached a session was through a
 * `{{input.<caminho>}}` token the manifest author had remembered to write. That
 * makes the prompt's data surface a function of somebody's memory: the projection
 * can be carrying `entrada.fundamentos` in full and the session still opens
 * without it, because the body never named it. The second real crossing of the
 * bets graph is where that stopped being theoretical — `analise-assimetria`
 * escalated asking for two fields the control plane had already assembled
 * (`notes/2026-08-17-second-bets-run.md`).
 *
 * So the block below is not a convenience: it is the difference between a
 * session that can act on what it has and one that can only act on what a
 * template quoted. It renders the values the SKILL's `input` schema names —
 * which is the declaration of what this node is supposed to receive — and it
 * renders them whole, not summarized.
 *
 * ## Why it is a sibling module and not ten more lines next door
 *
 * `src/dispatch/` has a 600-line-per-module budget with a test behind it
 * (`test/dispatch/file-size-budget.test.ts`, t223), and
 * `render-skill-instructions.ts` is the module that keeps growing because it is
 * the one that composes. `escalation-protocol.ts` and `result-protocol.ts` are
 * the precedent: the piece that can be named separately moves out, carrying the
 * part of the argument that belongs to it. The composition stays over there.
 *
 * ## What this module refuses, and what it does not
 *
 * It never refuses over MISSING data. A key the schema declares and the resolved
 * input does not carry is left out of the block, silently, because the one
 * refusal over missing data is `UnresolvedPlaceholderError` — over a BODY that
 * names it — and a second gate here would block dispatches whose manifest asked
 * for nothing of the sort. The block reports what there is; it does not judge
 * whether it is enough.
 *
 * It does refuse over TOO MUCH data, since t1905, and only for agent sessions.
 * {@link assertInputValuesFit} measures the selection before anything is
 * composed, and `renderSkillInstructions` calls it for every node that is not on
 * the `shell` engine: a session must never start on an input that was cut, and
 * a cut recorded only inside the prompt text was invisible to every client of
 * the engine. The refusal becomes the `input_values_too_large` block
 * (`pre-session-failure.ts`). The cut-and-mark path in
 * {@link renderInputValues} stays, and only shell nodes reach it: their
 * instructions are documentation no process reads.
 *
 * English, the rendered content included (D24, t309). The block this composes
 * is spread straight into `render-skill-instructions.ts`'s text, so an
 * untranslated heading here would have left that prompt bilingual on its own —
 * which is why t309 took this file too, though its Code Changes table never
 * named it: it carries no diacritic, so neither sweep could point at it.
 */

/**
 * The ceiling, in bytes, of the JSON this block fences.
 *
 * 64 KB, and unlike the 16 KB it replaces the number is measured (t298). What
 * the old comment promised — "the number that survives is the one a real
 * traversal argues for" — is what happened: the third real bets run argued, and
 * this is what it said.
 *
 * ## What was measured
 *
 * - **`asymmetric-bets`, in production.** The largest input-values blocks a
 *   real traversal has ever carried: `analise-assimetria` at 34.209 bytes and
 *   `red-team` at 39.092 (`notes/2026-08-18-third-bets-run.md`, hole 1). Both
 *   were cut inside `fundamentos.numeros` at 16 KB, so `premissas` and
 *   `assimetria` — `required` by the very skills reading them — never rendered
 *   at all. The analysis node noticed and asked a question, which cost a
 *   redispatch and opened a human gate for an environment limit rather than a
 *   judgement. `notes/2026-08-18-n3-round.md` (hole 4) confirms every run of the
 *   following round would have hit the same wall.
 * - **`software-development`, by design shape only.** That bundle has
 *   never carried a real ticket end to end; its single crossing runs a fake
 *   engine against scripted fixtures
 *   (`test/controller/factory-graph-software.e2e.test.ts`). Measured against
 *   those fixtures its five nodes render 1.378 / 1.708 / 1.576 / 2.070 / 1.790
 *   bytes — `test` the largest at 2.070. That is a statement about the SHAPE of
 *   the bundle's inputs, not about their production size, and it is two orders
 *   of magnitude under the bets figures because the fixtures are one-line
 *   reports rather than a research node's collected premises.
 *
 * ## Why 65.536 and not something else
 *
 * The bets maximum drove it: 65.536 / 39.092 ≈ 1,68× headroom over the largest
 * block production has actually produced, and the round-3 note proposed this
 * very number as its fix candidate. The software bundle's shape measurement
 * changed nothing — it clears the cap by 30×.
 *
 * The original argument for staying far under `TRANSCRIPT_CAP_BYTES`
 * (`packages/core/src/repositories/session.ts`, 1 MB) still holds and is why the
 * cap did not simply go away: a transcript is written once to a row nobody
 * re-reads, while this block is prepended to every turn of every session on the
 * node. At 64 KB it is still sixteen times under the transcript cap.
 *
 * ## What would make it wrong
 *
 * A node whose collected input outgrows 64 KB — a research class reading more
 * documents than bets does, or a bundle that hands a node a whole corpus rather
 * than a summary of one. The symptom is the one this ticket fixed: a session
 * escalating over its own truncated `required` keys. Measure that traversal's
 * real block and raise the number again; do NOT lower it, which is what
 * t298's regression guard in `test/dispatch/render-input-values.test.ts` is for.
 */
export const INPUT_VALUES_CAP_BYTES = 65_536;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The keys the skill's `input` declares, in the order of precedence D9 implies.
 *
 * `properties` first, because it is the wider of the two declarations: a schema
 * that lists five properties of which two are `required` is describing an input
 * of five fields, and showing only the two would hide the optional half of the
 * contract from the one party that has to work with it.
 *
 * `required` second, for the schema that declares nothing else — which is how
 * several manifests in this repository are written.
 *
 * Neither, and the answer is EVERYTHING. A skill that declares no shape has
 * given nothing to filter by, and an empty block would be strictly worse than
 * the whole object: the session would read "here is your input" over `{}` while
 * the projection was carrying six fields.
 *
 * @param declared The skill's `input`, as the registry projects it.
 * @param input The already-resolved input object of this node.
 * @returns The subset to render, in the order the key set gives.
 */
export function selectInputValues(
  declared: unknown,
  input: Record<string, unknown>,
): Record<string, unknown> {
  const schema = isObject(declared) ? declared : {};

  let keys: string[] | null = null;
  if (isObject(schema.properties)) {
    keys = Object.keys(schema.properties);
  } else if (Array.isArray(schema.required)) {
    keys = schema.required.filter((key): key is string => typeof key === 'string');
  }

  if (keys === null) return { ...input };

  const selection: Record<string, unknown> = {};
  for (const key of keys) {
    // Own keys only, and the same reading the placeholder walk uses: what a
    // manifest may name is data somebody put in the input, never the prototype
    // chain of the object holding it.
    if (Object.hasOwn(input, key)) selection[key] = input[key];
  }
  return selection;
}

/** A byte count, grouped the way the rendered text is written (`65.536`). */
function grouped(value: number): string {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
}

/** What the cap left of the serialized input, and what it cost. */
interface CappedValues {
  /** The JSON text to fence. */
  text: string;
  /** Size in BYTES before the cap; equal to the text's own when it did not bite. */
  originalBytes: number;
  /** Whether the cap bit. Reported whether it did or not — silence is the bug. */
  truncated: boolean;
}

/**
 * Applies {@link INPUT_VALUES_CAP_BYTES} to the serialized selection.
 *
 * The HEAD survives, which is the opposite of `capTranscript`
 * (`packages/core/src/repositories/session.ts`) and for the opposite reason: the
 * end of a crashed stream is where the evidence is, while the beginning of a
 * JSON object is where its structure is. A session handed the tail of an object
 * gets a fragment with no keys in it.
 *
 * The cut walks BACKWARD off UTF-8 continuation bytes (`0b10xxxxxx`), so it
 * lands on the first byte of a whole character: slicing at an arbitrary byte and
 * decoding anyway prints a `U+FFFD` no node ever produced. It costs at most
 * three bytes. The technique is `capTranscript`'s, adapted rather than imported
 * — it lives in the other package, and core is not a dependency of the runner.
 *
 * @param selection The values chosen by {@link selectInputValues}.
 * @returns The text to fence, the original size, and whether it was cut.
 */
function capValues(selection: Record<string, unknown>): CappedValues {
  const whole = JSON.stringify(selection, null, 2);
  const bytes = Buffer.from(whole, 'utf8');
  if (bytes.byteLength <= INPUT_VALUES_CAP_BYTES) {
    return { text: whole, originalBytes: bytes.byteLength, truncated: false };
  }

  let end = INPUT_VALUES_CAP_BYTES;
  while (end > 0 && (bytes[end] & 0b1100_0000) === 0b1000_0000) end -= 1;

  return {
    text: bytes.subarray(0, end).toString('utf8'),
    originalBytes: bytes.byteLength,
    truncated: true,
  };
}

/**
 * The `### Input values` block, as lines ready to splice into the prompt.
 *
 * Fenced JSON, the same shape every other section of
 * `render-skill-instructions.ts` uses, and under the cap that is the whole of it
 * — a marker line with nothing to mark is one more sentence between the session
 * and its instructions.
 *
 * Over the cap there is exactly one extra line, right after the closing fence,
 * and it says three things: how much is shown, how much there was, and where the
 * rest still is. A truncated block with no marker is a prompt that lies by
 * omission — the session reads a complete-looking object, sees the JSON end
 * mid-token, and has no way to tell a cut from a malformed projection.
 *
 * @param declared The skill's `input`, as the registry projects it.
 * @param input The already-resolved input object of this node.
 * @returns The lines of the block, ending in a blank line like every sibling
 *   section.
 */
export function renderInputValues(
  declared: unknown,
  input: Record<string, unknown>,
): string[] {
  const capped = capValues(selectInputValues(declared, input));
  const lines = ['### Input values', '', '```json', capped.text, '```'];

  if (capped.truncated) {
    const shown = Buffer.byteLength(capped.text, 'utf8');
    lines.push(
      `Cut at the prompt limit: showing the first ${grouped(shown)} of ` +
        `${grouped(capped.originalBytes)} bytes. The whole object is still at ` +
        '`GET /v1/jobs/:id/context`.',
    );
  }

  lines.push('');
  return lines;
}

/** One top-level key of the selection, and the bytes its value fences to alone. */
export interface InputValueKeySize {
  key: string;
  bytes: number;
}

/** What {@link measureInputValues} found. */
export interface InputValuesMeasure {
  /** UTF-8 bytes of the exact text the block would fence. */
  measured_bytes: number;
  /** The heaviest top-level keys, at most {@link LARGEST_KEYS_LIMIT}. */
  largest_keys: InputValueKeySize[];
}

/**
 * How many keys a refusal names. Five, so the `job.blocked` event stays small
 * and fixed-shape however many keys the input has (t1905, failure mode 2).
 */
const LARGEST_KEYS_LIMIT = 5;

/** UTF-8 bytes of a value pretty-printed the way the block prints it; 0 for `undefined`. */
function prettyBytes(value: unknown): number {
  const text = JSON.stringify(value, null, 2) as string | undefined;
  return text === undefined ? 0 : Buffer.byteLength(text, 'utf8');
}

/**
 * Measures the input-values block before it is rendered (t1905, FR1).
 *
 * The figure is of the SELECTION — the same {@link selectInputValues} the block
 * renders — so a key the skill does not declare never counts against it. Each
 * key's value is measured on its own; the list is sorted by bytes descending,
 * ties keep the selection's order (`Array.prototype.sort` is stable), and only
 * the first five are kept.
 *
 * @param declared The skill's `input`, as the registry projects it.
 * @param input The already-resolved input object of this node.
 * @returns The measured size and the heaviest keys.
 */
export function measureInputValues(
  declared: unknown,
  input: Record<string, unknown>,
): InputValuesMeasure {
  const selection = selectInputValues(declared, input);
  const sizes = Object.keys(selection).map((key) => ({ key, bytes: prettyBytes(selection[key]) }));
  sizes.sort((left, right) => right.bytes - left.bytes);
  return {
    measured_bytes: prettyBytes(selection),
    largest_keys: sizes.slice(0, LARGEST_KEYS_LIMIT),
  };
}

/**
 * The input values of an agent node are over {@link INPUT_VALUES_CAP_BYTES}
 * (t1905, FR2).
 *
 * Raised before any text is composed, inside the pre-worktree window, so the
 * dispatch blocks the job with `input_values_too_large` and no session, worktree
 * or input-files directory ever exists.
 */
export class InputValuesTooLargeError extends Error {
  readonly nodeId: string;
  readonly skillId: string;
  readonly measuredBytes: number;
  readonly capBytes: number;
  readonly largestKeys: ReadonlyArray<{ key: string; bytes: number }>;

  constructor(details: {
    nodeId: string;
    skillId: string;
    measuredBytes: number;
    largestKeys: ReadonlyArray<{ key: string; bytes: number }>;
  }) {
    super(
      `node "${details.nodeId}" pins skill "${details.skillId}", whose input values measure ` +
        `${String(details.measuredBytes)} bytes, over the prompt cap of ` +
        `${String(INPUT_VALUES_CAP_BYTES)}: a session never opens on a cut input`,
    );
    this.name = 'InputValuesTooLargeError';
    this.nodeId = details.nodeId;
    this.skillId = details.skillId;
    this.measuredBytes = details.measuredBytes;
    this.capBytes = INPUT_VALUES_CAP_BYTES;
    this.largestKeys = details.largestKeys.map((entry) => ({ key: entry.key, bytes: entry.bytes }));
  }
}

/**
 * Refuses an input whose block would be cut (t1905, FR2/FR3).
 *
 * Exactly at the cap is not over: the block renders whole, as
 * {@link renderInputValues} always rendered it.
 *
 * @param declared The skill's `input`, as the registry projects it.
 * @param input The already-resolved input object of this node.
 * @param nodeId The node being dispatched.
 * @param skillId The skill it pins.
 * @throws {InputValuesTooLargeError} The selection measures over the cap.
 */
export function assertInputValuesFit(
  declared: unknown,
  input: Record<string, unknown>,
  nodeId: string,
  skillId: string,
): void {
  const measured = measureInputValues(declared, input);
  if (measured.measured_bytes <= INPUT_VALUES_CAP_BYTES) return;
  throw new InputValuesTooLargeError({
    nodeId,
    skillId,
    measuredBytes: measured.measured_bytes,
    largestKeys: measured.largest_keys,
  });
}
