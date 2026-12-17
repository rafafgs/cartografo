/**
 * EngineAdapter conformance kit — the thirteen cases C1–C13 of the table in
 * `docs/formats/engine-adapter.md`, as `node:test` tests parameterized by any
 * implementation of the interface.
 *
 * "This is the suite a third-party adapter has to pass to get in"
 * (`docs/formats/engine-adapter.md:342-346`). That is why it lives in `src/`
 * and not in `test/`: it is a published artifact of the package, consumed by
 * the Codex adapter (t119) and by whoever plugs in a new CLI, not a private
 * test of this repository.
 *
 * Two design rules keep the kit reusable:
 *
 * 1. **No engine vocabulary in here.** The kit only speaks `SessionSpec`,
 *    `SessionStatus` and `SessionListener`. The fake engine is configured
 *    through `envOverrides`, which the interface already defines as opaque
 *    additions to the process's environment — the kit configures the fake
 *    without knowing which binary the adapter decided to run.
 * 2. **Every wait has a deadline of its own and an explicit message** (the
 *    document's execution note): no case sleeps hoping for the best.
 *
 * The one point where a specific engine shows up is optional and injected:
 * `engineRefFrame` carries the line THAT engine emits with its session id,
 * because Claude Code's `system/init` and Codex's `thread.started` do not have
 * the same shape.
 *
 * Since t332 there is a second injected point, and it exists because the kit
 * stopped certifying only agent CLIs: `skip` lets an adapter declare, WITH the
 * reason, a case its own contract makes meaningless (see {@link KitOptions}).
 * The case is still registered and still reported — as skipped, carrying the
 * reason — so an exemption costs a visible line of test output instead of a
 * silently shorter list.
 */

import assert from 'node:assert/strict';
import { describe, test, type TestContext } from 'node:test';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  resolveCapabilities,
  SessionStartError,
  type EngineAdapter,
  type SessionFinishDetail,
  type SessionListener,
  type SessionSpec,
  type SessionStatus,
  TERMINAL_STATUSES,
  UnknownSessionError,
} from './types.ts';

/** Default deadline when waiting for a terminal status. */
const DEFAULT_DEADLINE_MS = 15_000;

/**
 * Window used only to prove that NOTHING ELSE happens (a second `onFinished`, a
 * late `onOutput`, a clock still armed).
 *
 * It is the kit's only fixed wait, and it is fixed out of necessity: there is
 * no event for "what will not happen". The waits for something that must happen
 * are all deadline-based with an explicit failure.
 */
const SETTLE_MS = 300;

/**
 * Slack C9 allows between the silence window closing and `onFinished` landing.
 *
 * A ceiling on a wait that normally ends in milliseconds — the SIGTERM, the
 * pipes closing, the `close` event — never an expected duration. Wide enough
 * that a loaded machine does not turn the case red, narrow enough that a
 * watchdog armed on the wrong instant still shows.
 */
const SILENCE_TOLERANCE_MS = 3_000;

/**
 * How late a freshly spawned engine may come up in the slow-boot cases (t960).
 *
 * Set as `FAKE_ENGINE_BOOT_DELAY_MS`. It is at least the slowest spawn-to-sidecar
 * time measured at a load of twice the core count, rounded up; the measurement
 * is in `docs/test-reliability.md`.
 */
export const SLOW_BOOT_DELAY_MS = 3_000;

/**
 * What a window that opens at spawn leaves for the engine to come up (t960).
 *
 * The watchdogs are armed when the process is spawned, and a freshly spawned
 * `node` needs CPU before it can read stdin, write a sidecar or print a line. A
 * window shorter than that lets the watchdog kill an engine that has not said
 * anything yet, and the case then fails on the sidecar it needed, which has
 * nothing to do with what it certifies.
 *
 * So a case that asserts the escalation, the status or the cleanup uses this as
 * its window, because those assertions do not depend on the window's length. It
 * is the slow boot plus the same again, so the slow-boot cases still pass when
 * the machine is loaded as well.
 */
export const START_UP_ALLOWANCE_MS = SLOW_BOOT_DELAY_MS * 2;

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** What the fake engine recorded about what the process received. */
interface FakeRecord {
  readonly pid: number;
  readonly grandchildPid: number | null;
  readonly argv: string[];
  readonly env: Record<string, string>;
  readonly cwd: string;
  readonly stdin: string;
  readonly files: Record<string, string>;
}

/** A line the fake engine must emit, and on which stream. */
interface FakeLine {
  readonly stream: 'stdout' | 'stderr';
  readonly text: string;
}

export interface KitOptions {
  /**
   * The line THIS engine emits carrying its session id, and the id the adapter
   * must extract from it. Absent, the kit only checks that `onEngineRef` is not
   * called more than once.
   */
  readonly engineRefFrame?: { readonly line: string; readonly expectedRef: string };
  /** Deadline when waiting for a terminal status. Default 15s. */
  readonly deadlineMs?: number;
  /**
   * Cases this engine's own contract makes meaningless, keyed `C1`…`C11`, each
   * with the reason (t332). C12 and C13 cannot be listed: `runConformanceKit` refuses them.
   *
   * It exists because the kit stopped certifying only agent CLIs. C2 asks
   * whether `instructions` and `prompt` reached the process, and on an engine
   * that runs a declared command they must NOT — the manifest's body is
   * documentation there, and injecting it to satisfy the case would be an
   * adapter changing its behaviour to pass a test. C11 asks about content too
   * large for the argv, which is a question about a channel that engine does not
   * use.
   *
   * Two things this deliberately is not. It is not a way to make a red case
   * green: an entry SKIPS the case and says so in the test output, so a reader
   * sees the exemption and its reason rather than a shorter list. And it is not
   * open-ended — a third-party adapter that skipped C1 or C3 would be declaring
   * that it does not run sessions, and no reason string makes that conformant.
   * The kit does not police which keys are used, because a rule enforced here
   * would be a rule about engines nobody has written yet; what it enforces is
   * that the exemption is WRITTEN DOWN, next to the adapter it exempts.
   */
  readonly skip?: Readonly<Record<string, string>>;
  /**
   * Runs ONLY the named cases, with the engine told to boot late (t960).
   *
   * The cases keep what they certify. This is how a timing case proves it does
   * not depend on how fast the machine starts a process, without needing a
   * loaded machine to prove it on.
   */
  readonly slowBoot?: { readonly delayMs: number; readonly cases: readonly string[] };
  /**
   * The one stated reason this engine runs no model session (t1973, C12).
   *
   * C12 requires a closed tool surface whose `closedBy` is evidenced in what the
   * process received. An engine that runs a declared command attaches no tool
   * and no MCP client, so it has no switch to evidence: it answers `closed: true`
   * with an empty `closedBy`, and this reason is what lets C12 accept that. It
   * does not waive anything else — a non-empty `closedBy` is still evidenced
   * entry by entry — and a blank string counts as absent.
   */
  readonly noModelSession?: string;
}

/** What `requireClosedToolSurface` reads of a session: the argv and the whole environment. */
export interface ReceivedByTheProcess {
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

const isBlank = (value: unknown): boolean => typeof value !== 'string' || value.trim() === '';

/**
 * Throws a plain `Error` with the message. A function declaration (not a const
 * arrow) so that TypeScript's control-flow analysis treats a call as the end of
 * the path.
 */
function refuse(message: string): never {
  throw new Error(message);
}

/**
 * C12's judgement: does this adapter show that every session it opens starts
 * with a closed MCP surface?
 *
 * Calls `auditToolSurface()` once and throws an `Error` starting `C12:` for each
 * failure; it never returns a verdict and never skips. The audit is a static
 * claim, so what this certifies is that the claim is well formed and evidenced
 * (each `closedBy` entry is an argv element, `<entry>=...`, or an environment
 * variable name in what the fake engine recorded) — not that it is exhaustive,
 * and not that the installed CLI honours it.
 *
 * It names no flag, no variable and no engine: those come from the audit.
 *
 * @param adapter The adapter under test.
 * @param received The argv and environment the fake engine recorded.
 * @param options `noModelSession`: the stated reason an empty `closedBy` is fine.
 */
export async function requireClosedToolSurface(
  adapter: EngineAdapter,
  received: ReceivedByTheProcess,
  options: { readonly noModelSession?: string } = {},
): Promise<void> {
  const engine = adapter.engineName;
  if (typeof adapter.auditToolSurface !== 'function') {
    refuse(
      `C12: engine "${engine}" has no auditToolSurface — the method is not implemented, ` +
        'and an absent method is not a closed surface',
    );
  }

  let audit: unknown;
  try {
    audit = await adapter.auditToolSurface();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    refuse(`C12: engine "${engine}": auditToolSurface rejected: ${message}`);
  }

  const fail = (field: string, why: string): never =>
    refuse(`C12: engine "${engine}": audit field "${field}" ${why}`);
  const record = (audit ?? {}) as Record<string, unknown>;

  if (record.engine !== engine) {
    fail('engine', `is ${JSON.stringify(record.engine)}, expected "${engine}" (the adapter's engineName)`);
  }
  if (record.closed !== true) {
    fail('closed', 'is not true: an adapter that says its tool surface is open is not certified');
  }
  if (isBlank(record.mechanism)) fail('mechanism', 'is not a non-blank string');
  const closedBy = record.closedBy;
  if (!Array.isArray(closedBy) || closedBy.some((entry) => isBlank(entry))) {
    fail('closedBy', 'is not an array of non-blank strings');
  }
  if (!Array.isArray(record.outside) || record.outside.length !== 0) {
    fail('outside', 'is not an empty array: a closed surface has no server outside it');
  }
  if (!Array.isArray(record.notClosed) || record.notClosed.some((k) => typeof k !== 'string')) {
    fail('notClosed', 'is not an array of strings');
  }
  if (record.reason !== null) fail('reason', 'is not null although the surface is closed');

  const entries = closedBy as string[];
  if (entries.length === 0) {
    if (isBlank(options.noModelSession)) {
      refuse(
        `C12: engine "${engine}": audit field "closedBy" is empty and no noModelSession reason ` +
          'was stated — an empty closedBy is accepted only for an engine that runs no model session',
      );
    }
    return;
  }
  for (const entry of entries) {
    const inArgv = received.argv.some((arg) => arg === entry || arg.startsWith(`${entry}=`));
    const inEnv = Object.prototype.hasOwnProperty.call(received.env, entry);
    if (!inArgv && !inEnv) {
      refuse(
        `C12: engine "${engine}" declares closedBy "${entry}", but it is neither an argv element ` +
          'nor an environment variable name in what its session received',
      );
    }
  }
}

/** One outcome, as the collector saw it — with the instant it landed (C9). */
interface Ending {
  status: SessionStatus;
  exitCode: number | null;
  detail: SessionFinishDetail | undefined;
  /** When `onFinished` fired. C9 is the only case that measures time. */
  at: number;
}

/** Collects everything the adapter reports and can wait for the end with a deadline. */
class Collector implements SessionListener {
  readonly lines: string[] = [];
  readonly refs: string[] = [];
  readonly endings: Ending[] = [];
  linesAfterEnd = 0;
  /** When the last line arrived, which is what the inactivity case measures from. */
  lastOutputAt: number | null = null;

  #waiters: Array<() => void> = [];

  onOutput(line: string): void {
    if (this.endings.length > 0) this.linesAfterEnd += 1;
    this.lastOutputAt = Date.now();
    this.lines.push(line);
  }

  onEngineRef(engineRef: string): void {
    this.refs.push(engineRef);
  }

  onFinished(status: SessionStatus, exitCode: number | null, detail?: SessionFinishDetail): void {
    this.endings.push({ status, exitCode, detail, at: Date.now() });
    const pending = this.#waiters;
    this.#waiters = [];
    for (const notify of pending) notify();
  }

  async awaitEnd(label: string, deadlineMs: number): Promise<Ending> {
    if (this.endings.length === 0) {
      await new Promise<void>((resolve, reject) => {
        const clock = setTimeout(() => {
          reject(
            new Error(
              `${label}: onFinished did not happen within ${deadlineMs}ms — ` +
                `${this.lines.length} line(s) received so far`,
            ),
          );
        }, deadlineMs);
        this.#waiters.push(() => {
          clearTimeout(clock);
          resolve();
        });
      });
    }
    const first = this.endings[0];
    assert.ok(first, `${label}: onFinished resolved without recording the outcome`);
    return first;
  }
}

/** Ephemeral directories of a case: the session's workdir and the fake's sidecar. */
interface Scenario {
  readonly workingDir: string;
  readonly recordPath: string;
  /**
   * A second sidecar, for the only case that opens TWO sessions in the same
   * workdir (C10). Separate files because each process writes its own, and one
   * path would leave the case reading whichever wrote last.
   */
  readonly secondRecordPath: string;
  readRecord(deadlineMs?: number): Promise<FakeRecord>;
  readSecondRecord(deadlineMs?: number): Promise<FakeRecord>;
  cleanup(): void;
}

/**
 * How long the fake's sidecar may take to appear.
 *
 * Same 5s `requireProcessDead` allows, and for the same reason: it is the ceiling
 * on a wait that normally ends in milliseconds, not an expected duration.
 */
const RECORD_DEADLINE_MS = 5_000;

/**
 * The fake's sidecar, once it is readable on disk.
 *
 * This is a wait for something that MUST happen, so by this kit's own rule it is
 * deadline-based with an explicit failure — never a fixed sleep. A fixed 300ms
 * one used to stand at C4's call site, and on a loaded machine it was not enough
 * for a freshly spawned `node` to boot, read its stdin, fork the grandchild and
 * write the JSON: the case died with a bare `ENOENT ... record.json` naming
 * neither the case nor what it was checking. Retrying also closes a second race
 * the fixed wait could not see — the write is not atomic, so the file can exist
 * while still being half a JSON document.
 *
 * @param recordPath Where the fake was told to write it.
 * @param deadlineMs Ceiling on the wait.
 * @returns What the process recorded about what it received.
 */
async function awaitRecord(recordPath: string, deadlineMs: number): Promise<FakeRecord> {
  const limit = Date.now() + deadlineMs;
  let lastError: unknown;
  for (;;) {
    try {
      return JSON.parse(readFileSync(recordPath, 'utf8')) as FakeRecord;
    } catch (error) {
      lastError = error;
    }
    if (Date.now() >= limit) break;
    await sleep(25);
  }
  return assert.fail(
    `the fake engine did not write a readable ${recordPath} within ${deadlineMs}ms ` +
      `(last failure: ${String(lastError)})`,
  );
}

function buildScenario(): Scenario {
  const root = mkdtempSync(join(tmpdir(), 'cartografo-kit-'));
  const workingDir = join(root, 'workdir');
  mkdirSync(workingDir);
  // The sidecar lives OUTSIDE the workdir: inside, it would itself show up in
  // the file list case C2 inspects.
  const recordPath = join(root, 'record.json');
  const secondRecordPath = join(root, 'record-2.json');
  return {
    workingDir,
    recordPath,
    secondRecordPath,
    readRecord: async (deadlineMs = RECORD_DEADLINE_MS) => await awaitRecord(recordPath, deadlineMs),
    readSecondRecord: async (deadlineMs = RECORD_DEADLINE_MS) =>
      await awaitRecord(secondRecordPath, deadlineMs),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

/** `true` while the pid exists; `EPERM` counts as alive (it exists, but is not ours). */
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * SIGKILLs whatever is left of a fixture's process, group first (t468).
 *
 * The counterpart of {@link requireProcessDead} and never a substitute for it:
 * that one REPORTS an orphan, this one ENDS it. Before t468 the kit only had
 * the report, so the run that discovered an adapter's process-group kill was
 * broken was also the run that walked away from the survivors — five
 * byte-identical SIGTERM-immune stubs, the oldest 20h28m old, on a host with
 * 58 MB free.
 *
 * The group is the honest target and the direct pid is only the fallback: the
 * engine comes up `detached`, so it leads a group of its own, and the
 * grandchild C4 asks about is inside that group and nowhere in this process's
 * bookkeeping.
 *
 * Silent, and that is a requirement rather than a style: this runs on every
 * conformant adapter's C4 too, where there is nothing left to kill, and a
 * reaper that logs about a pid already gone is a warning that gets filtered
 * within a week.
 *
 * The pair was local to `test/dispatch/dispatch.test.ts` (t148) while it had one
 * consumer; it lives here now because C4 and `bin.e2e.test.ts`'s AT16 are the
 * two the rule of two consumers asks for.
 */
export function reapIfAlive(pid: number): void {
  if (!isProcessAlive(pid)) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* it died between the check and the signal; nothing to do */
    }
  }
}

async function requireProcessDead(pid: number, label: string, deadlineMs = 5_000): Promise<void> {
  const limit = Date.now() + deadlineMs;
  while (Date.now() < limit) {
    if (!isProcessAlive(pid)) return;
    await sleep(25);
  }
  assert.fail(`${label}: process ${pid} was still alive ${deadlineMs}ms after the end (orphan)`);
}

/** Every legitimate channel through which the process may have received anything. */
function everythingTheProcessReceived(record: FakeRecord): string {
  return [
    record.argv.join('\n'),
    Object.values(record.env).join('\n'),
    record.stdin,
    Object.values(record.files).join('\n'),
  ].join('\n');
}

function requireBaselineStatus(status: SessionStatus, label: string): void {
  assert.ok(
    (TERMINAL_STATUSES as readonly string[]).includes(status),
    `${label}: "${status}" is not a terminal status of the interface's baseline`,
  );
}

/**
 * Combined size of `instructions` + `prompt` in C11, in bytes.
 *
 * ~300 KB is not a round number picked for looks: it is comfortably past
 * Linux's 128 KiB single-argument ceiling (`MAX_ARG_STRLEN`) AND past macOS's
 * ~256 KiB whole-block one (`ARG_MAX`), so an adapter that keeps the content in
 * argv fails on both platforms rather than only on the stricter one.
 */
const OVERSIZED_INSTRUCTIONS_BYTES = 200 * 1024;
const OVERSIZED_PROMPT_BYTES = 100 * 1024;

/**
 * Registers the thirteen conformance cases against an adapter.
 *
 * @param makeAdapter Factory returning a NEW adapter (clean state), already
 *   seamed to run `fakeEnginePath` in place of the real binary.
 * @param fakeEnginePath Path of the controllable fake engine.
 * @param options Adjustments specific to the engine under test.
 */
export function runConformanceKit(
  makeAdapter: (fakeEnginePath: string) => EngineAdapter,
  fakeEnginePath: string,
  options: KitOptions = {},
): void {
  if (options.skip !== undefined && Object.prototype.hasOwnProperty.call(options.skip, 'C12')) {
    throw new Error(
      'C12 (closed tool surface) cannot be skipped: it is the case that makes the tool-surface ' +
        'audit mandatory, and an exemption by one line would make it optional again. An engine ' +
        'that runs no model session states it with `noModelSession` instead.',
    );
  }
  if (options.skip !== undefined && Object.prototype.hasOwnProperty.call(options.skip, 'C13')) {
    throw new Error(
      'C13 (closed environment) cannot be skipped: it is the case that keeps the runner\'s own ' +
        'environment out of every session, and an exemption by one line would let it back in.',
    );
  }
  const deadline = options.deadlineMs ?? DEFAULT_DEADLINE_MS;
  const newAdapter = (): EngineAdapter => makeAdapter(fakeEnginePath);

  const linesForEnv = (lines: FakeLine[]): string => JSON.stringify(lines);

  /**
   * One case of the kit, skipped with its reason when this engine declared one.
   *
   * The key is the case's own label — the `C<n>` before the em dash — read off
   * the title rather than passed beside it, so a case can never be registered
   * under a name the caller cannot exempt it by.
   *
   * The body receives its own `TestContext` since t468, which is how C4 reaches
   * `t.after` to reap the process group whatever its assertions decide. Only C4
   * uses it: a callback may declare fewer parameters than its type allows, so
   * every other case stays the zero-argument function it was.
   */
  const kitTest = (title: string, body: (t: TestContext) => Promise<void>): void => {
    const key = title.split(' ')[0] ?? '';
    if (options.slowBoot !== undefined && !options.slowBoot.cases.includes(key)) return;
    const reason = options.skip?.[key];
    test(title, reason === undefined ? {} : { skip: reason }, body);
  };

  /** What every timing case adds to its environment; empty unless asked for. */
  const bootControls: Record<string, string> =
    options.slowBoot === undefined
      ? {}
      : { FAKE_ENGINE_BOOT_DELAY_MS: String(options.slowBoot.delayMs) };

  const suite =
    options.slowBoot === undefined
      ? 'EngineAdapter conformance kit'
      : 'EngineAdapter conformance kit, slow boot';

  describe(suite, () => {
    kitTest('C1 — basic session', async () => {
      const scenario = buildScenario();
      const collector = new Collector();
      const adapter = newAdapter();

      const lines: FakeLine[] = [];
      if (options.engineRefFrame) {
        lines.push({ stream: 'stdout', text: options.engineRefFrame.line });
      }
      lines.push({ stream: 'stdout', text: 'first line' });
      lines.push({ stream: 'stdout', text: 'second line' });

      const spec: SessionSpec = {
        workingDir: scenario.workingDir,
        instructions: 'node instructions, coming from the database',
        prompt: 'the work of this turn',
        timeoutSeconds: 30,
        envOverrides: {
          FAKE_ENGINE_RECORD: scenario.recordPath,
          FAKE_ENGINE_LINES: linesForEnv(lines),
          FAKE_ENGINE_EXIT_CODE: '0',
          // Holds the process up long enough to observe "running" without a
          // race; waiting for the end is still deadline-based.
          FAKE_ENGINE_DELAY_MS: '500',
        },
      };

      try {
        const handle = await adapter.startSession(spec, collector);
        assert.equal(
          await adapter.getStatus(handle),
          'running',
          'C1: right after the start the session has to be "running"',
        );

        const end = await collector.awaitEnd('C1', deadline);
        assert.equal(end.status, 'completed');
        assert.equal(end.exitCode, 0);
        assert.equal(await adapter.getStatus(handle), 'completed');

        await sleep(SETTLE_MS);
        assert.equal(collector.endings.length, 1, 'C1: onFinished has to happen exactly once');
        assert.equal(
          collector.linesAfterEnd,
          0,
          'C1: no onOutput may arrive after onFinished (invariant 2)',
        );

        const record = await scenario.readRecord();
        assert.equal(
          record.stdin,
          '',
          'C1: the engine received content on stdin — invariant 6 asks for stdin closed/on /dev/null',
        );

        assert.ok(collector.refs.length <= 1, 'C1: onEngineRef fires at most once');
        if (options.engineRefFrame) {
          assert.deepEqual(collector.refs, [options.engineRefFrame.expectedRef]);
        }
      } finally {
        scenario.cleanup();
      }
    });

    kitTest('C2 — skill injection', async () => {
      const scenario = buildScenario();
      const collector = new Collector();
      const adapter = newAdapter();

      const marker = 'MARKER-a1b2c3';
      const prompt = 'the work of this turn, without the marker';
      assert.ok(!prompt.includes(marker), 'C2: the fixture itself must not leak the marker into the prompt');

      const spec: SessionSpec = {
        workingDir: scenario.workingDir,
        instructions: `You are the test node. ${marker}`,
        prompt,
        timeoutSeconds: 30,
        envOverrides: {
          FAKE_ENGINE_RECORD: scenario.recordPath,
          FAKE_ENGINE_EXIT_CODE: '0',
        },
      };

      try {
        await adapter.startSession(spec, collector);
        await collector.awaitEnd('C2', deadline);

        // An assertion the specification forbids: inspecting the SessionSpec.
        // Only what the PROCESS received counts.
        const received = everythingTheProcessReceived(await scenario.readRecord());
        assert.ok(
          received.includes(marker),
          'C2: the instructions marker did not reach the process by any path ' +
            '(argument, system-prompt flag, stdin or ephemeral file)',
        );
        assert.ok(received.includes(prompt), "C2: the turn's prompt did not reach the process");
      } finally {
        scenario.cleanup();
      }
    });

    kitTest('C3 — timeout', async () => {
      const scenario = buildScenario();
      const collector = new Collector();
      const adapter = newAdapter();

      const spec: SessionSpec = {
        workingDir: scenario.workingDir,
        instructions: 'node instructions',
        prompt: 'work that never ends',
        // Not what this case measures: only that running out is `timed_out`.
        timeoutSeconds: START_UP_ALLOWANCE_MS / 1_000,
        envOverrides: {
          ...bootControls,
          FAKE_ENGINE_RECORD: scenario.recordPath,
          FAKE_ENGINE_HANG: '1',
        },
      };

      try {
        const handle = await adapter.startSession(spec, collector);
        const end = await collector.awaitEnd(
          'C3',
          Math.max(deadline, START_UP_ALLOWANCE_MS + SILENCE_TOLERANCE_MS),
        );

        assert.equal(end.status, 'timed_out', 'C3: running the clock out is "timed_out", not "failed"');
        requireBaselineStatus(end.status, 'C3');
        assert.equal(await adapter.getStatus(handle), 'timed_out');

        await requireProcessDead((await scenario.readRecord()).pid, 'C3');

        // Past twice the original deadline, the clock must not fire again.
        await sleep(START_UP_ALLOWANCE_MS + SETTLE_MS);
        assert.equal(collector.endings.length, 1, 'C3: onFinished happened more than once');
      } finally {
        scenario.cleanup();
      }
    });

    kitTest('C4 — process death (SIGTERM ignored, grandchild alive)', async (t) => {
      const scenario = buildScenario();
      const collector = new Collector();
      const adapter = newAdapter();

      // Hoisted out of the `try` so the reap below can be registered the instant
      // the pids are known, rather than at the end of a body that may never
      // reach its end (t468).
      let record: FakeRecord;

      const spec: SessionSpec = {
        workingDir: scenario.workingDir,
        instructions: 'node instructions',
        prompt: 'work that resists SIGTERM',
        timeoutSeconds: 60,
        envOverrides: {
          FAKE_ENGINE_RECORD: scenario.recordPath,
          FAKE_ENGINE_HANG: '1',
          FAKE_ENGINE_IGNORE_SIGTERM: '1',
          FAKE_ENGINE_SPAWN_CHILD: '1',
        },
      };

      try {
        const handle = await adapter.startSession(spec, collector);
        // The sidecar exists as soon as the process came up; reading it before
        // killing guarantees both pids. Waiting for it to APPEAR, rather than
        // for a fixed window, is what keeps this case about process death
        // instead of about how loaded the machine is.
        record = await scenario.readRecord();

        // The unconditional half, registered the moment there is something to
        // reap and before anything can go wrong (t468). `requireProcessDead`
        // below REPORTS an orphan and stops; this ENDS it, and it runs whether
        // the case passes, fails or throws. Against a conformant adapter it
        // finds nothing left and says nothing — which is the point: the run that
        // discovers a broken process-group kill used to be the run that walked
        // away from the survivors.
        t.after(() => {
          reapIfAlive(record.pid);
          if (record.grandchildPid !== null) reapIfAlive(record.grandchildPid);
        });

        await adapter.cancel(handle);
        const end = await collector.awaitEnd('C4', deadline);

        requireBaselineStatus(end.status, 'C4');
        assert.equal(collector.endings.length, 1, 'C4: onFinished has to happen even with SIGKILL');

        await requireProcessDead(record.pid, 'C4 (engine process)');
        assert.ok(record.grandchildPid, 'C4: the fixture must have left a grandchild alive');
        await requireProcessDead(record.grandchildPid, 'C4 (grandchild that outlived the parent)');
      } finally {
        scenario.cleanup();
      }
    });

    kitTest('C5 — cancellation', async () => {
      const longSessionSpec = (scenario: Scenario): SessionSpec => ({
        workingDir: scenario.workingDir,
        instructions: 'node instructions',
        prompt: 'long work',
        timeoutSeconds: 60,
        envOverrides: {
          FAKE_ENGINE_RECORD: scenario.recordPath,
          FAKE_ENGINE_HANG: '1',
        },
      });

      // The reported status is THE ONE THAT WAS PASSED, not a fixed "cancelled".
      const withOwnStatus = buildScenario();
      try {
        const collector = new Collector();
        const adapter = newAdapter();
        const handle = await adapter.startSession(longSessionSpec(withOwnStatus), collector);
        await adapter.cancel(handle, 'timed_out');
        const end = await collector.awaitEnd('C5 (own status)', deadline);
        assert.equal(end.status, 'timed_out');

        // Cancelling again, already terminal, is a silent no-op — not an error.
        await adapter.cancel(handle);
        await sleep(SETTLE_MS);
        assert.equal(
          collector.endings.length,
          1,
          'C5: cancelling an already terminal session must not fire a second onFinished',
        );
      } finally {
        withOwnStatus.cleanup();
      }

      // With no argument, the default is "cancelled".
      const withoutArgument = buildScenario();
      try {
        const collector = new Collector();
        const adapter = newAdapter();
        const handle = await adapter.startSession(longSessionSpec(withoutArgument), collector);
        await adapter.cancel(handle);
        const end = await collector.awaitEnd('C5 (default)', deadline);
        assert.equal(end.status, 'cancelled');
      } finally {
        withoutArgument.cleanup();
      }
    });

    kitTest('C6 — event harvesting', async () => {
      const sequence: FakeLine[] = [
        { stream: 'stdout', text: '{"type":"assistant","text":"structured frame 1"}' },
        { stream: 'stdout', text: 'dying scream in plain text, not JSON at all' },
        { stream: 'stdout', text: '{"type":"assistant","text":"structured frame 2"}' },
        { stream: 'stderr', text: 'runtime warning on stderr' },
      ];
      const onlyFromStream = (stream: 'stdout' | 'stderr'): string[] =>
        sequence.filter((l) => l.stream === stream).map((l) => l.text);

      const run = async (label: string, exitCode: number): Promise<Ending & { lines: string[] }> => {
        const scenario = buildScenario();
        const collector = new Collector();
        const adapter = newAdapter();
        try {
          await adapter.startSession(
            {
              workingDir: scenario.workingDir,
              instructions: 'node instructions',
              prompt: 'harvest',
              timeoutSeconds: 30,
              envOverrides: {
                FAKE_ENGINE_RECORD: scenario.recordPath,
                FAKE_ENGINE_LINES: linesForEnv(sequence),
                FAKE_ENGINE_EXIT_CODE: String(exitCode),
              },
            },
            collector,
          );
          const end = await collector.awaitEnd(label, deadline);
          await sleep(SETTLE_MS);
          return { ...end, lines: [...collector.lines] };
        } finally {
          scenario.cleanup();
        }
      };

      const failed = await run('C6 (non-zero exit)', 3);
      assert.equal(failed.status, 'failed');
      assert.equal(failed.exitCode, 3, 'C6: the exact exit code has to reach onFinished');

      for (const line of sequence) {
        assert.ok(
          failed.lines.includes(line.text),
          `C6: the line ${JSON.stringify(line.text)} (${line.stream}) did not reach onOutput`,
        );
      }

      // Order: stdout and stderr are two pipes, and only the order WITHIN each
      // one is deterministic at the reader. The merge of the two is checked by
      // presence.
      for (const stream of ['stdout', 'stderr'] as const) {
        const expected = onlyFromStream(stream);
        const received = failed.lines.filter((line) => expected.includes(line));
        assert.deepEqual(received, expected, `C6: the ${stream} lines arrived out of order`);
      }

      const ok = await run('C6 (zero exit)', 0);
      assert.equal(ok.status, 'completed');
      assert.equal(ok.exitCode, 0);
    });

    kitTest('C7 — unknown handle', async () => {
      const adapter = newAdapter();
      const missing = 'handle-that-never-existed';

      await assert.rejects(
        () => adapter.getStatus(missing),
        UnknownSessionError,
        'C7: getStatus has to throw, never invent a status',
      );
      await assert.rejects(
        () => adapter.cancel(missing),
        UnknownSessionError,
        'C7: cancel has to throw for an unknown handle',
      );
    });

    kitTest('C8 — stop race (the first stop wins)', async () => {
      // Two independent callers can order a stop: the adapter's own clock and
      // `cancel()`. Whoever gets there FIRST decides the terminal status —
      // "recording the reason HERE is what takes the watchdog out of the race
      // with the adapter's own streaming thread" (`types.ts:239-241`). A second
      // stop landing while the SIGTERM→SIGKILL escalation is still armed has to
      // be a complete no-op, or the reported status depends on which internal
      // path (the natural close, or the escalation's safety net) happens to fire.
      const raceSpec = (scenario: Scenario): SessionSpec => ({
        workingDir: scenario.workingDir,
        instructions: 'node instructions',
        prompt: 'work that resists SIGTERM',
        // Generous on purpose: the internal clock must never fire on its own,
        // so the only two stops in play are the ones the case orders.
        timeoutSeconds: 60,
        envOverrides: {
          FAKE_ENGINE_RECORD: scenario.recordPath,
          FAKE_ENGINE_HANG: '1',
          // Surviving the SIGTERM is what keeps the grace window open long
          // enough for the second stop to land INSIDE it.
          FAKE_ENGINE_IGNORE_SIGTERM: '1',
        },
      });

      const race = async (
        label: string,
        first: SessionStatus,
        second: SessionStatus,
      ): Promise<void> => {
        const scenario = buildScenario();
        const collector = new Collector();
        const adapter = newAdapter();

        try {
          const handle = await adapter.startSession(raceSpec(scenario), collector);
          // The fake installs the SIGTERM handler right after writing the
          // sidecar; stopping before that would kill it with the first signal
          // and there would be no grace window to race inside (the same reason
          // C4 waits here). Between the two stops there is NO wait at all.
          const record = await scenario.readRecord();

          await adapter.cancel(handle, first);
          await adapter.cancel(handle, second);

          const end = await collector.awaitEnd(label, deadline);
          assert.equal(
            end.status,
            first,
            `${label}: the status reported is the SECOND stop's, not the first one's`,
          );
          requireBaselineStatus(end.status, label);
          assert.equal(
            await adapter.getStatus(handle),
            first,
            `${label}: getStatus disagrees with the status delivered to onFinished`,
          );

          // Mirrors C4: whichever stop won, the process still has to die.
          await requireProcessDead(record.pid, label);

          await sleep(SETTLE_MS);
          assert.equal(
            collector.endings.length,
            1,
            `${label}: the second stop must not arm a second escalation/safety net`,
          );
        } finally {
          scenario.cleanup();
        }
      };

      await race('C8 (timed_out, then cancelled)', 'timed_out', 'cancelled');
      // Swapped: proves "the first one wins" and not "'timed_out' wins".
      await race('C8 (cancelled, then timed_out)', 'cancelled', 'timed_out');
    });

    kitTest('C9 — inactivity', async () => {
      // The second watchdog (t163): a session that keeps printing is alive, and
      // one that goes quiet is stuck. The case is built so that ONLY the
      // inactivity clock can end it — the wall clock is a minute away — and so
      // that a watchdog which never resets would fire visibly early: the
      // heartbeats span two whole silence windows, and an unreset timer would
      // stop the session in the middle of them.
      //
      // The window opens at spawn, so it has to cover the boot AND the wait
      // before the first line (t960). A 1s window with a first line at 500ms
      // left 500ms for `node` to boot, which is how a loaded machine stopped the
      // session after 0 of 4. So the window and the interval scale up together
      // and stay in the same ratio: half the window is left for the boot, and
      // the assertions below keep their meaning relative to the window.
      const scenario = buildScenario();
      const collector = new Collector();
      const adapter = newAdapter();

      const heartbeatMs = START_UP_ALLOWANCE_MS;
      const silenceMs = heartbeatMs * 2;
      const silenceSeconds = silenceMs / 1_000;
      const heartbeats: FakeLine[] = [1, 2, 3, 4].map((index) => ({
        stream: 'stdout',
        text: `heartbeat ${index}`,
      }));

      const spec: SessionSpec = {
        workingDir: scenario.workingDir,
        instructions: 'node instructions',
        prompt: 'work that talks and then goes quiet',
        // Generous on purpose: whatever ends this session, it is not the clock.
        timeoutSeconds: 60,
        silenceSeconds,
        envOverrides: {
          ...bootControls,
          FAKE_ENGINE_RECORD: scenario.recordPath,
          FAKE_ENGINE_LINES: linesForEnv(heartbeats),
          // One line per interval instead of all at once — and then, with
          // nothing left to say, the engine hangs alive and silent.
          FAKE_ENGINE_HEARTBEAT_MS: String(heartbeatMs),
          FAKE_ENGINE_HANG: '1',
        },
      };

      try {
        const startedAt = Date.now();
        const handle = await adapter.startSession(spec, collector);
        const end = await collector.awaitEnd(
          'C9',
          Math.max(
            deadline,
            START_UP_ALLOWANCE_MS + heartbeats.length * heartbeatMs + silenceMs + SILENCE_TOLERANCE_MS,
          ),
        );

        assert.equal(
          end.status,
          'timed_out',
          'C9: silence past the budget is "timed_out" — the vocabulary does not grow a status for it',
        );
        requireBaselineStatus(end.status, 'C9');
        assert.equal(end.exitCode, null, 'C9: a process killed by a signal has no exit code');
        assert.deepEqual(
          end.detail,
          { timeoutReason: 'silence' },
          'C9: the cause has to travel with the outcome, or the two watchdogs are indistinguishable',
        );
        assert.equal(await adapter.getStatus(handle), 'timed_out');

        assert.equal(
          collector.lines.length,
          heartbeats.length,
          `C9: every heartbeat has to survive — the session was stopped after ` +
            `${collector.lines.length} of ${heartbeats.length}, so the watchdog does not reset on output`,
        );

        const lastOutputAt = collector.lastOutputAt;
        assert.ok(lastOutputAt !== null, 'C9: no output ever arrived; the fixture is broken');
        assert.ok(
          end.at - startedAt >= heartbeats.length * heartbeatMs,
          'C9: the session ended before the heartbeats did — the watchdog fired from the start, not from the last line',
        );
        // Timers do not fire early; the small slack is for the gap between the
        // re-arm (on the raw chunk) and the `onOutput` that follows it.
        assert.ok(
          end.at - lastOutputAt >= silenceMs - 100,
          `C9: the stop came ${end.at - lastOutputAt}ms after the last line, short of the ${silenceMs}ms window`,
        );
        assert.ok(
          end.at - lastOutputAt <= silenceMs + SILENCE_TOLERANCE_MS,
          `C9: the stop came ${end.at - lastOutputAt}ms after the last line, far past the ${silenceMs}ms window`,
        );

        await requireProcessDead((await scenario.readRecord()).pid, 'C9');

        // Whoever stopped it first decided; a cancel afterwards is the same
        // silent no-op C5 already demands.
        await adapter.cancel(handle);
        await sleep(SETTLE_MS);
        assert.equal(collector.endings.length, 1, 'C9: onFinished happened more than once');
        assert.equal(
          collector.linesAfterEnd,
          0,
          'C9: no onOutput may arrive after onFinished (invariant 2)',
        );
      } finally {
        scenario.cleanup();
      }
    });

    kitTest('C10 — session continuation', async () => {
      // The first case whose EXPECTED OUTCOME depends on what the adapter
      // declares: `hasResume` split the engines in two, and both halves are
      // conformant. What is not conformant is a third answer — accepting
      // `resumeFrom` and opening a fresh session anyway. That is the same
      // failure `permissions` already forbids ("an engine unable to express a
      // policy has to say so before opening, never open a session that quietly
      // enforces less than what was asked", `types.ts:126-131`), applied to the
      // one field whose silent loss nothing downstream can detect: a session
      // that resumed nothing looks exactly like a session that resumed.
      const adapter = newAdapter();
      const supportsResume = resolveCapabilities(adapter.capabilities()).hasResume;

      if (!supportsResume) {
        const scenario = buildScenario();
        const collector = new Collector();
        try {
          await assert.rejects(
            () =>
              adapter.startSession(
                {
                  workingDir: scenario.workingDir,
                  instructions: 'node instructions',
                  prompt: 'a turn that continues something',
                  timeoutSeconds: 30,
                  resumeFrom: 'ref-of-a-session-this-engine-cannot-continue',
                  envOverrides: {
                    FAKE_ENGINE_RECORD: scenario.recordPath,
                    FAKE_ENGINE_EXIT_CODE: '0',
                  },
                },
                collector,
              ),
            SessionStartError,
            'C10: an engine that does not declare hasResume has to refuse the session, ' +
              'not drop resumeFrom on the floor',
          );

          // Refusing AFTER the spawn would already have cost a process, an
          // output and a row somewhere. The sidecar is the proof: the fake
          // engine writes it as its first act, so its absence is the absence of
          // a process.
          await sleep(SETTLE_MS);
          assert.equal(
            existsSync(scenario.recordPath),
            false,
            'C10: the refusal came after the engine process was already spawned',
          );
          assert.equal(
            collector.endings.length,
            0,
            'C10: a session that never opened must not report an outcome',
          );
        } finally {
          scenario.cleanup();
        }
        return;
      }

      const scenario = buildScenario();
      try {
        const first = new Collector();
        const opening: FakeLine[] = [];
        if (options.engineRefFrame) {
          opening.push({ stream: 'stdout', text: options.engineRefFrame.line });
        }

        const firstHandle = await adapter.startSession(
          {
            workingDir: scenario.workingDir,
            instructions: 'node instructions',
            prompt: 'the first turn',
            timeoutSeconds: 30,
            envOverrides: {
              FAKE_ENGINE_RECORD: scenario.recordPath,
              FAKE_ENGINE_LINES: linesForEnv(opening),
              FAKE_ENGINE_EXIT_CODE: '0',
            },
          },
          first,
        );
        await first.awaitEnd('C10 (first session)', deadline);

        // The ref the ENGINE gave, as `onEngineRef` reported it — which is what
        // a caller would have to hand back. The fallback keeps the case
        // engine-agnostic: an adapter whose engine announces no ref still has
        // to carry an opaque string through.
        const engineRef = first.refs[0] ?? 'ref-captured-from-a-previous-session';

        const second = new Collector();
        const secondHandle = await adapter.startSession(
          {
            // The SAME directory on purpose, and conservatively: the real
            // `claude` was measured continuing from a directory it had never
            // seen (t173), but that is one engine's answer, and a kit that
            // certifies any engine must not demand the loosest of them.
            workingDir: scenario.workingDir,
            instructions: 'node instructions',
            prompt: 'the turn that continues the first one',
            timeoutSeconds: 30,
            resumeFrom: engineRef,
            envOverrides: {
              FAKE_ENGINE_RECORD: scenario.secondRecordPath,
              FAKE_ENGINE_EXIT_CODE: '0',
            },
          },
          second,
        );
        const end = await second.awaitEnd('C10 (continued session)', deadline);

        assert.equal(end.status, 'completed', 'C10: the continued session did not complete');
        assert.notEqual(
          secondHandle,
          firstHandle,
          'C10: continuing a session is a NEW local handle — the engine ref is the ' +
            "engine's, the handle is the adapter's, and the two are not the same thing",
        );

        // C2's discipline: only what the PROCESS received counts. Checking the
        // `SessionSpec` here would be testing the test.
        const received = everythingTheProcessReceived(await scenario.readSecondRecord());
        assert.ok(
          received.includes(engineRef),
          'C10: the engine ref did not reach the process by any path ' +
            '(argument, environment, stdin or ephemeral file), so the session ' +
            'declared as continued started fresh',
        );
      } finally {
        scenario.cleanup();
      }
    });

    kitTest('C11 — oversized prompt', async () => {
      // The case that certifies the OTHER half of C2: not "did the content
      // arrive", but "does it still arrive when there is too much of it to fit
      // where it usually goes". The ceiling is the operating system's, not
      // ours — Linux caps a single argv element at 128 KiB and macOS caps the
      // whole argv+envp block at ~256 KiB — and it is reached by a `prompt`
      // that grows with the transcript of a resumed job, which is the ordinary
      // shape of a long-running session, not a pathological one.
      //
      // It fails EARLY and blind when it fails: `spawn` itself dies with
      // E2BIG, so there is no process, no output and no session to report the
      // problem through. That is what makes it a kit case rather than an
      // adapter's private test — an adapter with no channel off argv is an
      // adapter that stops working at a size nobody declared.
      //
      // Which channel it uses is deliberately not asserted. The normative rule
      // already leaves that open — each adapter decides how it injects, by the
      // engine's flag, its stdin or an ephemeral file
      // (`engine-adapter.md:277-279`) — and `everythingTheProcessReceived`
      // accepts all four, exactly as C2 does.
      const scenario = buildScenario();
      const collector = new Collector();
      const adapter = newAdapter();

      const marker = 'MARKER-c11-4d5e6f';
      const instructions = 'i'.repeat(OVERSIZED_INSTRUCTIONS_BYTES);
      const prompt = `${marker}\n${'p'.repeat(OVERSIZED_PROMPT_BYTES - marker.length - 1)}`;

      const spec: SessionSpec = {
        workingDir: scenario.workingDir,
        instructions,
        prompt,
        timeoutSeconds: 30,
        envOverrides: {
          FAKE_ENGINE_RECORD: scenario.recordPath,
          FAKE_ENGINE_EXIT_CODE: '0',
        },
      };

      try {
        // The failure this guards against happens HERE, at the spawn, and it
        // arrives as a rejected `startSession` rather than as a bad outcome.
        await adapter.startSession(spec, collector);
        const end = await collector.awaitEnd('C11', deadline);

        requireBaselineStatus(end.status, 'C11');
        assert.equal(
          end.status,
          'completed',
          'C11: the oversized session did not run to a clean end',
        );

        const record = await scenario.readRecord();
        assert.ok(
          everythingTheProcessReceived(record).includes(marker),
          'C11: the prompt marker did not reach the process by any path ' +
            '(argument, environment, stdin or ephemeral file)',
        );

        // ...and it did not arrive by the path that would have blown up on a
        // real kernel. Without this, an adapter that merely got lucky with the
        // platform's ceiling would pass the case on the machine that has room
        // and fail in production on the machine that does not.
        const argv = record.argv.join('\n');
        assert.ok(
          !argv.includes(prompt) && !argv.includes(instructions),
          'C11: the oversized content is still in the argv — it fits on this ' +
            'machine and will not fit on the next one',
        );
      } finally {
        scenario.cleanup();
      }
    });

    kitTest('C12 — closed tool surface', async () => {
      // The audit is a static claim; this case holds it against what a real
      // session of this adapter put in front of the process. The spec lists no
      // `mcpServers` on purpose: the surface has to be closed when nobody asked
      // for anything to be attached.
      const scenario = buildScenario();
      const collector = new Collector();
      const adapter = newAdapter();

      const spec: SessionSpec = {
        workingDir: scenario.workingDir,
        instructions: 'node instructions',
        prompt: 'the work of this turn',
        timeoutSeconds: 30,
        envOverrides: {
          FAKE_ENGINE_RECORD: scenario.recordPath,
          FAKE_ENGINE_EXIT_CODE: '0',
        },
      };

      try {
        await adapter.startSession(spec, collector);
        const end = await collector.awaitEnd('C12', deadline);
        assert.equal(end.status, 'completed', 'C12: the session did not run to a clean end');

        const record = await scenario.readRecord();
        await requireClosedToolSurface(
          adapter,
          { argv: record.argv, env: record.env },
          options.noModelSession === undefined ? {} : { noModelSession: options.noModelSession },
        );
      } finally {
        scenario.cleanup();
      }
    });

    kitTest('C13 — closed environment', async () => {
      // Two canaries with names no list can hold, planted in the runner's own
      // environment BEFORE the adapter exists, so an adapter that snapshots
      // `process.env` at construction is caught as surely as one that reads it
      // at spawn. Restored in `finally` whatever happens.
      const tag = `${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`.toUpperCase();
      const canaries: Canary[] = [
        { name: `CARTOGRAFO_KIT_CANARY_API_KEY_${tag}`, value: `kit-canary-credential-${tag.toLowerCase()}` },
        { name: `CARTOGRAFO_KIT_CANARY_SECRET_${tag}`, value: `kit-canary-secret-${tag.toLowerCase()}` },
      ];
      const scenario = buildScenario();
      try {
        for (const { name, value } of canaries) process.env[name] = value;
        const collector = new Collector();
        const adapter = newAdapter();

        const spec: SessionSpec = {
          workingDir: scenario.workingDir,
          instructions: 'node instructions',
          prompt: 'the work of this turn',
          timeoutSeconds: 30,
          envOverrides: {
            FAKE_ENGINE_RECORD: scenario.recordPath,
            FAKE_ENGINE_EXIT_CODE: '0',
          },
        };

        await adapter.startSession(spec, collector);
        const end = await collector.awaitEnd('C13', deadline);
        assert.equal(end.status, 'completed', 'C13: the session did not run to a clean end');

        const record = await scenario.readRecord();
        await requireClosedEnvironment(
          adapter,
          { argv: record.argv, env: record.env, stdin: record.stdin, files: record.files },
          canaries,
        );
      } finally {
        for (const { name } of canaries) delete process.env[name];
        scenario.cleanup();
      }
    });
  });
}

/** What `requireClosedEnvironment` reads of a session: every channel the process was given. */
export interface EverythingReceived extends ReceivedByTheProcess {
  readonly stdin: string;
  /** Ephemeral files the adapter wrote for the process, by name. */
  readonly files: Readonly<Record<string, string>>;
}

/** A variable planted in the runner's own environment before the adapter was built. */
export interface Canary {
  readonly name: string;
  readonly value: string;
}

/**
 * C13's judgement (t2197): does this adapter start every session from a closed
 * environment, rather than the runner's own?
 *
 * Two halves, both required:
 *
 * - **the audit is well formed and says closed.** `auditEnvironment()` is called
 *   once; absent, rejecting, naming another engine, `closed !== true`, a blank
 *   `mechanism`, a list field that is not a list of strings or a non-null
 *   `reason` each throw.
 * - **no canary reached the process.** Neither name nor value of any canary may
 *   appear in the argv, the environment (keys or values), stdin or any file the
 *   adapter wrote for the process. The canaries carry names no list holds, so a
 *   builder that closes by list cannot pass them; one that spreads the runner's
 *   environment cannot help passing them.
 *
 * Throws an `Error` starting `C13:`. A failure names the engine, the field or
 * the canary's NAME; it never repeats a value.
 *
 * @param adapter The adapter under test.
 * @param received What the fake engine recorded of its session.
 * @param canaries The variables planted in the runner's environment.
 */
export async function requireClosedEnvironment(
  adapter: EngineAdapter,
  received: EverythingReceived,
  canaries: readonly Canary[],
): Promise<void> {
  const engine = adapter.engineName;
  if (typeof adapter.auditEnvironment !== 'function') {
    refuse(
      `C13: engine "${engine}" has no auditEnvironment — the method is not implemented, ` +
        'and an absent method is not a closed environment',
    );
  }

  let audit: unknown;
  try {
    audit = await adapter.auditEnvironment();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    refuse(`C13: engine "${engine}": auditEnvironment rejected: ${message}`);
  }

  const fail = (field: string, why: string): never =>
    refuse(`C13: engine "${engine}": audit field "${field}" ${why}`);
  const record = (audit ?? {}) as Record<string, unknown>;
  const isNameList = (value: unknown): boolean =>
    Array.isArray(value) && value.every((entry) => typeof entry === 'string');

  if (record.engine !== engine) {
    fail('engine', `is ${JSON.stringify(record.engine)}, expected "${engine}" (the adapter's engineName)`);
  }
  if (record.closed !== true) {
    fail('closed', 'is not true: an adapter whose sessions inherit the runner environment is not certified');
  }
  if (isBlank(record.mechanism)) fail('mechanism', 'is not a non-blank string');
  for (const field of ['passed', 'declared', 'notClosed']) {
    if (!isNameList(record[field])) fail(field, 'is not an array of strings');
  }
  if (record.reason !== null) fail('reason', 'is not null although the environment is closed');

  const everything = [
    received.argv.join('\n'),
    Object.keys(received.env).join('\n'),
    Object.values(received.env).join('\n'),
    received.stdin,
    Object.keys(received.files).join('\n'),
    Object.values(received.files).join('\n'),
  ].join('\n');
  for (const canary of canaries) {
    if (everything.includes(canary.name) || everything.includes(canary.value)) {
      refuse(
        `C13: engine "${engine}": the canary "${canary.name}", planted in the runner environment, ` +
          'reached the process (its name or its value is in what the session received)',
      );
    }
  }
}
