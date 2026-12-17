/**
 * Acceptance test for the human-escalation cycle, end to end (t106, FR8).
 *
 * This is the ticket's central claim, exercised against a REAL control plane
 * over HTTP and a real `EngineAdapter`: a dispatched session asks a question,
 * the work blocks by itself, a human answers through the API, the work is a
 * candidate again, and the next `tick()` re-dispatches a session whose prompt
 * already carries the question and the answer.
 *
 * The engine is the fake one (`test/fixtures/fake-engine.mjs`), for the reason
 * the conformance kit already records: CI must be deterministic and must not
 * depend on an installed, authenticated CLI
 * (`docs/formats/engine-adapter.md:363-366`). The other half of the proof —
 * a real `claude` session emitting a real block — is the manual spike
 * (`scripts/spike-human-escalation.mjs`), same discipline t104 used.
 *
 * The control-plane boot is the same pattern as
 * `test/controller/dispatch-and-lease.e2e.test.ts`: spawn the real binary, wait
 * for the readiness line, never `sleep` and hope. It is duplicated rather than
 * extracted because that file belongs to another ticket's surface.
 *
 * The t147 tests at the bottom boot through {@link bootControlPlane} and stop
 * there — they never call `authorizeGlobalFetch`. That is the whole point of
 * them: the shared {@link bootAuthorized} patches `globalThis.fetch`, the
 * dispatcher captures the already-patched global as its `doFetch`, and every
 * test above therefore rode the harness's own token instead of exercising the
 * dispatcher's. That is how a dispatcher with no `Authorization` header at all
 * stayed green from t124 to t147.
 *
 * English per D18; this directory is post-decision code.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { ClaudeCodeAdapter } from "../../src/engine/claude-code-adapter.ts";
import { CodexAdapter } from "../../src/engine/codex-adapter.ts";
import { buildCommand as buildCodexCommand } from "../../src/engine/codex-command.ts";
import { buildCommand } from "../../src/engine/command.ts";
import {
  SLOW_BOOT_DELAY_MS,
  START_UP_ALLOWANCE_MS,
} from "../../src/engine/conformance-kit.ts";
import { DOMAIN_SCOPED_NETWORK_REASON } from "../../src/engine/permission-policy.ts";
import type {
  EngineAdapter,
  SessionFinishDetail,
  SessionSpec,
  SessionStatus,
} from "../../src/engine/types.ts";
import { decodeClaudeCodeSessionText } from "../../src/dispatch/session-text.ts";
import type * as ClientModule from "../../src/controller/control-plane-client.ts";
import type * as ControllerModule from "../../src/controller/controller.ts";
import type * as BudgetModule from "../../src/engine/resolve-budget.ts";
import type * as DispatchModule from "../../src/dispatch/dispatch.ts";
import type * as SessionTextModule from "../../src/dispatch/session-text.ts";
import type * as WorktreeModule from "../../src/dispatch/session-worktree.ts";

import { bootCore, resolvePins } from "@cartografo/test-support";

import {
  DELIVER_TOOL as MCP_DELIVER_TOOL,
  FIXED_BLOB as MCP_FIXED_BLOB,
  deliveryLog as mcpDeliveryLog,
  readFileText as mcpReadFileText,
} from "../fakes/mcp-server.mjs";

import { authorizeGlobalFetch } from "../authorized-fetch.ts";

const PACKAGE_ROOT = path.resolve(import.meta.dirname, "..", "..");
const REPO_ROOT = path.resolve(PACKAGE_ROOT, "..", "..");
const FAKE_ENGINE = fileURLToPath(
  new URL("../fixtures/fake-engine.mjs", import.meta.url),
);

const DISPATCH_MODULE = "src/dispatch/dispatch.ts";
const SESSION_TEXT_MODULE = "src/dispatch/session-text.ts";

/** Deadline for anything this test waits on. Wide on purpose. */
const DEADLINE_MS = 30_000;

/** The escalation the fake session emits on the first dispatch. */
const ESCALATION = {
  question: "Renumber the migration to 0003?",
  context: "t101 runs in parallel and owns the same numbering space.",
  options: ["Renumber to 0003", "Keep 0002"],
  recommendation: "Keep 0002 and renumber only if it collides at the merge.",
  default: "Keep 0002",
};

/** What the human answers through the API. */
const ANSWER = "Keep 0002 and renumber only at the merge";
const ANSWERED_BY = "rafael";

interface TestHook {
  after: (fn: () => void | Promise<void>) => void;
}

interface Work {
  id: number;
  title: string;
  current_node_id: string;
  blocked: boolean;
  block_reason: string | null;
  execution_id: number | null;
}

interface Question {
  id: number;
  job_id: number;
  session_id: number | null;
  kind: string;
  question: string;
  context: string | null;
  options: string[] | null;
  recommendation: string | null;
  default_answer: string | null;
  auto_approvable: boolean;
  status: string;
  answer: string | null;
  answered_by: string | null;
  source: string | null;
}

interface Session {
  id: number;
  job_id: number | null;
  node_id: string | null;
  engine: string;
  engine_session_ref: string | null;
  working_dir: string;
  prompt: string;
  status: string;
  exit_code: number | null;
  /** The inactivity budget the session was opened with (t163). */
  silence_seconds: number | null;
  /** Which watchdog stopped it, when one did (t163). */
  timeout_reason: string | null;
  /** The four token counts the engine reported, or `null` for nothing (t172). */
  usage: {
    input_tokens: number;
    output_tokens: number;
    cache_creation_input_tokens: number;
    cache_read_input_tokens: number;
  } | null;
  /** Which models ran the session, or `null` for nothing reported (t172). */
  models: string[] | null;
  finished_at: string | null;
}

/** Body of `GET /v1/sessions/:id/transcript` (t159; English since t232). */
interface Transcript {
  transcript: string | null;
  transcript_truncated: boolean;
  transcript_original_size: number | null;
}

interface Event {
  id: number;
  type: string;
  entity: { type: string; id: number | string };
  actor: { type: string; ref: string };
  data: Record<string, unknown>;
}

/** What the fake engine recorded about the process it was given. */
interface FakeRecord {
  /** The engine process's own pid, which is how the t148 tests find it again. */
  pid: number;
  argv: string[];
  env: Record<string, string>;
  cwd: string;
}

async function loadModule<T>(relative: string): Promise<T> {
  assert.ok(
    existsSync(path.join(PACKAGE_ROOT, relative)),
    `artifact does not exist yet: packages/runner/${relative}`,
  );
  return (await import(
    new URL(`../../${relative}`, import.meta.url).href
  )) as T;
}

/** The readiness line the control plane prints when it is up. */
interface Readiness {
  url: string;
  bootstrapToken: string | null;
}

/**
 * Boots the real control plane and returns its readiness line, verbatim.
 *
 * The spawn, the readiness wait and the teardown are
 * `@cartografo/test-support`'s since t201.
 *
 * It touches no global: whoever calls it decides how the credential reaches the
 * requests. {@link bootAuthorized} arms `globalThis.fetch` on top of this; the
 * t147 tests hand the token to the code under test instead, which is the only
 * way to find out whether that code presents one.
 */
async function bootControlPlane(t: TestHook): Promise<Readiness> {
  const { url, token } = await bootCore(t);
  return { url, bootstrapToken: token };
}

/**
 * Boots the control plane and makes every `fetch` of this test present its
 * token — the shape the t106 and t125 tests below were written against.
 */
async function bootAuthorized(t: TestHook): Promise<string> {
  const readiness = await bootControlPlane(t);
  authorizeGlobalFetch(t, {
    baseUrl: readiness.url,
    token: readiness.bootstrapToken ?? "",
  });
  return readiness.url;
}

/**
 * Talks JSON with the control plane, asserting the status on the way.
 *
 * `token` is optional because the tests that boot through
 * {@link bootAuthorized} have their credential armed on the global already;
 * the t147 tests leave that global alone, so they pass it in here.
 */
async function api<T>(
  baseUrl: string,
  method: string,
  route: string,
  body?: unknown,
  expected = 200,
  token?: string,
): Promise<T> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (token !== undefined) headers.authorization = `Bearer ${token}`;

  const response = await fetch(`${baseUrl}${route}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  assert.equal(
    response.status,
    expected,
    `${method} ${route} answered ${response.status}: ${text}`,
  );
  return (text === "" ? undefined : JSON.parse(text)) as T;
}

/** The lines the fake session prints when it needs the founder. */
function linesWithBlock(): string {
  return JSON.stringify([
    { stream: "stdout", text: "I read the ticket and the files it names." },
    {
      stream: "stdout",
      text: "One thing the ticket does not settle, so I am asking:",
    },
    { stream: "stdout", text: "```input-request" },
    { stream: "stdout", text: JSON.stringify(ESCALATION) },
    { stream: "stdout", text: "```" },
  ]);
}

/** ...and the lines it prints when it has the answer and just works. */
function linesWithoutBlock(): string {
  return JSON.stringify([
    { stream: "stdout", text: "The answer was already in the prompt; I went with it." },
    { stream: "stdout", text: "I finished the work, nothing to ask." },
  ]);
}

/**
 * ...and what a session standing on `implementar` has to print to be believed
 * (t333).
 *
 * `linesWithoutBlock` above prints prose and no fenced block at all, and since
 * t333 the control plane holds THAT absence against the pinned skill's `output`
 * schema exactly as it holds a report that is present and wrong: `do-crossing`
 * requires `nota`, so a session that reports nothing is refused and the work
 * stops on the node instead of following its edge. That is the same accounting
 * t268 did for the gate when a refusal first started blocking, and
 * `linesWithResult` is its record of it.
 *
 * So every case whose subject is something ELSE — the single-edge transition,
 * the transition the control plane refuses, the worktree bookkeeping per
 * outcome — reports the one field the skill asks for. The absence itself is not
 * left unproved: it has its own case, in the t268/t333 suite at the end of this
 * file.
 */
const CROSSING_NOTE_LINES: readonly string[] = Object.freeze([
  "The answer was already in the prompt; I went with it.",
  "```resultado",
  JSON.stringify({ nota: "the step left saida.md ready" }),
  "```",
]);

/** {@link CROSSING_NOTE_LINES} in the fake engine's own envelope. */
function linesWithCrossingNote(): string {
  return JSON.stringify(CROSSING_NOTE_LINES.map((text) => ({ stream: "stdout", text })));
}

/** The engine's own answer when a tool the policy denied is attempted (t125). */
const DENIAL_TEXT =
  "Claude requested permissions to use WebFetch, but you have not granted it.";

/** The frames of a session that tried a denied tool and was told no. */
function linesWithDenial(): string {
  return JSON.stringify([
    {
      stream: "stdout",
      text: JSON.stringify({
        type: "assistant",
        session_id: "cc-t125",
        message: {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "toolu_t125",
              name: "WebFetch",
              input: { url: "https://example.com" },
            },
          ],
        },
      }),
    },
    {
      stream: "stdout",
      text: JSON.stringify({
        type: "user",
        session_id: "cc-t125",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_t125",
              is_error: true,
              content: DENIAL_TEXT,
            },
          ],
        },
      }),
    },
    {
      stream: "stdout",
      text: "With no network, I went by what was already in the repository.",
    },
  ]);
}

/**
 * The frames of a session that was denied a tool AND ended up asking something.
 *
 * One session that touches every write route a dispatch has, which is what
 * makes the t147 green test say something about all seven of `call`'s routes
 * instead of only the five a quiet session reaches.
 */
function linesWithDenialAndBlock(): string {
  return JSON.stringify([
    ...(JSON.parse(linesWithDenial()) as unknown[]),
    ...(JSON.parse(linesWithBlock()) as unknown[]),
  ]);
}

test("t106 — question, block, answer, unblock and re-dispatch, over real HTTP", async (t) => {
  const { ControlPlaneClient } = await loadModule<typeof ClientModule>(
    "src/controller/control-plane-client.ts",
  );
  const { Controller } = await loadModule<typeof ControllerModule>(
    "src/controller/controller.ts",
  );
  const { createClaudeCodeDispatch } =
    await loadModule<typeof DispatchModule>(DISPATCH_MODULE);

  const baseUrl = await bootAuthorized(t);

  const workDir = mkdtempSync(path.join(tmpdir(), "cartografo-t106-workdir-"));
  const firstRecord = path.join(workDir, "first-dispatch.json");
  const secondRecord = path.join(workDir, "second-dispatch.json");
  t.after(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  const client = new ControlPlaneClient({ urlBase: baseUrl });
  await client.registerRunner("runner-t106", "the one that dispatches for real");

  const work = await api<Work>(
    baseUrl,
    "POST",
    "/v1/jobs",
    {
      title: "a ticket that escalates",
      entry_node_id: "implementar",
      execution_id: 7,
    },
    201,
  );

  // The seam the conformance kit already defines: the argv the real `claude`
  // would receive, handed whole to the fake engine. Only the binary changes.
  const adapter = new ClaudeCodeAdapter({
    commandBuilder: (spec) => ({
      command: process.execPath,
      args: [FAKE_ENGINE, ...buildCommand(spec).args],
    }),
    graceMs: 300,
  });

  const dispatchOptions = {
    urlBase: baseUrl,
    engines: claudeOnly(adapter),
    worktrees: fakeWorktrees(workDir),
    timeoutSeconds: 60,
  };

  // Two real dispatches, differing only in how the fake engine is configured:
  // `envOverrides` is fixed per dispatch (the `SessionSpec` has no other way to
  // reach the engine's environment), so swapping the dispatch between ticks is
  // how this test says "this time the session has nothing to ask".
  const dispatchThatAsks = createClaudeCodeDispatch({
    ...dispatchOptions,
    envOverrides: {
      FAKE_ENGINE_RECORD: firstRecord,
      FAKE_ENGINE_LINES: linesWithBlock(),
    },
  });
  const dispatchThatFinishes = createClaudeCodeDispatch({
    ...dispatchOptions,
    envOverrides: {
      FAKE_ENGINE_RECORD: secondRecord,
      FAKE_ENGINE_LINES: linesWithoutBlock(),
    },
  });

  let currentDispatch = dispatchThatAsks;
  const controller = new Controller({
    client,
    runnerId: "runner-t106",
    projectId: 1,
    runnerCap: 1,
    projectCap: 4,
    ttlSeconds: 30,
    dispatch: async (jobId) => currentDispatch(jobId),
  });

  // --- 1. the first tick dispatches, and the session asks -------------------
  const first = await controller.tick();
  assert.ok(
    first !== null,
    "the first tick should have found and dispatched the work",
  );
  assert.equal(first.jobId, work.id);

  const blocked = await api<Work>(baseUrl, "GET", `/v1/jobs/${work.id}`);
  assert.equal(
    blocked.blocked,
    true,
    "asking blocks the work, without the runner asking for it",
  );

  const pending = await api<{ input_requests: Question[] }>(
    baseUrl,
    "GET",
    "/v1/input-requests?status=pending",
  );
  assert.equal(pending.input_requests.length, 1);
  const question = pending.input_requests[0];
  assert.equal(
    blocked.block_reason,
    `awaiting the answer to input request ${question.id}`,
    "the reason names the question that unblocks the work",
  );

  // The queue carries enough to decide without opening the repository — the
  // criterion t102 set for the question entity, now fed by a real session.
  assert.equal(question.job_id, work.id);
  assert.equal(question.kind, "question");
  assert.equal(question.question, ESCALATION.question);
  assert.equal(question.context, ESCALATION.context);
  assert.deepEqual(question.options, ESCALATION.options);
  assert.equal(question.recommendation, ESCALATION.recommendation);
  assert.equal(question.default_answer, ESCALATION.default);
  assert.equal(question.auto_approvable, true);
  assert.ok(
    question.session_id !== null,
    "the question knows which session raised it",
  );

  // A blocked work is nobody's candidate: the loop keeps turning and finds
  // nothing to do, which is exactly the point of the flag.
  assert.equal(
    await controller.tick(),
    null,
    "a blocked work is not dispatched again",
  );

  // --- 2. a human answers through the API -----------------------------------
  const answered = await api<Question>(
    baseUrl,
    "PATCH",
    `/v1/input-requests/${question.id}/answer`,
    { answer: ANSWER, answered_by: ANSWERED_BY },
  );
  assert.equal(answered.status, "answered");
  assert.equal(answered.source, "user");

  const unblocked = await api<Work>(baseUrl, "GET", `/v1/jobs/${work.id}`);
  assert.equal(
    unblocked.blocked,
    false,
    "answering returns the work to the queue",
  );
  assert.equal(unblocked.block_reason, null);

  // --- 3. the next tick re-dispatches, and this time the session knows ------
  currentDispatch = dispatchThatFinishes;
  const second = await controller.tick();
  assert.ok(second !== null, "the answered work is a candidate again");
  assert.equal(second.jobId, work.id);

  const record = JSON.parse(readFileSync(secondRecord, "utf8")) as FakeRecord;
  const prompt = record.argv[record.argv.length - 1];
  assert.ok(
    prompt.includes(ESCALATION.question),
    `the re-dispatched prompt must carry the question that was asked:\n${prompt}`,
  );
  assert.ok(
    prompt.includes(ANSWER),
    `the re-dispatched prompt must carry the answer that was given:\n${prompt}`,
  );
  // `realpathSync` because macOS hands out `/var/folders/...` temp dirs that
  // the child process reports as `/private/var/folders/...`.
  assert.equal(
    record.cwd,
    realpathSync(workDir),
    "the session ran in the working dir it was given",
  );

  const questions = await api<{ input_requests: Question[] }>(
    baseUrl,
    "GET",
    "/v1/input-requests",
  );
  assert.equal(
    questions.input_requests.length,
    1,
    "knowing the answer, the second session did not ask the same thing again",
  );

  // --- 4. and the log tells the whole story ---------------------------------
  const timeline = await api<{ events: Event[] }>(
    baseUrl,
    "GET",
    `/v1/jobs/${work.id}/events`,
  );
  assert.deepEqual(
    timeline.events.map((event) => event.type),
    [
      "job.created",
      "session.opened",
      "input_request.created",
      "job.blocked",
      "job.unblocked",
      "session.opened",
    ],
    // `session.finished` and `input_request.answered` are absent BY CONTRACT, not
    // by omission: their payloads carry no `job_id`, so the work timeline
    // cannot see them (t102, `packages/core/src/db/events.ts`
    // `EventFilter`). They are proven below, on the projections.
    "the work timeline, in the order the log recorded it",
  );

  const created = timeline.events.find(
    (event) => event.type === "input_request.created",
  );
  assert.deepEqual(
    created?.actor,
    { type: "agent", ref: work.current_node_id },
    "the agent asked",
  );
  const blockEvent = timeline.events.find(
    (event) => event.type === "job.blocked",
  );
  assert.equal(
    blockEvent?.actor.type,
    "system",
    "the flag was raised by the wiring",
  );
  const unblockEvent = timeline.events.find(
    (event) => event.type === "job.unblocked",
  );
  assert.equal(
    unblockEvent?.actor.type,
    "user",
    "the flag was lowered by the human who answered",
  );

  const sessions = await api<{ sessions: Session[] }>(
    baseUrl,
    "GET",
    "/v1/sessions?execution_id=7",
  );
  assert.equal(
    sessions.sessions.length,
    2,
    "two sessions: the one that asked and the one that knew",
  );
  for (const session of sessions.sessions) {
    assert.equal(session.job_id, work.id);
    assert.equal(session.node_id, work.current_node_id);
    assert.equal(session.engine, "claude-code");
    assert.equal(session.working_dir, workDir);
    assert.equal(
      session.status,
      "completed",
      "the taxonomy vocabulary, not the interface one",
    );
    assert.equal(session.exit_code, 0);
    assert.ok(session.finished_at !== null);
  }
  assert.ok(
    sessions.sessions[1].prompt.includes(ANSWER),
    "the persisted prompt of the second session carries the answer, for the audit trail",
  );
});

test("t125 — a denied tool becomes one permission-denial call, and does not fail the dispatch", async (t) => {
  const { ControlPlaneClient } = await loadModule<typeof ClientModule>(
    "src/controller/control-plane-client.ts",
  );
  const { createClaudeCodeDispatch } =
    await loadModule<typeof DispatchModule>(DISPATCH_MODULE);

  const baseUrl = await bootAuthorized(t);

  const workDir = mkdtempSync(path.join(tmpdir(), "cartografo-t125-workdir-"));
  const record = path.join(workDir, "dispatch-with-denial.json");
  t.after(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  const client = new ControlPlaneClient({ urlBase: baseUrl });
  await client.registerRunner(
    "runner-t125",
    "the one that dispatches with a permission policy",
  );

  const work = await api<Work>(
    baseUrl,
    "POST",
    "/v1/jobs",
    {
      title: "job carrying a third-party skill",
      entry_node_id: "implementar",
      execution_id: 9,
    },
    201,
  );

  // A spy in front of the real `fetch`: the claim is "exactly one call, with
  // this body", and the control plane on the other side is real — so the same
  // test proves the route accepts what the runner sends.
  const calls: Array<{ method: string; route: string; body: unknown }> = [];
  const doFetch: typeof fetch = async (input, init) => {
    calls.push({
      method: init?.method ?? "GET",
      route: String(input).slice(baseUrl.length),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    return fetch(input, init);
  };

  const adapter = new ClaudeCodeAdapter({
    commandBuilder: (spec) => ({
      command: process.execPath,
      args: [FAKE_ENGINE, ...buildCommand(spec).args],
    }),
    graceMs: 300,
  });

  const dispatch = createClaudeCodeDispatch({
    urlBase: baseUrl,
    engines: claudeOnly(adapter),
    worktrees: fakeWorktrees(workDir),
    timeoutSeconds: 60,
    doFetch,
    permissions: { filesystem: { write: ["**"] }, network: { allowed: false } },
    envOverrides: {
      FAKE_ENGINE_RECORD: record,
      FAKE_ENGINE_LINES: linesWithDenial(),
    },
  });

  // Asking is not failing, and neither is being denied: the dispatch of a
  // session that tried a closed door resolves normally.
  await dispatch(work.id);

  const sessions = await api<{ sessions: Session[] }>(
    baseUrl,
    "GET",
    "/v1/sessions?execution_id=9",
  );
  assert.equal(sessions.sessions.length, 1);
  const session = sessions.sessions[0];
  assert.equal(
    session.status,
    "completed",
    "a denial is an incident, never a terminal status",
  );

  const denials = calls.filter((call) =>
    call.route.endsWith("/permission-denials"),
  );
  assert.equal(
    denials.length,
    1,
    `expected exactly one denial call, got ${denials.length}`,
  );
  assert.equal(denials[0].method, "POST");
  assert.equal(
    denials[0].route,
    `/v1/sessions/${session.id}/permission-denials`,
  );
  assert.deepEqual(denials[0].body, {
    resource: "network",
    tool: "WebFetch",
    reason: DENIAL_TEXT,
    actor: { type: "system", ref: "runner" },
  });

  // ...and the policy really reached the engine process, by the only channel
  // that counts: the argv (case C2's discipline).
  const received = JSON.parse(readFileSync(record, "utf8")) as FakeRecord;
  assert.ok(received.argv.includes("--disallowedTools"));
  assert.ok(received.argv.includes("WebFetch"));
});

test("t159 — what the engine printed is what the finish call ships, and what a human reads back", async (t) => {
  const { createClaudeCodeDispatch } =
    await loadModule<typeof DispatchModule>(DISPATCH_MODULE);

  const baseUrl = await bootAuthorized(t);

  const workDir = mkdtempSync(path.join(tmpdir(), "cartografo-t159-workdir-"));
  t.after(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  const work = await api<Work>(
    baseUrl,
    "POST",
    "/v1/jobs",
    {
      title: "the ticket whose output has to survive the process",
      entry_node_id: "implementar",
      execution_id: 11,
    },
    201,
  );

  // The same spy the t125 case uses: the claim is about the BODY of one call,
  // and the control plane on the other side is real — so the same test proves
  // the route accepts what the runner sends.
  const calls: Array<{ method: string; route: string; body: unknown }> = [];
  const doFetch: typeof fetch = async (input, init) => {
    calls.push({
      method: init?.method ?? "GET",
      route: String(input).slice(baseUrl.length),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    return fetch(input, init);
  };

  const dispatch = createClaudeCodeDispatch({
    urlBase: baseUrl,
    engines: claudeOnly(fakeAdapter()),
    worktrees: fakeWorktrees(workDir),
    timeoutSeconds: 60,
    doFetch,
    envOverrides: { FAKE_ENGINE_LINES: linesWithoutBlock() },
  });

  await dispatch(work.id);

  // Built from the fixture the engine was handed, not from the buffer under
  // test: the expectation has to come from outside the code it measures.
  const printed = (
    JSON.parse(linesWithoutBlock()) as Array<{ text: string }>
  )
    .map((line) => line.text)
    .join("\n");

  const finishes = calls.filter((call) => call.route.endsWith("/finish"));
  assert.equal(
    finishes.length,
    1,
    `expected exactly one finish call, got ${finishes.length}`,
  );
  assert.equal(finishes[0].method, "PATCH");
  const body = finishes[0].body as Record<string, unknown>;
  assert.equal(
    body.transcript,
    printed,
    "the finish call carries the raw lines, joined by newline",
  );
  assert.equal(
    body.usage,
    null,
    "the transcript rides along with `usage`; it does not replace it",
  );

  const sessions = await api<{ sessions: Session[] }>(
    baseUrl,
    "GET",
    "/v1/sessions?execution_id=11",
  );
  assert.equal(sessions.sessions.length, 1);
  const session = sessions.sessions[0];

  // The end of the proof: what the engine printed is what a human can read
  // back, long after the runner's process is gone.
  const transcript = await api<Transcript>(
    baseUrl,
    "GET",
    `/v1/sessions/${session.id}/transcript`,
  );
  assert.equal(transcript.transcript, printed);
  assert.equal(transcript.transcript_truncated, false);
  assert.equal(
    transcript.transcript_original_size,
    Buffer.byteLength(printed, "utf8"),
  );
});

/** One `release`, as {@link fakeWorktrees} recorded it. */
interface ReleaseCall {
  path: string;
  branch: string;
  /** What the dispatch ASKED for — `outcome.status !== "completed"`. */
  keep: boolean;
  /** What the manager ANSWERED — a dirty tree is kept whatever was asked (t207-B). */
  kept: boolean;
}

/** A `WorktreeManager` that records what it was asked, and creates nothing. */
interface FakeWorktrees extends WorktreeModule.WorktreeManager {
  /** The job ids `acquire` was called with, in order. */
  readonly acquisitions: number[];
  /** Every `release`, in order — the ledger AT10 reads. */
  readonly releases: ReleaseCall[];
}

/**
 * The worktree manager every test in this file passes (t160, FR6).
 *
 * It hands out ONE directory the test already owns, instead of a real
 * `git worktree`: what these tests are about is the dispatch, and a real
 * manager would put a `git worktree add` in front of every one of them for no
 * assertion's sake. The real one is proven against real git in
 * `session-worktree.test.ts`.
 *
 * The directory is created on `acquire` because it has to exist by the time the
 * engine process is spawned into it — the same guarantee the real manager gives
 * by checking out a worktree there.
 *
 * @param dir The path `acquire` hands back.
 * @param dirty Simulates the t207-B tree that could not be removed: the manager
 *   is ASKED not to keep it, looks at `git status --porcelain`, finds work the
 *   session never committed and keeps it anyway. The real refusal is proven
 *   against real git in `session-worktree.test.ts` (AT8); here it is a return
 *   value, because what is under test is what the DISPATCH does with it.
 * @returns The manager, with its ledger attached.
 */
function fakeWorktrees(dir: string, dirty = false): FakeWorktrees {
  const acquisitions: number[] = [];
  const releases: ReleaseCall[] = [];
  return {
    acquisitions,
    releases,
    acquire: (jobId) => {
      acquisitions.push(jobId);
      mkdirSync(dir, { recursive: true });
      return Promise.resolve({ path: dir, branch: `ticket-${jobId}` });
    },
    release: (worktree, outcome) => {
      const kept = outcome.keep || dirty;
      releases.push({
        path: worktree.path,
        branch: worktree.branch,
        keep: outcome.keep,
        kept,
      });
      return Promise.resolve({ kept });
    },
  };
}

/** The fake engine, wired the way every test in this file wires it. */
function fakeAdapter(): ClaudeCodeAdapter {
  return new ClaudeCodeAdapter({
    commandBuilder: (spec) => ({
      command: process.execPath,
      args: [FAKE_ENGINE, ...buildCommand(spec).args],
    }),
    graceMs: 300,
  });
}

/**
 * The one-engine registry, which is what every test that is NOT about routing
 * passes — and what production passed implicitly until t141 replaced the single
 * `adapter` with a table.
 */
function claudeOnly(
  adapter: ClaudeCodeAdapter,
): Record<string, DispatchModule.EngineRoute> {
  return {
    "claude-code": { adapter, decodeSessionText: decodeClaudeCodeSessionText },
  };
}

/**
 * Boots a control plane for a t147 test and hands back what it announced.
 *
 * No `authorizeGlobalFetch`, and that absence is the test device: with the
 * global untouched, the only credential that can reach the API is one the code
 * under test presents itself.
 */
async function bootUnpatched(
  t: TestHook,
): Promise<{ baseUrl: string; token: string }> {
  const readiness = await bootControlPlane(t);
  assert.ok(
    readiness.bootstrapToken !== null && readiness.bootstrapToken !== "",
    "each test boots against a database that never existed, so startup always mints and prints a token",
  );
  return { baseUrl: readiness.url, token: readiness.bootstrapToken };
}

test("t147 — with no token, the dispatch is refused 401 on its very first call", async (t) => {
  const { ControlPlaneClientError } = await loadModule<typeof ClientModule>(
    "src/controller/control-plane-client.ts",
  );
  const { createClaudeCodeDispatch } =
    await loadModule<typeof DispatchModule>(DISPATCH_MODULE);

  const { baseUrl, token } = await bootUnpatched(t);

  const workDir = mkdtempSync(
    path.join(tmpdir(), "cartografo-t147-anonymous-workdir-"),
  );
  const record = path.join(workDir, "dispatch-without-token.json");
  t.after(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  const work = await api<Work>(
    baseUrl,
    "POST",
    "/v1/jobs",
    {
      title: "ticket despachada contra um control plane autenticado",
      entry_node_id: "implementar",
      execution_id: 147,
    },
    201,
    token,
  );

  // Everything a working dispatch gets, minus the credential.
  const dispatch = createClaudeCodeDispatch({
    urlBase: baseUrl,
    engines: claudeOnly(fakeAdapter()),
    worktrees: fakeWorktrees(workDir),
    timeoutSeconds: 60,
    envOverrides: {
      FAKE_ENGINE_RECORD: record,
      FAKE_ENGINE_LINES: linesWithoutBlock(),
    },
  });

  await assert.rejects(
    async () => dispatch(work.id),
    (error: unknown) => {
      assert.ok(
        error instanceof ControlPlaneClientError,
        `expected the control plane's own refusal, got: ${String(error)}`,
      );
      assert.equal(error.status, 401);
      assert.equal(
        error.message,
        `GET /v1/jobs/${work.id} answered 401`,
        "the read that opens a dispatch is where it dies: nothing after it ever runs",
      );
      return true;
    },
  );

  // Which is to say: no engine was started and no telemetry was written. A
  // dispatch that cannot read the work does not half-happen.
  assert.ok(
    !existsSync(record),
    "the engine process must never have been spawned",
  );
  const sessions = await api<{ sessions: Session[] }>(
    baseUrl,
    "GET",
    "/v1/sessions?execution_id=147",
    undefined,
    200,
    token,
  );
  assert.equal(sessions.sessions.length, 0);
});

test("t147 — with a token, the dispatch crosses every route it uses", async (t) => {
  const { createClaudeCodeDispatch } =
    await loadModule<typeof DispatchModule>(DISPATCH_MODULE);

  const { baseUrl, token } = await bootUnpatched(t);

  const workDir = mkdtempSync(
    path.join(tmpdir(), "cartografo-t147-authorized-workdir-"),
  );
  const record = path.join(workDir, "dispatch-with-token.json");
  t.after(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  const work = await api<Work>(
    baseUrl,
    "POST",
    "/v1/jobs",
    {
      title: "job dispatched with a credential",
      entry_node_id: "implementar",
      execution_id: 147,
    },
    201,
    token,
  );

  // The operator token, which is what production has to pass here: none of the
  // seven routes this dispatch touches is on the runner surface t143 opened
  // (`packages/core/src/auth.ts`), so a pairing token would be refused 403.
  const dispatch = createClaudeCodeDispatch({
    urlBase: baseUrl,
    engines: claudeOnly(fakeAdapter()),
    worktrees: fakeWorktrees(workDir),
    timeoutSeconds: 60,
    token,
    permissions: { filesystem: { write: ["**"] }, network: { allowed: false } },
    envOverrides: {
      FAKE_ENGINE_RECORD: record,
      FAKE_ENGINE_LINES: linesWithDenialAndBlock(),
    },
  });

  // Resolving is already most of the proof: a refusal on ANY of the seven
  // routes rejects — the reads and the two writes at once, and the denial
  // report by way of the failure the dispatch re-throws at the very end.
  await dispatch(work.id);

  const sessions = await api<{ sessions: Session[] }>(
    baseUrl,
    "GET",
    "/v1/sessions?execution_id=147",
    undefined,
    200,
    token,
  );
  assert.equal(
    sessions.sessions.length,
    1,
    "the session was opened through POST /v1/sessions",
  );
  assert.equal(
    sessions.sessions[0].status,
    "completed",
    "and closed through PATCH /v1/sessions/:id/finish",
  );

  const questions = await api<{ input_requests: Question[] }>(
    baseUrl,
    "GET",
    "/v1/input-requests",
    undefined,
    200,
    token,
  );
  assert.equal(
    questions.input_requests.length,
    1,
    "the question reached POST /v1/input-requests",
  );
  assert.equal(questions.input_requests[0].question, ESCALATION.question);

  // The execution stream and not the work timeline: a denial is recorded
  // against the session and its payload carries no `job_id`, so the work's
  // own timeline structurally cannot show it — the same contract the t106 test
  // above records for `session.finished`.
  const timeline = await api<{ events: Event[] }>(
    baseUrl,
    "GET",
    "/v1/executions/147/events",
    undefined,
    200,
    token,
  );
  assert.ok(
    timeline.events.some((event) => event.type === "session.permission_denied"),
    "the denial reached POST /v1/sessions/:id/permission-denials",
  );
});

// --- t141: per-node engine routing ------------------------------------------

/** A node's contract, in the smallest shape the schema and soundness accept. */
function contract(): Record<string, unknown> {
  return {
    input_schema: { type: "object" },
    output_schema: { type: "object" },
    checks: [
      {
        type: "deterministic",
        command: "test -s saida.md",
        description: "The output exists.",
      },
    ],
  };
}

/**
 * A `work` node, with `engine` only when the routing test declares one.
 *
 * The `skill_ref` points at the fixture manifest this file registers, and since
 * t161 that is not decoration: a dispatch that resolves a node now resolves its
 * skill too, and refuses to open a session for one the registry does not carry
 * or whose pin does not match. The placeholder this used to carry
 * (`cartografo/fazer`, a zero hash) could never have been registered at all —
 * the registry's ids are kebab-case, with no slash.
 */
function node(id: string, engine?: string): Record<string, unknown> {
  return {
    id,
    role: "desenvolvedor",
    node_type: "work",
    description: `Node ${id} of the per-node routing proof.`,
    skill_ref: skillPin(WORK_SKILL),
    contract: contract(),
    ...(engine === undefined ? {} : { engine }),
  };
}

/**
 * A registrable two-node graph: the first node says nothing about an engine, the
 * second declares one. It is the smallest document that can tell a default from
 * a route.
 */
function twoEngineGraph(
  className: string,
  engine: string | undefined,
): Record<string, unknown> {
  return {
    problem_class: className,
    lineage: { type: "base" },
    metadata: {
      name: "Per-node routing proof",
      description:
        "Two work nodes on one edge, one of them declaring an engine.",
      schema_version: "1.0.0",
      created_at: "2026-08-15",
      source: "fixture of t141",
    },
    nodes: [node("implementar"), node("revisar", engine)],
    edges: [{ from: "implementar", to: "revisar", condition: "sempre" }],
    initial_node: "implementar",
    final_nodes: ["revisar"],
    // `pedido` is what `do-crossing` requires at the top of `input`,
    // and a class field is exactly how the projection publishes such a scalar
    // (t168, t253). Declared since t278, which refuses at import a node whose
    // pinned skill requires a key the class never declared.
    custom_fields: [{ name: "pedido", type: "string", required_at: null }],
  };
}

/** The `codex` adapter, pointed at the fake engine through its own argv seam. */
function fakeCodexAdapter(): CodexAdapter {
  return new CodexAdapter({
    commandBuilder: (spec) => ({
      command: process.execPath,
      args: [FAKE_ENGINE, ...buildCodexCommand(spec).args],
    }),
    graceMs: 300,
  });
}

/** Registers the graph and returns the version id a job can point at. */
async function registerGraph(
  baseUrl: string,
  token: string,
  document: Record<string, unknown>,
): Promise<string> {
  // Every pin has to resolve or the version is stored `unchecked`, and since
  // t283 no job may cite one of those. A node whose real manifest this suite
  // already registered is left alone by `resolvePins`; the rest get a stand-in,
  // which is all the contract gate needs to have an answer.
  await resolvePins(baseUrl, token, document);

  const registered = await api<{ graph_version: { id: string } }>(
    baseUrl,
    "POST",
    "/v1/graphs",
    document,
    201,
    token,
  );
  return registered.graph_version.id;
}

/** Sorts keys recursively — the canonicalization the version hash is defined over. */
function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (typeof value === "object" && value !== null) {
    const source = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) sorted[key] = canonicalValue(source[key]);
    return sorted;
  }
  return value;
}

/**
 * The id a document WILL get, computed here instead of asked for.
 *
 * Reimplemented rather than imported from `packages/core/src/domain/hash.ts`,
 * the same call the factory-bundle tests make about the manifest hash: a test
 * that asks the implementation what the right answer is proves only that the
 * implementation agrees with itself. {@link jobBeforeVersion} asserts the two
 * agree anyway, which is what keeps this copy honest.
 */
function snapshotHash(document: unknown): string {
  const digest = createHash("sha256")
    .update(JSON.stringify(canonicalValue(document)), "utf8")
    .digest("hex");
  return `sha256:${digest}`;
}

/**
 * Creates a job on a version the control plane would refuse work against, in
 * the one order that is still legal (t283).
 *
 * Since t283 `POST /v1/jobs` answers `409` for a `graph_version_id` that
 * RESOLVES to a version whose contracts were never checked — which is exactly
 * what a graph pinning a skill nobody registered produces. The cases below need
 * such a job anyway: what they prove is that the RUNNER blocks instead of
 * opening a session, and that guard is the last line of defence for a job whose
 * version arrived after it did (an import, a job created against another
 * control plane's id).
 *
 * So the job is created while the version is still absent — the "loose text"
 * case the control plane deliberately leaves ungated — and the graph is
 * registered right after.
 */
async function jobBeforeVersion(
  baseUrl: string,
  token: string,
  document: Record<string, unknown>,
  body: Record<string, unknown>,
): Promise<Work> {
  const versionId = snapshotHash(document);

  const job = await api<Work>(
    baseUrl,
    "POST",
    "/v1/jobs",
    { ...body, graph_version_id: versionId },
    201,
    token,
  );

  const registered = await api<{ graph_version: { id: string } }>(
    baseUrl,
    "POST",
    "/v1/graphs",
    document,
    201,
    token,
  );
  assert.equal(
    registered.graph_version.id,
    versionId,
    "the hash computed here has to be the one the control plane wrote",
  );

  return job;
}

/** The two skill manifests this file registers, read from disk. */
const WORK_SKILL = "skill-do-crossing.json";
const GATE_SKILL = "skill-check-crossing.json";

/** A registered skill, in the recut these tests read. */
interface RegisteredSkill {
  id: string;
  version: string;
  hash: string;
  role: string;
  description: string;
  instructions: string;
  checks: Record<string, unknown>[];
  permissions: Record<string, unknown>;
}

/** Reads one of the committed manifest fixtures. */
function manifest(file: string): Record<string, unknown> {
  return JSON.parse(
    readFileSync(path.join(PACKAGE_ROOT, "test", "fixtures", file), "utf8"),
  ) as Record<string, unknown>;
}

/**
 * The `skill_ref` a graph node carries for one of the fixture manifests.
 *
 * Taken from the manifest itself, never typed by hand: the pin is the whole
 * point, and a hash copied by eye into a fixture is a test that would pass while
 * the mismatch refusal was broken.
 */
function skillPin(file: string): Record<string, unknown> {
  const document = manifest(file);
  return {
    id: document.id,
    version: document.version,
    hash: document.hash,
  };
}

/** Registers a manifest fixture in the skill registry (idempotent per plane). */
async function registerSkill(
  baseUrl: string,
  token: string,
  file: string,
): Promise<RegisteredSkill> {
  return await api<RegisteredSkill>(
    baseUrl,
    "POST",
    "/v1/skills",
    manifest(file),
    201,
    token,
  );
}

/**
 * The three routing acceptance tests share ONE control plane, on purpose.
 *
 * Booting a real server per test is what the rest of this file does, and at
 * three more boots it stopped being free: the extra parallel load made the
 * conformance kit's C4 — which sleeps a fixed settle before reading the fake
 * engine's sidecar — miss its window and fail in a file this ticket never
 * touched. One boot for three tests keeps the suite's cost where it was.
 *
 * Nothing is shared BETWEEN the subtests except the server: each registers its
 * own graph class, creates its own work under its own `execucao_id`, and
 * queries back only its own.
 */
test("t141 — the engine is resolved from the node the work is standing on", async (parent) => {
  const { baseUrl, token } = await bootUnpatched(parent);

  // Registered once for the three subtests: since t161 a node with a skill the
  // registry never heard of does not dispatch at all, so the routing proof
  // needs a real registration underneath it.
  await registerSkill(baseUrl, token, WORK_SKILL);

  await parent.test(
    'AT3 — a node declaring engine "codex" is dispatched through the codex route',
    async (t) => {
      const { createClaudeCodeDispatch } =
        await loadModule<typeof DispatchModule>(DISPATCH_MODULE);
      const { decodeCodexSessionText } =
        await loadModule<typeof SessionTextModule>(SESSION_TEXT_MODULE);

      const workDir = mkdtempSync(
        path.join(tmpdir(), "cartografo-t141-codex-workdir-"),
      );
      const claudeRecord = path.join(workDir, "never-dispatched.json");
      const codexRecord = path.join(workDir, "dispatch-codex.json");
      t.after(() => {
        rmSync(workDir, { recursive: true, force: true });
      });

      const versionId = await registerGraph(
        baseUrl,
        token,
        twoEngineGraph("routing-by-node-at3", "codex"),
      );

      // The work is created ON the node that declares the engine: the dispatch
      // resolves the CURRENT node, not the entry one.
      const work = await api<Work>(
        baseUrl,
        "POST",
        "/v1/jobs",
        {
          title: "a ticket whose node declares codex",
          entry_node_id: "revisar",
          execution_id: 141,
          graph_version_id: versionId,
        },
        201,
        token,
      );

      const dispatch = createClaudeCodeDispatch({
        urlBase: baseUrl,
        token,
        engines: {
          "claude-code": {
            adapter: fakeAdapter(),
            decodeSessionText: decodeClaudeCodeSessionText,
          },
          codex: {
            adapter: fakeCodexAdapter(),
            decodeSessionText: decodeCodexSessionText,
          },
        },
        worktrees: fakeWorktrees(workDir),
        timeoutSeconds: 60,
        envOverrides: {
          FAKE_ENGINE_RECORD: codexRecord,
          FAKE_ENGINE_LINES: linesWithoutBlock(),
        },
      });

      await dispatch(work.id);

      const sessions = await api<{ sessions: Session[] }>(
        baseUrl,
        "GET",
        "/v1/sessions?execution_id=141",
        undefined,
        200,
        token,
      );
      assert.equal(sessions.sessions.length, 1);
      assert.equal(
        sessions.sessions[0].engine,
        "codex",
        "the engine the node declared is the engine the telemetry records",
      );
      assert.equal(sessions.sessions[0].node_id, "revisar");

      // ...and the route that ran is the codex one, by the only channel that
      // proves it: the argv the fake engine received.
      assert.ok(
        existsSync(codexRecord),
        "the codex route never started a session",
      );
      assert.ok(
        !existsSync(claudeRecord),
        "the default route must not have run",
      );
      const received = JSON.parse(
        readFileSync(codexRecord, "utf8"),
      ) as FakeRecord;
      assert.ok(
        received.argv.includes("exec") &&
          received.argv.includes("--skip-git-repo-check"),
        `the argv is the one codex's own command builder produces:\n${received.argv.join(" ")}`,
      );
    },
  );

  await parent.test(
    "AT4 — with no graph version, and with a node that declares nothing, the default runs",
    async (t) => {
      const { createClaudeCodeDispatch, DEFAULT_ENGINE } =
        await loadModule<typeof DispatchModule>(DISPATCH_MODULE);

      const workDir = mkdtempSync(
        path.join(tmpdir(), "cartografo-t141-default-workdir-"),
      );
      t.after(() => {
        rmSync(workDir, { recursive: true, force: true });
      });

      assert.equal(
        DEFAULT_ENGINE,
        "claude-code",
        "the default is named, never silently implied",
      );

      const engines = {
        [DEFAULT_ENGINE]: {
          adapter: fakeAdapter(),
          decodeSessionText: decodeClaudeCodeSessionText,
        },
      };

      // --- 1. no `graph_version_id` at all: today's behaviour, byte for byte ------
      const bare = await api<Work>(
        baseUrl,
        "POST",
        "/v1/jobs",
        {
          title: "a ticket with no graph",
          entry_node_id: "implementar",
          execution_id: 1410,
        },
        201,
        token,
      );

      await createClaudeCodeDispatch({
        urlBase: baseUrl,
        token,
        engines,
        worktrees: fakeWorktrees(workDir),
        timeoutSeconds: 60,
        envOverrides: {
          FAKE_ENGINE_RECORD: path.join(workDir, "no-graph.json"),
          FAKE_ENGINE_LINES: linesWithoutBlock(),
        },
      })(bare.id);

      // --- 2. a graph whose current node declares no engine ---------------------
      const versionId = await registerGraph(
        baseUrl,
        token,
        twoEngineGraph("routing-by-node-at4", undefined),
      );
      const onGraph = await api<Work>(
        baseUrl,
        "POST",
        "/v1/jobs",
        {
          title: "a ticket whose node declares no engine",
          entry_node_id: "implementar",
          execution_id: 1411,
          graph_version_id: versionId,
        },
        201,
        token,
      );

      await createClaudeCodeDispatch({
        urlBase: baseUrl,
        token,
        engines,
        worktrees: fakeWorktrees(workDir),
        timeoutSeconds: 60,
        envOverrides: {
          FAKE_ENGINE_RECORD: path.join(workDir, "node-without-engine.json"),
          FAKE_ENGINE_LINES: linesWithoutBlock(),
        },
      })(onGraph.id);

      for (const executionId of [1410, 1411]) {
        const sessions = await api<{ sessions: Session[] }>(
          baseUrl,
          "GET",
          `/v1/sessions?execution_id=${executionId}`,
          undefined,
          200,
          token,
        );
        assert.equal(
          sessions.sessions.length,
          1,
          `execution ${executionId} dispatched exactly once`,
        );
        assert.equal(
          sessions.sessions[0].engine,
          DEFAULT_ENGINE,
          `execution ${executionId} must fall back to the default engine`,
        );
        assert.equal(sessions.sessions[0].status, "completed");
      }
    },
  );

  await parent.test(
    "AT5 — a node declaring an engine nobody registered blocks the work before any session opens",
    async (t) => {
      const { createClaudeCodeDispatch } =
        await loadModule<typeof DispatchModule>(DISPATCH_MODULE);

      const workDir = mkdtempSync(
        path.join(tmpdir(), "cartografo-t141-unknown-workdir-"),
      );
      const record = path.join(workDir, "never-dispatched.json");
      t.after(() => {
        rmSync(workDir, { recursive: true, force: true });
      });

      const versionId = await registerGraph(
        baseUrl,
        token,
        twoEngineGraph("routing-by-node-at5", "gemini"),
      );
      const work = await api<Work>(
        baseUrl,
        "POST",
        "/v1/jobs",
        {
          title: "a ticket whose node asks for an engine nobody registered",
          entry_node_id: "revisar",
          execution_id: 1412,
          graph_version_id: versionId,
        },
        201,
        token,
      );

      // A spy that counts, so "before any session opens" is a measured claim and
      // not an inference from the absence of a row. Since t252 it keeps the
      // bodies too: what the work gets blocked WITH is the whole of what a
      // person sees in the inbox.
      const posts: { route: string; body: unknown }[] = [];
      const doFetch: typeof fetch = async (input, init) => {
        if ((init?.method ?? "GET") === "POST")
          posts.push({
            route: String(input).slice(baseUrl.length),
            body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
          });
        return fetch(input, init);
      };

      const dispatch = createClaudeCodeDispatch({
        urlBase: baseUrl,
        token,
        doFetch,
        engines: {
          "claude-code": {
            adapter: fakeAdapter(),
            decodeSessionText: decodeClaudeCodeSessionText,
          },
        },
        worktrees: fakeWorktrees(workDir),
        timeoutSeconds: 60,
        envOverrides: {
          FAKE_ENGINE_RECORD: record,
          FAKE_ENGINE_LINES: linesWithoutBlock(),
        },
      });

      // It RESOLVES since t252, and that is the whole ticket: an engine with no
      // route reproduces identically on every retry, so throwing it put the same
      // job back at the head of the same queue every two seconds, forever, with
      // nothing a human could see.
      const outcome = await dispatch(work.id);
      if (!outcome.blocked) {
        assert.fail("a deterministic pre-session failure resolves blocked, it never throws");
      }
      assert.ok(
        outcome.reason.includes("gemini") && outcome.reason.includes("revisar"),
        `the reason has to name the engine and the node, and it reads: ${outcome.reason}`,
      );

      const blocks = posts.filter((post) =>
        post.route.endsWith(`/v1/jobs/${work.id}/blocks`),
      );
      assert.equal(blocks.length, 1, "exactly one block is posted, by exactly one owner");
      assert.equal(
        (blocks[0].body as { reason: string }).reason,
        outcome.reason,
        "what the work is blocked with is what the dispatch reported back",
      );

      // Never a silent fallback: a session recorded against another engine would
      // make the telemetry lie about what actually ran.
      assert.deepEqual(
        posts.filter((post) => post.route === "/v1/sessions"),
        [],
        "POST /v1/sessions must never be reached for an engine that has no route",
      );
      assert.ok(!existsSync(record), "no engine process may have been spawned");

      const sessions = await api<{ sessions: Session[] }>(
        baseUrl,
        "GET",
        "/v1/sessions?execution_id=1412",
        undefined,
        200,
        token,
      );
      assert.equal(sessions.sessions.length, 0);

      // And this is what turns "forever" into "once": `GET /v1/jobs` filters
      // `blocked === false`, so the job simply stops being a candidate.
      const after = await api<Work>(
        baseUrl,
        "GET",
        `/v1/jobs/${work.id}`,
        undefined,
        200,
        token,
      );
      assert.equal(after.blocked, true);
      assert.equal(after.block_reason, outcome.reason);
    },
  );
});

// --- t148: a control-plane call that fails must not leak the session --------

/**
 * `true` while the pid exists; `EPERM` counts as alive (it exists, and is not
 * ours to signal).
 *
 * A local copy of what `src/engine/conformance-kit.ts:163-180` already does.
 * The kit does not export it, and one caller outside the kit is not yet the two
 * consumers this project asks for before it moves anything into a shared
 * surface — when the second one shows up, this is the pair to extract.
 */
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Polls until the pid is gone, and fails the test if it never is. */
async function requireProcessDead(
  pid: number,
  label: string,
  deadlineMs = 5_000,
): Promise<void> {
  const limit = Date.now() + deadlineMs;
  while (Date.now() < limit) {
    if (!isProcessAlive(pid)) return;
    await delay(25);
  }
  assert.fail(
    `${label}: process ${pid} was still alive ${deadlineMs}ms after the dispatch settled (leaked session)`,
  );
}

/**
 * SIGKILLs whatever is left of an engine process, group first.
 *
 * The cleanup half of the acceptance criteria: whichever way these two tests
 * end — green, red or thrown — no fake engine of theirs may outlive them. The
 * engine comes up `detached`, so the group is the honest target and the direct
 * pid is only the fallback.
 */
function killIfAlive(pid: number): void {
  if (!isProcessAlive(pid)) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* it died between the check and the signal; nothing to do */
    }
  }
}

/**
 * Waits for the fake engine's sidecar and reads it.
 *
 * `startSession` resolves on the process's `spawn` event, which happens long
 * before the fake engine has run a line of its own — so "the engine is up" and
 * "the engine has recorded itself" are two different instants, and only the
 * second one has a pid in it.
 */
async function waitForRecord(
  recordPath: string,
  deadlineMs = DEADLINE_MS,
): Promise<FakeRecord> {
  const limit = Date.now() + deadlineMs;
  while (Date.now() < limit) {
    if (existsSync(recordPath)) {
      try {
        return JSON.parse(readFileSync(recordPath, "utf8")) as FakeRecord;
      } catch {
        /* caught the file mid-write; read it again on the next turn */
      }
    }
    await delay(25);
  }
  throw new Error(
    `the fake engine never recorded itself at ${recordPath} within ${deadlineMs}ms`,
  );
}

/** The body a control plane that fell over would send back. */
function serverError(): Response {
  return new Response(JSON.stringify({ erro: "o control plane caiu" }), {
    status: 500,
    headers: { "content-type": "application/json" },
  });
}

test("t148 — POST /v1/sessions fails after the engine started: the session is cancelled, not leaked", async (t) => {
  const { ControlPlaneClientError } = await loadModule<typeof ClientModule>(
    "src/controller/control-plane-client.ts",
  );
  const { createClaudeCodeDispatch } =
    await loadModule<typeof DispatchModule>(DISPATCH_MODULE);

  const { baseUrl, token } = await bootUnpatched(t);

  const workDir = mkdtempSync(path.join(tmpdir(), "cartografo-t148-leak-"));
  const recordPath = path.join(workDir, "dispatch-that-leaked.json");
  let enginePid: number | null = null;
  t.after(() => {
    if (enginePid !== null) killIfAlive(enginePid);
    rmSync(workDir, { recursive: true, force: true });
  });

  const work = await api<Work>(
    baseUrl,
    "POST",
    "/v1/jobs",
    {
      title: "a ticket whose POST /v1/sessions fails with the engine already up",
      entry_node_id: "implementar",
      execution_id: 148,
    },
    201,
    token,
  );

  // Everything reaches the real control plane except the one call this test is
  // about, which never gets there: it fails outright, the way a 500 or a
  // dropped connection fails.
  //
  // Waiting for the sidecar before answering is what makes the race a
  // certainty instead of a coincidence — the failure has to land while the
  // engine process is provably up and writing in `workingDir`.
  const doFetch: typeof fetch = async (input, init) => {
    const target = String(input);
    if ((init?.method ?? "GET") === "POST" && target.endsWith("/v1/sessions")) {
      enginePid = (await waitForRecord(recordPath)).pid;
      return serverError();
    }
    return fetch(input, init);
  };

  const worktrees = fakeWorktrees(workDir);
  const dispatch = createClaudeCodeDispatch({
    urlBase: baseUrl,
    token,
    doFetch,
    engines: claudeOnly(fakeAdapter()),
    worktrees,
    timeoutSeconds: 60,
    envOverrides: {
      FAKE_ENGINE_RECORD: recordPath,
      // The session never ends on its own: if it dies, somebody killed it, and
      // this test is about who.
      FAKE_ENGINE_HANG: "1",
      FAKE_ENGINE_LINES: linesWithoutBlock(),
    },
  });

  await assert.rejects(
    async () => dispatch(work.id),
    (error: unknown) => {
      assert.ok(
        error instanceof ControlPlaneClientError,
        `the original failure must be what propagates, got: ${String(error)}`,
      );
      assert.equal(error.status, 500);
      assert.equal(
        error.message,
        "POST /v1/sessions answered 500",
        "cancelling the session may not replace the error that caused it",
      );
      return true;
    },
  );

  // The controller's `finally` has already given the lease back by now, so the
  // work is a candidate again: an engine still alive in this working dir is a
  // second session about to be dispatched on top of the first.
  assert.ok(
    enginePid !== null,
    "the fake engine must have recorded itself before the call failed",
  );
  await requireProcessDead(enginePid, "t148 (engine process)");

  // ...and nothing was left half-open on the other side either.
  const sessions = await api<{ sessions: Session[] }>(
    baseUrl,
    "GET",
    "/v1/sessions?execution_id=148",
    undefined,
    200,
    token,
  );
  assert.equal(
    sessions.sessions.length,
    0,
    "the call that failed is the one that would have created the row",
  );

  // t160, AT10 — the other half of FR8, on the one exit path only this test
  // reaches: a failure with the session already open. Nothing about this
  // dispatch is `completed`, so the tree is kept, and it is kept exactly once.
  assert.deepEqual(
    worktrees.releases.map((release) => release.keep),
    [true],
    "a dispatch that died with the engine up has to release its worktree once, keeping it for diagnosis",
  );
});

test("t148 — the finish PATCH fails after the session ended: the escalation question is still posted", async (t) => {
  const { createClaudeCodeDispatch } =
    await loadModule<typeof DispatchModule>(DISPATCH_MODULE);

  const { baseUrl, token } = await bootUnpatched(t);

  const workDir = mkdtempSync(path.join(tmpdir(), "cartografo-t148-finish-"));
  const recordPath = path.join(workDir, "dispatch-without-close.json");
  t.after(() => {
    if (existsSync(recordPath)) {
      const { pid } = JSON.parse(
        readFileSync(recordPath, "utf8"),
      ) as FakeRecord;
      killIfAlive(pid);
    }
    rmSync(workDir, { recursive: true, force: true });
  });

  const work = await api<Work>(
    baseUrl,
    "POST",
    "/v1/jobs",
    {
      title: "a ticket that asks and whose session close fails",
      entry_node_id: "implementar",
      execution_id: 1481,
    },
    201,
    token,
  );

  // Only the finish PATCH fails. The session itself ended `completed` with a
  // block in its output, so the question is real, parsed and owed to a human.
  const doFetch: typeof fetch = async (input, init) => {
    const target = String(input);
    if (
      (init?.method ?? "GET") === "PATCH" &&
      /\/v1\/sessions\/\d+\/finish$/.test(target)
    ) {
      return serverError();
    }
    return fetch(input, init);
  };

  const dispatch = createClaudeCodeDispatch({
    urlBase: baseUrl,
    token,
    doFetch,
    engines: claudeOnly(fakeAdapter()),
    worktrees: fakeWorktrees(workDir),
    timeoutSeconds: 60,
    envOverrides: {
      FAKE_ENGINE_RECORD: recordPath,
      FAKE_ENGINE_LINES: linesWithBlock(),
    },
  });

  // Failing is right — the runner owes the control plane a write it could not
  // make. Failing BEFORE asking is not: "asking is not failing" is the whole
  // invariant, and a question dropped here is a human who is never called.
  await assert.rejects(async () => dispatch(work.id));

  const questions = await api<{ input_requests: Question[] }>(
    baseUrl,
    "GET",
    "/v1/input-requests",
    undefined,
    200,
    token,
  );
  assert.equal(
    questions.input_requests.length,
    1,
    "the question the session asked has to reach POST /v1/input-requests anyway",
  );
  const question = questions.input_requests[0];
  assert.equal(question.job_id, work.id);
  assert.equal(question.question, ESCALATION.question);
  assert.equal(question.context, ESCALATION.context);
  assert.deepEqual(question.options, ESCALATION.options);
  assert.equal(question.recommendation, ESCALATION.recommendation);
  assert.equal(question.default_answer, ESCALATION.default);
});

// --- t160: one worktree per session -----------------------------------------

/**
 * An adapter that ends the session with the terminal status the test asked for.
 *
 * A stub and not the fake engine, for one case only the interface can produce:
 * `cancelled` never comes out of a fake engine this dispatch drives — the
 * dispatch cancels exactly once, on a path where it never awaits the outcome
 * (t148). AT10's claim is about the dispatch's bookkeeping per outcome status,
 * so the honest fixture is the status itself, delivered through the listener the
 * interface defines.
 *
 * It prints {@link CROSSING_NOTE_LINES} before it ends, for the reason that
 * fixture records: AT10's cases stand on `implementar`, whose pinned skill
 * requires an output, and since t333 a session that reports nothing there is
 * refused — which would stop the work on a block about the report and hide the
 * bookkeeping this test is measuring. The lines cost the stub nothing: the two
 * outcomes it exists to produce are the terminal status and the tree.
 *
 * @param status What `onFinished` reports.
 * @returns The adapter, with the rest of the interface answering trivially.
 */
function stubAdapter(status: SessionStatus): EngineAdapter {
  return {
    engineName: "claude-code",
    startSession: (_spec, listener) => {
      // On the next turn of the loop, never inside `startSession`: the dispatch
      // is entitled to have its handle before the outcome lands.
      queueMicrotask(() => {
        for (const line of CROSSING_NOTE_LINES) listener.onOutput(line);
        listener.onFinished(status, status === "completed" ? 0 : 1);
      });
      return Promise.resolve("stub-session");
    },
    getStatus: () => Promise.resolve(status),
    cancel: () => Promise.resolve(),
    capabilities: () => ({}),
    verifyCli: () =>
      Promise.resolve({ available: true, version: "stub", authenticated: true }),
  };
}

test("t160 AT8 — the session runs in the directory the worktree manager handed out", async (t) => {
  const { createClaudeCodeDispatch } =
    await loadModule<typeof DispatchModule>(DISPATCH_MODULE);

  const { baseUrl, token } = await bootUnpatched(t);

  const workDir = mkdtempSync(path.join(tmpdir(), "cartografo-t160-at8-"));
  // The path the manager hands out is NOT the directory the test happens to
  // own: with the static option gone, the only way the engine can end up here
  // is through `acquire` (FR6, FR7).
  const worktreePath = path.join(workDir, "worktree-of-the-session");
  const record = path.join(workDir, "dispatch-in-worktree.json");
  t.after(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  const work = await api<Work>(
    baseUrl,
    "POST",
    "/v1/jobs",
    {
      title: "a ticket that runs in the worktree the runner created",
      entry_node_id: "implementar",
      execution_id: 160,
    },
    201,
    token,
  );

  const worktrees = fakeWorktrees(worktreePath);
  const dispatch = createClaudeCodeDispatch({
    urlBase: baseUrl,
    token,
    engines: claudeOnly(fakeAdapter()),
    worktrees,
    timeoutSeconds: 60,
    envOverrides: {
      FAKE_ENGINE_RECORD: record,
      FAKE_ENGINE_LINES: linesWithoutBlock(),
    },
  });

  await dispatch(work.id);

  assert.deepEqual(
    worktrees.acquisitions,
    [work.id],
    "the worktree is acquired once, for the job being dispatched",
  );

  // The only channel that proves it: where the engine PROCESS actually ran.
  // `realpathSync` because macOS hands out `/var/folders/...` temp dirs that the
  // child reports as `/private/var/folders/...`.
  const received = JSON.parse(readFileSync(record, "utf8")) as FakeRecord;
  assert.equal(
    received.cwd,
    realpathSync(worktreePath),
    "the engine ran somewhere other than the worktree it was given",
  );

  const sessions = await api<{ sessions: Session[] }>(
    baseUrl,
    "GET",
    "/v1/sessions?execution_id=160",
    undefined,
    200,
    token,
  );
  assert.equal(sessions.sessions.length, 1);
  assert.equal(
    sessions.sessions[0].working_dir,
    worktreePath,
    "the telemetry has to record the directory the session really had",
  );
});

test("t160 AT9 — a worktree that cannot be created blocks the dispatch before any session opens", async (t) => {
  const { createClaudeCodeDispatch } =
    await loadModule<typeof DispatchModule>(DISPATCH_MODULE);

  const { baseUrl, token } = await bootUnpatched(t);

  const work = await api<Work>(
    baseUrl,
    "POST",
    "/v1/jobs",
    {
      title: "a ticket whose worktree could not be created",
      entry_node_id: "implementar",
      execution_id: 1601,
    },
    201,
    token,
  );

  const failure = new Error("git worktree add exited 128");
  const releases: unknown[] = [];
  const worktrees: WorktreeModule.WorktreeManager = {
    acquire: () => Promise.reject(failure),
    release: (worktree, outcome) => {
      releases.push({ worktree, outcome });
      return Promise.resolve({ kept: outcome.keep });
    },
  };

  // A counting adapter, so "no session opened" is measured at the interface and
  // not inferred from the absence of a row.
  const real = fakeAdapter();
  let starts = 0;
  const counting: EngineAdapter = {
    engineName: real.engineName,
    startSession: (spec, listener) => {
      starts += 1;
      return real.startSession(spec, listener);
    },
    getStatus: (id) => real.getStatus(id),
    cancel: (id, status) => real.cancel(id, status),
    capabilities: () => real.capabilities(),
    verifyCli: () => real.verifyCli(),
  };

  const posts: string[] = [];
  const doFetch: typeof fetch = async (input, init) => {
    if ((init?.method ?? "GET") === "POST")
      posts.push(String(input).slice(baseUrl.length));
    return fetch(input, init);
  };

  const dispatch = createClaudeCodeDispatch({
    urlBase: baseUrl,
    token,
    doFetch,
    engines: {
      "claude-code": {
        adapter: counting,
        decodeSessionText: decodeClaudeCodeSessionText,
      },
    },
    worktrees,
    timeoutSeconds: 60,
  });

  await assert.rejects(
    async () => dispatch(work.id),
    (error: unknown) => {
      assert.equal(
        error,
        failure,
        `the manager's own error is what a human has to read, got: ${String(error)}`,
      );
      return true;
    },
  );

  assert.equal(
    starts,
    0,
    "a session was opened without an isolated directory to open it in",
  );
  assert.deepEqual(
    posts.filter((route) => route === "/v1/sessions"),
    [],
    "POST /v1/sessions must never be reached when there is no worktree",
  );
  assert.deepEqual(
    releases,
    [],
    "nothing was acquired, so there is nothing to release",
  );

  const sessions = await api<{ sessions: Session[] }>(
    baseUrl,
    "GET",
    "/v1/sessions?execution_id=1601",
    undefined,
    200,
    token,
  );
  assert.equal(sessions.sessions.length, 0);
});

/**
 * AT10 — what happens to the tree, and what the work does next.
 *
 * Five outcomes through one control plane, for the reason the t141 block above
 * records: booting a real server per subtest is not free, and nothing is shared
 * between them except the server.
 *
 * Every job stands on a REAL graph version since t207-B, and that is not
 * decoration: the fifth row's whole claim is that the advance does not happen,
 * and a graph-less job never advances anyway — the assertion would have been
 * vacuous. With the graph in place the first row proves the ordinary traversal
 * still runs, and the fifth proves the new guard stops it.
 *
 * The fifth path of FR8 — a control-plane failure with the session already open
 * — lives in the t148 test above, which is the one that produces it.
 */
test("t160 AT10 — the outcome decides whether the worktree is kept", async (parent) => {
  const { createClaudeCodeDispatch, DispatchError } =
    await loadModule<typeof DispatchModule>(DISPATCH_MODULE);

  const { baseUrl, token } = await bootUnpatched(parent);

  // A node with a skill the registry never heard of does not dispatch at all
  // since t161, so the graph these jobs stand on needs a real registration
  // underneath it.
  await registerSkill(baseUrl, token, WORK_SKILL);
  const versionId = await registerGraph(
    baseUrl,
    token,
    traversalGraph("travessia-t160-at10"),
  );

  const cases = [
    // `asked` is the `keep` the dispatch passes — `false` for `completed` and,
    // since t1541, for `timed_out`; `true` for the rest. `kept` is what the
    // manager answers, and the two only differ on a dirty tree asked to go.
    {
      status: "completed",
      dirty: false,
      asked: false,
      kept: false,
      blocked: false,
      node: "conferir",
    },
    {
      status: "failed",
      dirty: false,
      asked: true,
      kept: true,
      blocked: false,
      node: "implementar",
    },
    {
      status: "timed_out",
      dirty: false,
      asked: false,
      kept: false,
      blocked: false,
      node: "implementar",
    },
    // t1541: a dirty timed-out tree is retained by the manager, and that raises
    // no block of its own — the control plane's cap owns the stopping.
    {
      status: "timed_out",
      dirty: true,
      asked: false,
      kept: true,
      blocked: false,
      node: "implementar",
    },
    {
      status: "cancelled",
      dirty: false,
      asked: true,
      kept: true,
      blocked: false,
      node: "implementar",
    },
    // t207-B: the session finished, and left work it never committed. The tree
    // is retained, the work is blocked for a human, and it does NOT advance —
    // moving it on would leave the only copy of that work in a directory
    // nobody is looking at.
    {
      status: "completed",
      dirty: true,
      asked: false,
      kept: true,
      blocked: true,
      node: "implementar",
    },
  ] as const;

  for (const [index, scenario] of cases.entries()) {
    const label = scenario.dirty ? `${scenario.status}-dirty` : scenario.status;
    await parent.test(
      `a session that ends "${label}" leaves the tree kept: ${String(scenario.kept)}`,
      async (t) => {
        const workDir = mkdtempSync(
          path.join(tmpdir(), `cartografo-t160-at10-${label}-`),
        );
        t.after(() => {
          rmSync(workDir, { recursive: true, force: true });
        });

        const executionId = 1610 + index;
        const work = await api<Work>(
          baseUrl,
          "POST",
          "/v1/jobs",
          {
            title: `a ticket whose session ends as ${label}`,
            entry_node_id: "implementar",
            execution_id: executionId,
            graph_version_id: versionId,
          },
          201,
          token,
        );

        const worktrees = fakeWorktrees(workDir, scenario.dirty);
        const dispatch = createClaudeCodeDispatch({
          urlBase: baseUrl,
          token,
          engines: {
            "claude-code": {
              adapter: stubAdapter(scenario.status),
              decodeSessionText: decodeClaudeCodeSessionText,
            },
          },
          worktrees,
          timeoutSeconds: 60,
        });

        if (scenario.status === "completed") {
          await dispatch(work.id);
        } else {
          await assert.rejects(
            async () => dispatch(work.id),
            (error: unknown) => {
              assert.ok(
                error instanceof DispatchError,
                `expected DispatchError, got: ${String(error)}`,
              );
              assert.equal(error.status, scenario.status);
              return true;
            },
          );
        }

        assert.deepEqual(
          worktrees.releases.map((release) => release.keep),
          [scenario.asked],
          `a "${label}" dispatch must release exactly once, asking keep: ${String(scenario.asked)}`,
        );
        assert.deepEqual(
          worktrees.releases.map((release) => release.kept),
          [scenario.kept],
          `a "${label}" dispatch must end with the tree kept: ${String(scenario.kept)}`,
        );
        assert.equal(
          worktrees.releases[0].branch,
          `ticket-${work.id}`,
          "the worktree released is the one this job acquired",
        );

        const after = await api<Work>(
          baseUrl,
          "GET",
          `/v1/jobs/${work.id}`,
          undefined,
          200,
          token,
        );

        assert.equal(
          after.current_node_id,
          scenario.node,
          `a "${label}" dispatch must leave the work standing on "${scenario.node}"`,
        );
        assert.equal(
          after.blocked,
          scenario.blocked,
          `a "${label}" dispatch must leave the work blocked: ${String(scenario.blocked)}`,
        );

        if (scenario.blocked) {
          const reason: string = after.block_reason ?? "";
          assert.ok(
            reason.includes(workDir),
            `the block has to name the tree a human goes and looks at:\n${reason}`,
          );
          assert.ok(
            reason.includes("implementar"),
            `the block has to name the node whose session left the work behind:\n${reason}`,
          );
        }
      },
    );
  }
});

// --- t163: the silence budget, and the cause of a watchdog stop --------------

/** An adapter that records what it was asked for and ends however the case needs. */
interface BudgetProbe {
  adapter: EngineAdapter;
  /** Every `SessionSpec` the dispatch handed the engine, in order. */
  readonly specs: SessionSpec[];
}

/**
 * The fixture for both halves of t163's dispatch surface.
 *
 * A stub and not the fake engine, for the reason {@link stubAdapter} already
 * records one case up: the outcome under test is one only the INTERFACE can
 * produce. A real silence stop takes a real silent minute, and what this test
 * is about is not the watchdog (C9 certifies that, against both adapters) but
 * what the dispatch does with the outcome it is handed.
 *
 * @param outcome What `onFinished` reports, third argument included.
 * @returns The adapter plus the ledger of specs it received.
 */
function recordingAdapter(outcome: {
  status: SessionStatus;
  exitCode: number | null;
  detail?: SessionFinishDetail;
}): BudgetProbe {
  const specs: SessionSpec[] = [];
  return {
    specs,
    adapter: {
      engineName: "claude-code",
      startSession: (spec, listener) => {
        specs.push(spec);
        // On the next turn of the loop, never inside `startSession`: the
        // dispatch is entitled to have its handle before the outcome lands.
        queueMicrotask(() => {
          listener.onFinished(outcome.status, outcome.exitCode, outcome.detail);
        });
        return Promise.resolve("recording-session");
      },
      getStatus: () => Promise.resolve(outcome.status),
      cancel: () => Promise.resolve(),
      capabilities: () => ({}),
      verifyCli: () =>
        Promise.resolve({
          available: true,
          version: "recording",
          authenticated: true,
        }),
    },
  };
}

test("t163 — the silence budget is resolved, dispatched and reported with its cause", async (parent) => {
  const { createClaudeCodeDispatch, DEFAULT_SILENCE_SECONDS, DispatchError } =
    await loadModule<typeof DispatchModule>(DISPATCH_MODULE);
  const { resolveBudget } = await loadModule<typeof BudgetModule>(
    "src/engine/resolve-budget.ts",
  );

  const { baseUrl, token } = await bootUnpatched(parent);

  /** One call the dispatch made, as the spy in front of `fetch` saw it. */
  interface Call {
    method: string;
    route: string;
    body: unknown;
  }

  /**
   * Runs one dispatch and hands back what the engine and the API saw.
   *
   * @param t The subtest, for the worktree cleanup.
   * @param executionId Slices this case's session away from its neighbours'.
   * @param outcome What the stub adapter reports.
   * @param options What the case declares on top of the fixed wiring.
   * @returns The specs the engine received, the calls the dispatch made, and the
   *   failure it settled with, if any.
   */
  const run = async (
    t: TestHook,
    executionId: number,
    outcome: {
      status: SessionStatus;
      exitCode: number | null;
      detail?: SessionFinishDetail;
    },
    options: { silenceSeconds?: number } = {},
  ): Promise<{ specs: SessionSpec[]; calls: Call[]; failure: unknown }> => {
    const workDir = mkdtempSync(
      path.join(tmpdir(), `cartografo-t163-${String(executionId)}-`),
    );
    t.after(() => {
      rmSync(workDir, { recursive: true, force: true });
    });

    const work = await api<Work>(
      baseUrl,
      "POST",
      "/v1/jobs",
      {
        title: "a ticket with a silence budget",
        entry_node_id: "implementar",
        execution_id: executionId,
      },
      201,
      token,
    );

    const calls: Call[] = [];
    const doFetch: typeof fetch = async (input, init) => {
      calls.push({
        method: init?.method ?? "GET",
        route: String(input).slice(baseUrl.length),
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      });
      return fetch(input, init);
    };

    const probe = recordingAdapter(outcome);
    const dispatch = createClaudeCodeDispatch({
      urlBase: baseUrl,
      token,
      doFetch,
      engines: {
        "claude-code": {
          adapter: probe.adapter,
          decodeSessionText: decodeClaudeCodeSessionText,
        },
      },
      worktrees: fakeWorktrees(workDir),
      timeoutSeconds: 60,
      ...(options.silenceSeconds === undefined
        ? {}
        : { silenceSeconds: options.silenceSeconds }),
    });

    let failure: unknown = null;
    try {
      await dispatch(work.id);
    } catch (error) {
      failure = error;
    }
    return { specs: probe.specs, calls, failure };
  };

  const opened = (calls: Call[]): Record<string, unknown> => {
    const call = calls.find(
      (candidate) =>
        candidate.method === "POST" && candidate.route === "/v1/sessions",
    );
    assert.ok(call, "the dispatch never called POST /v1/sessions");
    return call.body as Record<string, unknown>;
  };

  const finished = (calls: Call[]): Record<string, unknown> => {
    const call = calls.find(
      (candidate) =>
        candidate.method === "PATCH" && candidate.route.endsWith("/finish"),
    );
    assert.ok(call, "the dispatch never called PATCH /v1/sessions/:id/finish");
    return call.body as Record<string, unknown>;
  };

  await parent.test(
    "an undeclared budget resolves to the server ceiling, and the session record carries it",
    async (t) => {
      const { specs, calls } = await run(t, 1630, {
        status: "completed",
        exitCode: 0,
      });

      assert.equal(
        DEFAULT_SILENCE_SECONDS,
        300,
        "the ceiling is flowpilot's own DEFAULT_SILENCE_SECONDS",
      );
      assert.equal(
        specs[0]?.silenceSeconds,
        DEFAULT_SILENCE_SECONDS,
        "a dispatch that declares nothing still arms the inactivity watchdog",
      );
      assert.equal(opened(calls).silence_seconds, DEFAULT_SILENCE_SECONDS);

      const sessions = await api<{ sessions: Session[] }>(
        baseUrl,
        "GET",
        "/v1/sessions?execution_id=1630",
        undefined,
        200,
        token,
      );
      assert.equal(sessions.sessions[0]?.silence_seconds, DEFAULT_SILENCE_SECONDS);
    },
  );

  await parent.test(
    "a declared budget resolves through the min() rule, and zero is no override",
    async (t) => {
      for (const [index, declared] of [120, 86_400, 0].entries()) {
        const { specs } = await run(
          t,
          1631 + index,
          { status: "completed", exitCode: 0 },
          { silenceSeconds: declared },
        );
        assert.equal(
          specs[0]?.silenceSeconds,
          resolveBudget(declared, DEFAULT_SILENCE_SECONDS),
          `a declared ${declared}s did not resolve against the ${DEFAULT_SILENCE_SECONDS}s ceiling`,
        );
      }
    },
  );

  for (const [index, reason] of (["silence", "wall_clock"] as const).entries()) {
    await parent.test(
      `a "${reason}" stop closes the session as timed_out with its cause`,
      async (t) => {
        const { calls, failure } = await run(t, 1640 + index, {
          status: "timed_out",
          exitCode: null,
          detail: { timeoutReason: reason },
        });

        assert.ok(
          failure instanceof DispatchError,
          `a session that ran a watchdog out is not a successful dispatch, got: ${String(failure)}`,
        );

        const body = finished(calls);
        assert.equal(
          body.status,
          "timed_out",
          "both watchdogs land on the one status the taxonomy already has",
        );
        assert.equal(
          body.timeout_reason,
          reason,
          "the cause is what separates them, and it rides in the payload",
        );
      },
    );
  }

  await parent.test(
    "a bare timed_out sends timeout_reason null, never a fabricated cause",
    async (t) => {
      const { calls, failure } = await run(t, 1642, {
        status: "timed_out",
        exitCode: null,
      });

      assert.ok(failure instanceof DispatchError);
      const body = finished(calls);
      assert.equal(body.status, "timed_out");
      assert.equal(
        body.timeout_reason,
        null,
        'an adapter that reported no cause has to read as "unknown", never as one of the two',
      );
    },
  );
});

// --- t161: the graph drives the session, and the session advances the node ---

/**
 * The three fixture graphs every t161 case below registers, all built from the
 * committed fixture on disk.
 *
 * A class per case: `POST /v1/graphs` keys the lineage by `problem_class`, and two
 * subtests registering the same base class collide with each other rather than
 * with anything this ticket is about.
 */
function traversalGraph(className: string): Record<string, unknown> {
  const document = JSON.parse(
    readFileSync(
      path.join(PACKAGE_ROOT, "test", "fixtures", "graph-traversal.json"),
      "utf8",
    ),
  ) as Record<string, unknown>;
  return { ...document, problem_class: className };
}

/**
 * The input the traversal fixture's gate needs, handed over through the seam.
 *
 * `check-crossing` reads `{{input.producao.nota}}` since t259 — the bucket
 * `implementar` declares in `contract.produces` — because that fixture is what
 * proves the projection live (`test/controller/graph-traversal.e2e.test.ts`).
 * A job created directly ON the gate has no previous session to have produced
 * it, and these four cases are about routing and permissions, not about input:
 * they inject it, which is what `resolveInput` exists for. What the PRODUCTION
 * default reads is the subject of the t259 suite at the end of this file.
 */
const GATE_NOTA = "the previous step left saida.md ready";
const gateInput = (): Promise<Record<string, unknown>> =>
  Promise.resolve({ producao: { nota: GATE_NOTA } });

/**
 * `check-crossing`'s own `outcome` vocabulary, per routing label (t268).
 *
 * Two different words for one concept, and both are load-bearing here: the EDGE
 * labels of the fixture graph are `aprovado`/`retrabalho` (plus `escala`, which
 * no edge carries), while the registered manifest's `output` schema requires an
 * `outcome` out of `pass`/`fail`/`escalate_human`. Closing that gap is t269's
 * subject; keeping the two in step is this table's job.
 */
const GATE_OUTCOME: Readonly<Record<string, string>> = Object.freeze({
  aprovado: "pass",
  retrabalho: "fail",
  escala: "escalate_human",
});

/**
 * The lines a fake gate session prints when it chooses an edge by name.
 *
 * The block carries the routing label AND the two fields the pinned
 * `check-crossing` manifest's `output` schema requires (t268). Until that
 * ticket the schema refusal was silently swallowed, so `{resultado}` alone was
 * enough; now a report the control plane refuses stops the job on its node, and
 * every case below is about something else — label routing, an unroutable
 * label, permissions, a `never` node — so all of them need a report that is
 * ACCEPTED. Sending only the label would make four proofs assert the new block
 * instead of what they were written for.
 */
function linesWithResult(result: string): string {
  return JSON.stringify([
    { stream: "stdout", text: "I checked the artifact against what the step asked for." },
    { stream: "stdout", text: "```resultado" },
    {
      stream: "stdout",
      text: JSON.stringify({
        resultado: result,
        outcome: GATE_OUTCOME[result] ?? "escalate_human",
        evidencia: "I read saida.md whole before deciding",
      }),
    },
    { stream: "stdout", text: "```" },
  ]);
}

test("t161 — the node's skill drives the session, and the session advances the node", async (parent) => {
  const { baseUrl, token } = await bootUnpatched(parent);

  const workSkill = await registerSkill(baseUrl, token, WORK_SKILL);
  const gateSkill = await registerSkill(baseUrl, token, GATE_SKILL);

  /** One call the dispatch made, as the spy in front of `fetch` saw it. */
  interface Call {
    method: string;
    route: string;
    body: unknown;
  }

  /** A spy that records every call and delegates to the real control plane. */
  function spy(): { doFetch: typeof fetch; calls: Call[] } {
    const calls: Call[] = [];
    const doFetch: typeof fetch = async (input, init) => {
      calls.push({
        method: init?.method ?? "GET",
        route: String(input).slice(baseUrl.length),
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      });
      return fetch(input, init);
    };
    return { doFetch, calls };
  }

  /** The transitions a dispatch posted, in order, as `para_no_id` values. */
  function transitions(calls: Call[]): string[] {
    return calls
      .filter(
        (call) => call.method === "POST" && call.route.endsWith("/transitions"),
      )
      .map((call) => (call.body as { to_node_id: string }).to_node_id);
  }

  await parent.test(
    "AT12 — a resolvable node dispatches the rendered skill; a graph-less one keeps the literal",
    async (t) => {
      const { createClaudeCodeDispatch, DEFAULT_INSTRUCTIONS } =
        await loadModule<typeof DispatchModule>(DISPATCH_MODULE);

      const workDir = mkdtempSync(
        path.join(tmpdir(), "cartografo-t161-render-"),
      );
      t.after(() => {
        rmSync(workDir, { recursive: true, force: true });
      });

      const versionId = await registerGraph(
        baseUrl,
        token,
        traversalGraph("travessia-t161-at12"),
      );

      const onGraph = await api<Work>(
        baseUrl,
        "POST",
        "/v1/jobs",
        {
          title: "a ticket on a node with a registered skill",
          entry_node_id: "publicar",
          execution_id: 1612,
          graph_version_id: versionId,
        },
        201,
        token,
      );
      const bare = await api<Work>(
        baseUrl,
        "POST",
        "/v1/jobs",
        {
          title: "a ticket with no graph at all",
          entry_node_id: "publicar",
          execution_id: 1612,
        },
        201,
        token,
      );

      const record = path.join(workDir, "with-graph.json");
      const bareRecord = path.join(workDir, "no-graph.json");
      const base = {
        urlBase: baseUrl,
        token,
        engines: claudeOnly(fakeAdapter()),
        worktrees: fakeWorktrees(workDir),
        timeoutSeconds: 60,
      };

      await createClaudeCodeDispatch({
        ...base,
        envOverrides: {
          FAKE_ENGINE_RECORD: record,
          FAKE_ENGINE_LINES: linesWithoutBlock(),
        },
      })(onGraph.id);

      await createClaudeCodeDispatch({
        ...base,
        envOverrides: {
          FAKE_ENGINE_RECORD: bareRecord,
          FAKE_ENGINE_LINES: linesWithoutBlock(),
        },
      })(bare.id);

      // The argv is the channel: `buildCommand` puts `instructions` on it, so
      // what the process received IS what the session was told.
      const withGraph = (JSON.parse(readFileSync(record, "utf8")) as FakeRecord)
        .argv.join("\n");
      const withoutGraph = (
        JSON.parse(readFileSync(bareRecord, "utf8")) as FakeRecord
      ).argv.join("\n");

      assert.ok(
        withGraph.includes(workSkill.instructions),
        "the session of a node with a registered skill gets the manifest's own instructions",
      );
      assert.ok(
        withGraph.includes(workSkill.description),
        "...and the description that catalogues it",
      );
      assert.ok(
        !withGraph.includes(
          "Work in the current directory and do what the job asks for.",
        ),
        "the fixed literal is what this ticket replaces, not something it appends to",
      );
      assert.ok(
        withGraph.includes("```input-request"),
        "the escalation protocol survives the replacement, or the cycle t106 built stops working",
      );

      assert.ok(
        withoutGraph.includes(DEFAULT_INSTRUCTIONS),
        "a work with no graph is dispatched exactly as it was before this ticket",
      );
    },
  );

  await parent.test(
    "AT13 — a skill-hash mismatch blocks the work before POST /v1/sessions is reached",
    async (t) => {
      const { createClaudeCodeDispatch } =
        await loadModule<typeof DispatchModule>(DISPATCH_MODULE);

      const workDir = mkdtempSync(path.join(tmpdir(), "cartografo-t161-pin-"));
      const record = path.join(workDir, "never-dispatched.json");
      t.after(() => {
        rmSync(workDir, { recursive: true, force: true });
      });

      // The same graph, with one node's pin tampered with — which is exactly
      // the supply-chain swap D4 exists to catch: the registry still carries
      // the skill, and the document points at content nobody registered.
      const document = traversalGraph("travessia-t161-at13");
      const nodes = document.nodes as Array<Record<string, unknown>>;
      const tampered = nodes.map((node) =>
        node.id === "publicar"
          ? {
              ...node,
              skill_ref: {
                ...(node.skill_ref as Record<string, unknown>),
                hash: `sha256:${"f".repeat(64)}`,
              },
            }
          : node,
      );
      const versionId = await registerGraph(baseUrl, token, {
        ...document,
        nodes: tampered,
      });

      const job = await api<Work>(
        baseUrl,
        "POST",
        "/v1/jobs",
        {
          title: "a ticket whose node points at a tampered skill",
          entry_node_id: "publicar",
          execution_id: 1613,
          graph_version_id: versionId,
        },
        201,
        token,
      );

      const { doFetch, calls } = spy();
      const dispatch = createClaudeCodeDispatch({
        urlBase: baseUrl,
        token,
        doFetch,
        engines: claudeOnly(fakeAdapter()),
        worktrees: fakeWorktrees(workDir),
        timeoutSeconds: 60,
        envOverrides: {
          FAKE_ENGINE_RECORD: record,
          FAKE_ENGINE_LINES: linesWithoutBlock(),
        },
      });

      const outcome = await dispatch(job.id);
      if (!outcome.blocked) {
        assert.fail("a pin that stopped matching resolves blocked, it never throws (t252)");
      }
      assert.ok(
        outcome.reason.includes(workSkill.hash) &&
          outcome.reason.includes("publicar"),
        `the reason has to name the node and the registered hash, and it reads: ${outcome.reason}`,
      );

      const blocks = calls.filter(
        (call) =>
          call.method === "POST" && call.route === `/v1/jobs/${job.id}/blocks`,
      );
      assert.equal(blocks.length, 1, "exactly one block is posted, by exactly one owner");
      assert.equal((blocks[0].body as { reason: string }).reason, outcome.reason);

      assert.deepEqual(
        calls.filter(
          (call) => call.method === "POST" && call.route === "/v1/sessions",
        ),
        [],
        "POST /v1/sessions must never be reached for a pin that does not match",
      );
      assert.ok(
        !existsSync(record),
        "and no engine process may have been spawned",
      );

      const sessions = await api<{ sessions: Session[] }>(
        baseUrl,
        "GET",
        "/v1/sessions?execution_id=1613",
        undefined,
        200,
        token,
      );
      assert.equal(sessions.sessions.length, 0);

      const after = await api<Work>(
        baseUrl,
        "GET",
        `/v1/jobs/${job.id}`,
        undefined,
        200,
        token,
      );
      assert.equal(after.blocked, true);
      assert.equal(after.block_reason, outcome.reason);
    },
  );

  await parent.test(
    "t252 — a node pinning a skill nobody registered blocks the work, naming the skill",
    async (t) => {
      const { createClaudeCodeDispatch } =
        await loadModule<typeof DispatchModule>(DISPATCH_MODULE);

      const workDir = mkdtempSync(
        path.join(tmpdir(), "cartografo-t252-unregistered-"),
      );
      const record = path.join(workDir, "never-dispatched.json");
      t.after(() => {
        rmSync(workDir, { recursive: true, force: true });
      });

      // The other half of AT13's supply-chain pair: there the registry carried
      // the skill and the content had moved, here the registry never heard of
      // the id at all — a deployment missing a piece, which reproduces on every
      // single retry until somebody registers the manifest.
      const missing = "skill-nobody-registered";
      const document = traversalGraph("travessia-t252-unregistered");
      const nodes = document.nodes as Array<Record<string, unknown>>;
      const job = await jobBeforeVersion(
        baseUrl,
        token,
        {
          ...document,
          nodes: nodes.map((node) =>
            node.id === "publicar"
              ? {
                  ...node,
                  skill_ref: {
                    ...(node.skill_ref as Record<string, unknown>),
                    id: missing,
                  },
                }
              : node,
          ),
        },
        {
          title: "a ticket whose node pins a skill nobody registered",
          entry_node_id: "publicar",
          execution_id: 2521,
        },
      );

      const { doFetch, calls } = spy();
      const outcome = await createClaudeCodeDispatch({
        urlBase: baseUrl,
        token,
        doFetch,
        engines: claudeOnly(fakeAdapter()),
        worktrees: fakeWorktrees(workDir),
        timeoutSeconds: 60,
        envOverrides: {
          FAKE_ENGINE_RECORD: record,
          FAKE_ENGINE_LINES: linesWithoutBlock(),
        },
      })(job.id);

      if (!outcome.blocked) {
        assert.fail("an unregistered skill resolves blocked, it never throws");
      }
      assert.ok(
        outcome.reason.includes(missing),
        `the reason has to name the skill, and it reads: ${outcome.reason}`,
      );

      assert.deepEqual(
        calls.filter(
          (call) => call.method === "POST" && call.route === "/v1/sessions",
        ),
        [],
        "POST /v1/sessions must never be reached for a skill nobody registered",
      );
      assert.ok(!existsSync(record), "and no engine process may have been spawned");

      const after = await api<Work>(
        baseUrl,
        "GET",
        `/v1/jobs/${job.id}`,
        undefined,
        200,
        token,
      );
      assert.equal(after.blocked, true);
      assert.equal(after.block_reason, outcome.reason);
    },
  );

  await parent.test(
    "t252 — a dangling graph_version_id blocks the work instead of retrying forever",
    async (t) => {
      const { createClaudeCodeDispatch } =
        await loadModule<typeof DispatchModule>(DISPATCH_MODULE);

      const workDir = mkdtempSync(
        path.join(tmpdir(), "cartografo-t252-dangling-"),
      );
      const record = path.join(workDir, "never-dispatched.json");
      t.after(() => {
        rmSync(workDir, { recursive: true, force: true });
      });

      // `graph_version_id` is loose text on the work, never a foreign key, so a
      // version the control plane does not have is an ordinary state — and one
      // that answers 404 on every retry, identically.
      const dangling = `sha256:${"e".repeat(64)}`;
      const job = await api<Work>(
        baseUrl,
        "POST",
        "/v1/jobs",
        {
          title: "a ticket pointing at a graph version nobody registered",
          entry_node_id: "publicar",
          execution_id: 2522,
          graph_version_id: dangling,
        },
        201,
        token,
      );

      const { doFetch, calls } = spy();
      const outcome = await createClaudeCodeDispatch({
        urlBase: baseUrl,
        token,
        doFetch,
        engines: claudeOnly(fakeAdapter()),
        worktrees: fakeWorktrees(workDir),
        timeoutSeconds: 60,
        envOverrides: {
          FAKE_ENGINE_RECORD: record,
          FAKE_ENGINE_LINES: linesWithoutBlock(),
        },
      })(job.id);

      if (!outcome.blocked) {
        assert.fail("a dangling graph version resolves blocked, it never throws");
      }
      assert.ok(
        outcome.reason.includes(dangling),
        `the reason has to name the version, and it reads: ${outcome.reason}`,
      );

      assert.deepEqual(
        calls.filter(
          (call) => call.method === "POST" && call.route === "/v1/sessions",
        ),
        [],
        "POST /v1/sessions must never be reached with no snapshot to run against",
      );
      assert.ok(!existsSync(record), "and no engine process may have been spawned");

      const after = await api<Work>(
        baseUrl,
        "GET",
        `/v1/jobs/${job.id}`,
        undefined,
        200,
        token,
      );
      assert.equal(after.blocked, true);
    },
  );

  await parent.test(
    "t252 — a graph-version read that answers 503 still throws, and blocks nothing",
    async (t) => {
      const { createClaudeCodeDispatch } =
        await loadModule<typeof DispatchModule>(DISPATCH_MODULE);
      const { ControlPlaneClientError } = await loadModule<typeof ClientModule>(
        "src/controller/control-plane-client.ts",
      );

      const workDir = mkdtempSync(
        path.join(tmpdir(), "cartografo-t252-transient-"),
      );
      t.after(() => {
        rmSync(workDir, { recursive: true, force: true });
      });

      const versionId = await registerGraph(
        baseUrl,
        token,
        traversalGraph("travessia-t252-transient"),
      );
      const job = await api<Work>(
        baseUrl,
        "POST",
        "/v1/jobs",
        {
          title: "a ticket whose control plane hiccuped",
          entry_node_id: "publicar",
          execution_id: 2523,
          graph_version_id: versionId,
        },
        201,
        token,
      );

      // The boundary of the whole ticket, from the other side: a 503 is the
      // control plane having a bad day, it does NOT reproduce on every retry,
      // and blocking a work over it would need a human to undo a hiccup.
      const calls: { method: string; route: string }[] = [];
      const doFetch: typeof fetch = async (input, init) => {
        const route = String(input).slice(baseUrl.length);
        calls.push({ method: init?.method ?? "GET", route });
        if (route.startsWith("/v1/graph-versions/")) {
          return new Response(JSON.stringify({ erro: "fora do ar" }), {
            status: 503,
            headers: { "content-type": "application/json" },
          });
        }
        return fetch(input, init);
      };

      const dispatch = createClaudeCodeDispatch({
        urlBase: baseUrl,
        token,
        doFetch,
        engines: claudeOnly(fakeAdapter()),
        worktrees: fakeWorktrees(workDir),
        timeoutSeconds: 60,
      });

      await assert.rejects(
        async () => dispatch(job.id),
        (error: unknown) => {
          assert.ok(
            error instanceof ControlPlaneClientError,
            `expected ControlPlaneClientError, got: ${String(error)}`,
          );
          assert.equal(error.status, 503);
          return true;
        },
      );

      assert.deepEqual(
        calls.filter(
          (call) => call.method === "POST" && call.route.endsWith("/blocks"),
        ),
        [],
        "a transient failure retries at the next tick: nothing is blocked over it",
      );

      const after = await api<Work>(
        baseUrl,
        "GET",
        `/v1/jobs/${job.id}`,
        undefined,
        200,
        token,
      );
      assert.equal(after.blocked, false);
    },
  );

  await parent.test(
    "AT14 — a single-outgoing-edge node transitions with no operator in the loop",
    async (t) => {
      const { createClaudeCodeDispatch } =
        await loadModule<typeof DispatchModule>(DISPATCH_MODULE);

      const workDir = mkdtempSync(
        path.join(tmpdir(), "cartografo-t161-single-"),
      );
      t.after(() => {
        rmSync(workDir, { recursive: true, force: true });
      });

      const versionId = await registerGraph(
        baseUrl,
        token,
        traversalGraph("travessia-t161-at14"),
      );
      const job = await api<Work>(
        baseUrl,
        "POST",
        "/v1/jobs",
        {
          title: "a ticket on a single-exit node",
          entry_node_id: "implementar",
          execution_id: 1614,
          graph_version_id: versionId,
        },
        201,
        token,
      );

      const { doFetch, calls } = spy();
      await createClaudeCodeDispatch({
        urlBase: baseUrl,
        token,
        doFetch,
        engines: claudeOnly(fakeAdapter()),
        worktrees: fakeWorktrees(workDir),
        timeoutSeconds: 60,
        envOverrides: { FAKE_ENGINE_LINES: linesWithCrossingNote() },
      })(job.id);

      assert.deepEqual(
        transitions(calls),
        ["conferir"],
        "a node with one way out takes it, whatever the label on the edge says",
      );

      const after = await api<Work>(
        baseUrl,
        "GET",
        `/v1/jobs/${job.id}`,
        undefined,
        200,
        token,
      );
      assert.equal(after.current_node_id, "conferir", "the work really moved");

      // Exactly one read of the snapshot: the engine and the edge come from the
      // same document, and they cost one call between them (FR1).
      assert.equal(
        calls.filter(
          (call) =>
            call.method === "GET" && call.route.startsWith("/v1/graph-versions/"),
        ).length,
        1,
        "a dispatch reads the graph version once, never twice",
      );
    },
  );

  await parent.test(
    "AT15 — a gate node takes the edge its ```resultado``` block names",
    async (t) => {
      const { createClaudeCodeDispatch } =
        await loadModule<typeof DispatchModule>(DISPATCH_MODULE);

      const workDir = mkdtempSync(path.join(tmpdir(), "cartografo-t161-gate-"));
      const record = path.join(workDir, "gate.json");
      t.after(() => {
        rmSync(workDir, { recursive: true, force: true });
      });

      const versionId = await registerGraph(
        baseUrl,
        token,
        traversalGraph("travessia-t161-at15"),
      );
      const job = await api<Work>(
        baseUrl,
        "POST",
        "/v1/jobs",
        {
          title: "a ticket on a gate that rejects",
          entry_node_id: "conferir",
          execution_id: 1615,
          graph_version_id: versionId,
        },
        201,
        token,
      );

      const { doFetch, calls } = spy();
      await createClaudeCodeDispatch({
        urlBase: baseUrl,
        token,
        doFetch,
        engines: claudeOnly(fakeAdapter()),
        worktrees: fakeWorktrees(workDir),
        resolveInput: gateInput,
        timeoutSeconds: 60,
        envOverrides: {
          FAKE_ENGINE_RECORD: record,
          FAKE_ENGINE_LINES: linesWithResult("retrabalho"),
        },
      })(job.id);

      assert.deepEqual(
        transitions(calls),
        ["implementar"],
        'the "retrabalho" edge is the one this gate named',
      );

      // ...and the session was told how to name it: the routing protocol is
      // rendered only for a node with more than one way out.
      const argv = (
        JSON.parse(readFileSync(record, "utf8")) as FakeRecord
      ).argv.join("\n");
      assert.ok(argv.includes("```resultado"), "the gate was given the protocol");
      // Interpolated, since t259 gave the fixture a placeholder: what reaches
      // the session is the manifest body with this node's input in it, and a
      // byte-for-byte comparison against the registry copy would be comparing
      // against a text nobody is ever given.
      assert.ok(
        argv.includes(gateSkill.instructions.replaceAll("{{input.producao.nota}}", GATE_NOTA)),
        "and its own skill's instructions",
      );
    },
  );

  await parent.test(
    "AT16 — a result that matches no edge escalates instead of failing",
    async (t) => {
      const { createClaudeCodeDispatch } =
        await loadModule<typeof DispatchModule>(DISPATCH_MODULE);

      const workDir = mkdtempSync(
        path.join(tmpdir(), "cartografo-t161-escalation-"),
      );
      t.after(() => {
        rmSync(workDir, { recursive: true, force: true });
      });

      const versionId = await registerGraph(
        baseUrl,
        token,
        traversalGraph("travessia-t161-at16"),
      );
      const job = await api<Work>(
        baseUrl,
        "POST",
        "/v1/jobs",
        {
          title: "a ticket on a gate that does not know how to route",
          entry_node_id: "conferir",
          execution_id: 1616,
          graph_version_id: versionId,
        },
        201,
        token,
      );

      const { doFetch, calls } = spy();

      // "escala" is the case the reference fixture already carries: the gate's
      // own `saida_schema` declares it, and no edge leaves the node for it.
      // Asking is not failing, so this dispatch resolves normally.
      await createClaudeCodeDispatch({
        urlBase: baseUrl,
        token,
        doFetch,
        engines: claudeOnly(fakeAdapter()),
        worktrees: fakeWorktrees(workDir),
        resolveInput: gateInput,
        timeoutSeconds: 60,
        envOverrides: { FAKE_ENGINE_LINES: linesWithResult("escala") },
      })(job.id);

      assert.deepEqual(transitions(calls), [], "an unroutable result moves nothing");

      const asked = calls.filter(
        (call) => call.method === "POST" && call.route === "/v1/input-requests",
      );
      assert.equal(asked.length, 1, "it calls a human instead");

      const body = asked[0].body as Record<string, unknown>;
      assert.deepEqual(
        body.actor,
        { type: "system", ref: "runner" },
        "the wiring raised this one, not the session — a session-authored one is `agent`",
      );
      assert.deepEqual(
        body.options,
        ["aprovado", "retrabalho"],
        "the human is offered the edges that actually leave this node",
      );
      const askedText = String(body.question);
      assert.ok(askedText.includes("conferir"), askedText);
      assert.ok(askedText.includes("escala"), askedText);

      const after = await api<Work>(
        baseUrl,
        "GET",
        `/v1/jobs/${job.id}`,
        undefined,
        200,
        token,
      );
      assert.equal(after.current_node_id, "conferir", "the work stayed where it was");
      assert.equal(after.blocked, true, "and it is blocked behind the question");
    },
  );

  await parent.test(
    "AT17 — a session that escalates is never advanced, not even on a single-edge node",
    async (t) => {
      const { createClaudeCodeDispatch } =
        await loadModule<typeof DispatchModule>(DISPATCH_MODULE);

      const workDir = mkdtempSync(path.join(tmpdir(), "cartografo-t161-asks-"));
      t.after(() => {
        rmSync(workDir, { recursive: true, force: true });
      });

      const versionId = await registerGraph(
        baseUrl,
        token,
        traversalGraph("travessia-t161-at17"),
      );
      const job = await api<Work>(
        baseUrl,
        "POST",
        "/v1/jobs",
        {
          title: "a ticket whose session asks",
          entry_node_id: "implementar",
          execution_id: 1617,
          graph_version_id: versionId,
        },
        201,
        token,
      );

      const { doFetch, calls } = spy();
      await createClaudeCodeDispatch({
        urlBase: baseUrl,
        token,
        doFetch,
        engines: claudeOnly(fakeAdapter()),
        worktrees: fakeWorktrees(workDir),
        timeoutSeconds: 60,
        envOverrides: { FAKE_ENGINE_LINES: linesWithBlock() },
      })(job.id);

      assert.deepEqual(
        transitions(calls),
        [],
        "advancing a work that asked would answer its own question by walking away from it",
      );

      const after = await api<Work>(
        baseUrl,
        "GET",
        `/v1/jobs/${job.id}`,
        undefined,
        200,
        token,
      );
      assert.equal(after.current_node_id, "implementar");
      assert.equal(after.blocked, true);
    },
  );

  await parent.test(
    "AT18 — a transition the control plane refuses fails the dispatch",
    async (t) => {
      const { createClaudeCodeDispatch } =
        await loadModule<typeof DispatchModule>(DISPATCH_MODULE);
      const { ControlPlaneClientError } = await loadModule<typeof ClientModule>(
        "src/controller/control-plane-client.ts",
      );

      const workDir = mkdtempSync(
        path.join(tmpdir(), "cartografo-t161-refused-"),
      );
      t.after(() => {
        rmSync(workDir, { recursive: true, force: true });
      });

      const versionId = await registerGraph(
        baseUrl,
        token,
        traversalGraph("travessia-t161-at18"),
      );
      const job = await api<Work>(
        baseUrl,
        "POST",
        "/v1/jobs",
        {
          title: "a ticket whose transition the control plane refuses",
          entry_node_id: "implementar",
          execution_id: 1618,
          graph_version_id: versionId,
        },
        201,
        token,
      );

      // Everything real except the one write under test: an unrecorded
      // transition is the job silently stuck with nobody able to tell, which is
      // the single failure mode this whole ticket exists to close.
      const doFetch: typeof fetch = async (input, init) => {
        if (String(input).endsWith("/transitions")) return serverError();
        return fetch(input, init);
      };

      await assert.rejects(
        async () =>
          createClaudeCodeDispatch({
            urlBase: baseUrl,
            token,
            doFetch,
            engines: claudeOnly(fakeAdapter()),
            worktrees: fakeWorktrees(workDir),
            timeoutSeconds: 60,
            envOverrides: { FAKE_ENGINE_LINES: linesWithCrossingNote() },
          })(job.id),
        (error: unknown) => {
          assert.ok(
            error instanceof ControlPlaneClientError,
            `expected the control plane's own refusal, got: ${String(error)}`,
          );
          assert.equal(error.status, 500);
          return true;
        },
      );

      // The session itself was fine and is closed as such: what failed is the
      // advance, and the work is still standing where it was.
      const sessions = await api<{ sessions: Session[] }>(
        baseUrl,
        "GET",
        "/v1/sessions?execution_id=1618",
        undefined,
        200,
        token,
      );
      assert.equal(sessions.sessions.length, 1);
      assert.equal(sessions.sessions[0].status, "completed");

      const after = await api<Work>(
        baseUrl,
        "GET",
        `/v1/jobs/${job.id}`,
        undefined,
        200,
        token,
      );
      assert.equal(after.current_node_id, "implementar");
    },
  );

  await parent.test(
    "AT19 — the skill's declared permissions are the session's permissions",
    async (t) => {
      const { createClaudeCodeDispatch } =
        await loadModule<typeof DispatchModule>(DISPATCH_MODULE);

      const workDir = mkdtempSync(path.join(tmpdir(), "cartografo-t161-perms-"));
      const record = path.join(workDir, "gate.json");
      t.after(() => {
        rmSync(workDir, { recursive: true, force: true });
      });

      const versionId = await registerGraph(
        baseUrl,
        token,
        traversalGraph("travessia-t161-at19"),
      );
      const job = await api<Work>(
        baseUrl,
        "POST",
        "/v1/jobs",
        {
          title: "a ticket on a gate that cannot write",
          entry_node_id: "conferir",
          execution_id: 1619,
          graph_version_id: versionId,
        },
        201,
        token,
      );

      // The static option is what a dispatch used to be configured with, and
      // the opposite of what the gate's manifest declares: whichever one shows
      // up in the argv is the one that won.
      await createClaudeCodeDispatch({
        urlBase: baseUrl,
        token,
        engines: claudeOnly(fakeAdapter()),
        worktrees: fakeWorktrees(workDir),
        resolveInput: gateInput,
        timeoutSeconds: 60,
        permissions: { filesystem: { write: ["**"] }, network: { allowed: true } },
        envOverrides: {
          FAKE_ENGINE_RECORD: record,
          FAKE_ENGINE_LINES: linesWithResult("aprovado"),
        },
      })(job.id);

      const argv = (
        JSON.parse(readFileSync(record, "utf8")) as FakeRecord
      ).argv.join("\n");
      assert.ok(
        argv.includes("Write") && argv.includes("WebFetch"),
        `the gate declares no writing and no network, and the argv has to say so:\n${argv}`,
      );
    },
  );
});

// --- t167: a node that has nobody to ask blocks instead of asking ---

/**
 * The traversal fixture with one node declaring an escalation policy.
 *
 * Built from the same committed graph the t161 cases use: what changes between
 * the two halves of this proof is ONE field on ONE node, and nothing else.
 */
function graphWithPolicy(
  className: string,
  nodeId: string,
  policy: string,
): Record<string, unknown> {
  const document = traversalGraph(className);
  const nodes = (document.nodes as Array<Record<string, unknown>>).map((node) =>
    node.id === nodeId ? { ...node, escalation_policy: policy } : node,
  );
  return { ...document, nodes };
}

test("t167 — a node with nobody to ask blocks the work instead of raising a question", async (parent) => {
  const { baseUrl, token } = await bootUnpatched(parent);

  await registerSkill(baseUrl, token, WORK_SKILL);
  await registerSkill(baseUrl, token, GATE_SKILL);

  /** One call the dispatch made, as the spy in front of `fetch` saw it. */
  interface Call {
    method: string;
    route: string;
    body: unknown;
  }

  /** A spy that records every call and delegates to the real control plane. */
  function spy(): { doFetch: typeof fetch; calls: Call[] } {
    const calls: Call[] = [];
    const doFetch: typeof fetch = async (input, init) => {
      calls.push({
        method: init?.method ?? "GET",
        route: String(input).slice(baseUrl.length),
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      });
      return fetch(input, init);
    };
    return { doFetch, calls };
  }

  /** The bodies posted to one route, in order. */
  function posted(calls: Call[], route: string): Record<string, unknown>[] {
    return calls
      .filter((call) => call.method === "POST" && call.route === route)
      .map((call) => call.body as Record<string, unknown>);
  }

  /** The questions the control plane actually recorded for one job. */
  async function questionsOf(jobId: number): Promise<Question[]> {
    const body = await api<{ input_requests: Question[] }>(
      baseUrl,
      "GET",
      `/v1/input-requests?job_id=${jobId}`,
      undefined,
      200,
      token,
    );
    return body.input_requests;
  }

  await parent.test(
    "AT1 — a session that asks at a never node is blocked, and no question exists",
    async (t) => {
      const { createClaudeCodeDispatch } =
        await loadModule<typeof DispatchModule>(DISPATCH_MODULE);

      const workDir = mkdtempSync(path.join(tmpdir(), "cartografo-t167-never-"));
      t.after(() => {
        rmSync(workDir, { recursive: true, force: true });
      });

      const versionId = await registerGraph(
        baseUrl,
        token,
        graphWithPolicy("travessia-t167-at1", "implementar", "never"),
      );
      const job = await api<Work>(
        baseUrl,
        "POST",
        "/v1/jobs",
        {
          title: "a ticket on a node with nobody to ask",
          entry_node_id: "implementar",
          execution_id: 1671,
          graph_version_id: versionId,
        },
        201,
        token,
      );

      const { doFetch, calls } = spy();
      await createClaudeCodeDispatch({
        urlBase: baseUrl,
        token,
        doFetch,
        engines: claudeOnly(fakeAdapter()),
        worktrees: fakeWorktrees(workDir),
        timeoutSeconds: 60,
        envOverrides: { FAKE_ENGINE_LINES: linesWithBlock() },
      })(job.id);

      assert.deepEqual(
        posted(calls, "/v1/input-requests"),
        [],
        "a node that declares never must not raise a question anybody has to answer",
      );

      const blocks = posted(calls, `/v1/jobs/${job.id}/blocks`);
      assert.equal(blocks.length, 1, "it blocks unconditionally instead, through the route that already exists");
      assert.deepEqual(
        blocks[0].actor,
        { type: "system", ref: "runner" },
        "the wiring raised this block, not the session and not a person",
      );
      const reason = String(blocks[0].reason);
      assert.ok(reason.includes("implementar"), reason);
      assert.ok(reason.includes(ESCALATION.question), reason);

      assert.deepEqual(
        await questionsOf(job.id),
        [],
        "no question row is ever created for an escalation at a never node",
      );

      const after = await api<Work>(
        baseUrl,
        "GET",
        `/v1/jobs/${job.id}`,
        undefined,
        200,
        token,
      );
      assert.equal(after.blocked, true, "the work stops all the same");
      assert.equal(after.block_reason, reason);
      assert.equal(after.current_node_id, "implementar", "and it never advanced past the node that got stuck");

      // t2199: the session's own reason travels as data, on the job and on the event.
      const sessionId = (blocks[0].data as { session_id: number }).session_id;
      const data = { node_id: "implementar", session_id: sessionId, question: ESCALATION.question };
      const { block_code, block_data } = after as Work & { block_code?: unknown; block_data?: unknown };
      assert.equal(block_code, "question_at_never_node");
      assert.deepEqual(block_data, data);
      assert.equal(typeof sessionId, "number");

      const { events } = await api<{ events: Array<{ type: string; data: { data?: unknown } }> }>(
        baseUrl,
        "GET",
        `/v1/jobs/${job.id}/events`,
        undefined,
        200,
        token,
      );
      const blocked = events.filter((event) => event.type === "job.blocked");
      assert.equal(blocked.length, 1);
      assert.deepEqual(blocked[0].data.data, data);
    },
  );

  await parent.test(
    "AT2 — the same session output at an on_uncertainty node still asks",
    async (t) => {
      const { createClaudeCodeDispatch } =
        await loadModule<typeof DispatchModule>(DISPATCH_MODULE);

      const workDir = mkdtempSync(path.join(tmpdir(), "cartografo-t167-asks-"));
      t.after(() => {
        rmSync(workDir, { recursive: true, force: true });
      });

      // The DEFAULT case, spelled out: the node declares the policy every graph
      // written before this ticket has implicitly.
      const versionId = await registerGraph(
        baseUrl,
        token,
        graphWithPolicy("travessia-t167-at2", "implementar", "on_uncertainty"),
      );
      const job = await api<Work>(
        baseUrl,
        "POST",
        "/v1/jobs",
        {
          title: "a ticket on a node that asks the way it always asked",
          entry_node_id: "implementar",
          execution_id: 1672,
          graph_version_id: versionId,
        },
        201,
        token,
      );

      const { doFetch, calls } = spy();
      await createClaudeCodeDispatch({
        urlBase: baseUrl,
        token,
        doFetch,
        engines: claudeOnly(fakeAdapter()),
        worktrees: fakeWorktrees(workDir),
        timeoutSeconds: 60,
        envOverrides: { FAKE_ENGINE_LINES: linesWithBlock() },
      })(job.id);

      const asked = posted(calls, "/v1/input-requests");
      assert.equal(asked.length, 1, "the cycle t106 built has to be untouched by this ticket");
      assert.equal(asked[0].question, ESCALATION.question);
      assert.deepEqual(
        posted(calls, `/v1/jobs/${job.id}/blocks`),
        [],
        "the block of an ordinary question comes from the control plane, not from the runner",
      );

      const questions = await questionsOf(job.id);
      assert.equal(questions.length, 1);
      assert.equal(questions[0].status, "pending");
    },
  );

  await parent.test(
    "AT3 — a routing question at a never node goes through /blocks too",
    async (t) => {
      const { createClaudeCodeDispatch } =
        await loadModule<typeof DispatchModule>(DISPATCH_MODULE);

      const workDir = mkdtempSync(path.join(tmpdir(), "cartografo-t167-route-"));
      t.after(() => {
        rmSync(workDir, { recursive: true, force: true });
      });

      const versionId = await registerGraph(
        baseUrl,
        token,
        graphWithPolicy("travessia-t167-at3", "conferir", "never"),
      );
      const job = await api<Work>(
        baseUrl,
        "POST",
        "/v1/jobs",
        {
          title: "a ticket on a gate that cannot route and has nobody to ask",
          entry_node_id: "conferir",
          execution_id: 1673,
          graph_version_id: versionId,
        },
        201,
        token,
      );

      const { doFetch, calls } = spy();
      // "escala" is declared by the gate's own output schema and has no edge:
      // the wiring has no rule to apply, and at a never node it has nobody to
      // ask for one either.
      await createClaudeCodeDispatch({
        urlBase: baseUrl,
        token,
        doFetch,
        engines: claudeOnly(fakeAdapter()),
        worktrees: fakeWorktrees(workDir),
        resolveInput: gateInput,
        timeoutSeconds: 60,
        envOverrides: { FAKE_ENGINE_LINES: linesWithResult("escala") },
      })(job.id);

      assert.deepEqual(posted(calls, "/v1/input-requests"), []);
      assert.deepEqual(
        calls
          .filter((call) => call.method === "POST" && call.route.endsWith("/transitions"))
          .map((call) => (call.body as { to_node_id: string }).to_node_id),
        [],
        "an unroutable result still moves nothing",
      );

      const blocks = posted(calls, `/v1/jobs/${job.id}/blocks`);
      assert.equal(blocks.length, 1);
      const reason = String(blocks[0].reason);
      assert.ok(reason.includes("conferir"), reason);
      assert.ok(reason.includes("escala"), reason);

      assert.deepEqual(await questionsOf(job.id), []);
      const after = await api<Work>(
        baseUrl,
        "GET",
        `/v1/jobs/${job.id}`,
        undefined,
        200,
        token,
      );
      assert.equal(after.blocked, true);
      assert.equal(after.current_node_id, "conferir");
    },
  );
});

// --- t166: per-node model selection ------------------------------------------

/**
 * A `work` node that may declare an engine, a model, both or neither.
 *
 * Separate from `node()` above on purpose: that one is the t141 routing
 * fixture and its two callers care about engines, not models. Growing its
 * signature would make every routing test read as if it were about this ticket.
 */
function modelNode(
  id: string,
  declared: { engine?: string; model?: string } = {},
): Record<string, unknown> {
  return {
    id,
    role: "desenvolvedor",
    node_type: "work",
    description: `Node ${id} of the model-selection proof.`,
    skill_ref: skillPin(WORK_SKILL),
    contract: contract(),
    ...(declared.engine === undefined ? {} : { engine: declared.engine }),
    ...(declared.model === undefined ? {} : { model: declared.model }),
  };
}

/** Two nodes on one edge: the first declares nothing, the second may. */
function modelGraph(
  className: string,
  declared: { engine?: string; model?: string },
): Record<string, unknown> {
  return {
    problem_class: className,
    lineage: { type: "base" },
    metadata: {
      name: "Per-node model-selection proof",
      description: "Two work nodes on one edge, one of them declaring a model.",
      schema_version: "1.0.0",
      created_at: "2026-08-16",
      source: "fixture of t166",
    },
    nodes: [modelNode("implementar"), modelNode("revisar", declared)],
    edges: [{ from: "implementar", to: "revisar", condition: "sempre" }],
    initial_node: "implementar",
    final_nodes: ["revisar"],
    // `pedido` is what `do-crossing` requires at the top of `input`,
    // and a class field is exactly how the projection publishes such a scalar
    // (t168, t253). Declared since t278, which refuses at import a node whose
    // pinned skill requires a key the class never declared.
    custom_fields: [{ name: "pedido", type: "string", required_at: null }],
  };
}

/** Registers a graph and hands back BOTH ids — the proposal needs the lineage. */
async function registerLineage(
  baseUrl: string,
  token: string,
  document: Record<string, unknown>,
): Promise<{ graphId: string; versionId: string }> {
  // Same reason as `registerGraph` above: an unchecked version carries no job.
  await resolvePins(baseUrl, token, document);

  const registered = await api<{
    graph: { id: string };
    graph_version: { id: string };
  }>(baseUrl, "POST", "/v1/graphs", document, 201, token);
  return { graphId: registered.graph.id, versionId: registered.graph_version.id };
}

/**
 * The adapter every test below runs, wrapped so the `SessionSpec` it received
 * can be read back.
 *
 * The spec and not the argv, deliberately: what FR5 claims is that the DISPATCH
 * puts the node's model on the spec, and `command.test.ts` already owns the
 * other half — that a spec carrying a model becomes `--model <value>`. Asserting
 * the argv here would prove the two halves at once and leave neither of them
 * located when it breaks.
 */
function capturingAdapter(seen: SessionSpec[]): EngineAdapter {
  const inner = fakeAdapter();
  return {
    engineName: inner.engineName,
    startSession: (spec, listener) => {
      seen.push(spec);
      return inner.startSession(spec, listener);
    },
    getStatus: (id) => inner.getStatus(id),
    cancel: (id, status) => inner.cancel(id, status),
    capabilities: () => inner.capabilities(),
    verifyCli: () => inner.verifyCli(),
  };
}

test("t166 — the model is resolved from the node the work is standing on", async (parent) => {
  const { baseUrl, token } = await bootUnpatched(parent);
  await registerSkill(baseUrl, token, WORK_SKILL);

  /** Dispatches one work on `revisar` of the given version, capturing the spec. */
  const dispatchOn = async (
    t: TestHook,
    options: { versionId: string; executionId: number; title: string },
  ): Promise<SessionSpec> => {
    const { createClaudeCodeDispatch } =
      await loadModule<typeof DispatchModule>(DISPATCH_MODULE);

    const workDir = mkdtempSync(
      path.join(tmpdir(), `cartografo-t166-${options.executionId}-`),
    );
    t.after(() => {
      rmSync(workDir, { recursive: true, force: true });
    });

    const work = await api<Work>(
      baseUrl,
      "POST",
      "/v1/jobs",
      {
        title: options.title,
        entry_node_id: "revisar",
        execution_id: options.executionId,
        graph_version_id: options.versionId,
      },
      201,
      token,
    );

    const seen: SessionSpec[] = [];
    await createClaudeCodeDispatch({
      urlBase: baseUrl,
      token,
      engines: {
        "claude-code": {
          adapter: capturingAdapter(seen),
          decodeSessionText: decodeClaudeCodeSessionText,
        },
      },
      worktrees: fakeWorktrees(workDir),
      timeoutSeconds: 60,
      envOverrides: {
        FAKE_ENGINE_RECORD: path.join(workDir, "dispatch.json"),
        FAKE_ENGINE_LINES: linesWithoutBlock(),
      },
    })(work.id);

    assert.equal(seen.length, 1, "exactly one session per dispatch");
    return seen[0]!;
  };

  await parent.test(
    "AT — a node declaring model dispatches a SessionSpec carrying it",
    async (t) => {
      const { versionId } = await registerLineage(
        baseUrl,
        token,
        modelGraph("model-choice-declared", { model: "claude-haiku-4-5" }),
      );

      const spec = await dispatchOn(t, {
        versionId,
        executionId: 1660,
        title: "a ticket whose node declares a model",
      });

      assert.equal(spec.model, "claude-haiku-4-5");
    },
  );

  await parent.test(
    "AT — a node declaring no model dispatches a SessionSpec with model undefined",
    async (t) => {
      const { versionId } = await registerLineage(
        baseUrl,
        token,
        modelGraph("model-choice-absent", {}),
      );

      const spec = await dispatchOn(t, {
        versionId,
        executionId: 1661,
        title: "a ticket whose node declares no model",
      });

      // `undefined`, never a hardcoded fallback: "absence has a name" for every
      // other optional field of the spec, and the engine's own default is the
      // name this one has.
      assert.equal(spec.model, undefined);
      assert.ok(
        !Object.values(spec).includes("claude-haiku-4-5"),
        "a default leaked into the spec from somewhere",
      );
    },
  );

  await parent.test(
    "AT — an empty or non-string model on the node is the same as declaring none",
    async (t) => {
      const { versionId } = await registerLineage(
        baseUrl,
        token,
        modelGraph("model-choice-empty", { model: "   " }),
      );

      const spec = await dispatchOn(t, {
        versionId,
        executionId: 1662,
        title: "a ticket whose node declares a blank model",
      });

      assert.equal(
        spec.model,
        undefined,
        "blank is not a model identifier: it would reach the CLI as an empty --model",
      );
    },
  );

  await parent.test(
    "AT — the dispatch under the version a proposal wrote picks up the new model",
    async (t) => {
      const { graphId, versionId } = await registerLineage(
        baseUrl,
        token,
        modelGraph("model-choice-proposed", {}),
      );

      // The whole point of the ticket, end to end: `model` is graph DATA, so
      // changing it is a proposal — apply → soundness → new version → pointer
      // (D15) — and not a runner flag somebody edits on the machine.
      // `null` and not `undefined` on the before-side: JSON has no `undefined`,
      // and `change_node_field` demands `from` be present.
      const swap = {
        type: "change_node_field",
        node_id: "revisar",
        field: "model",
        from: null,
        to: "claude-haiku-4-5",
        inverse: {
          type: "change_node_field",
          node_id: "revisar",
          field: "model",
          from: "claude-haiku-4-5",
          to: null,
        },
      };
      const created = await api<{ proposal: { id: number } }>(
        baseUrl,
        "POST",
        "/v1/proposals",
        {
          graph_id: graphId,
          target_version: versionId,
          operations: [swap],
          evidence: { source: "telemetry", observation: "the gate does not need the big model" },
          expected_metric: {
            nome: "custo_por_travessia",
            direcao: "cai",
            de: 1,
            para: 0.4,
          },
        },
        201,
        token,
      );
      await api(baseUrl, "POST", `/v1/proposals/${created.proposal.id}/approve`, {}, 200, token);
      const applied = await api<{ graph_version: { id: string } }>(
        baseUrl,
        "POST",
        `/v1/proposals/${created.proposal.id}/apply`,
        {},
        200,
        token,
      );
      assert.notEqual(applied.graph_version.id, versionId, "applying writes a NEW version");

      const after = await dispatchOn(t, {
        versionId: applied.graph_version.id,
        executionId: 1663,
        title: "a ticket under the version the proposal wrote",
      });
      assert.equal(after.model, "claude-haiku-4-5");

      // ...and the version the proposal targeted is untouched, which is what
      // "frozen during execution, versioned between executions" means: a work
      // still traversing the old version keeps the model it started with.
      const before = await dispatchOn(t, {
        versionId,
        executionId: 1664,
        title: "a ticket that stayed on the previous version",
      });
      assert.equal(before.model, undefined);
    },
  );
});

// --- t172: the tokens and the models a session really spent -----------------

/**
 * The `/finish` body of one dispatch whose adapter ended however the case says.
 *
 * The stub is {@link recordingAdapter}, unchanged and shared with t163, for the
 * reason that ticket already recorded: what is under test is not the parsing (the
 * conformance suite owns that, against the real frame shape) but what the
 * DISPATCH does with a detail it was handed. A fake engine would prove the two
 * halves at once and locate neither when one breaks.
 */
test('t172 — the tokens and the models the adapter reported reach the finish call', async (parent) => {
  const { createClaudeCodeDispatch } =
    await loadModule<typeof DispatchModule>(DISPATCH_MODULE);
  const { baseUrl, token } = await bootUnpatched(parent);

  /** The `/finish` body of one dispatch, plus the session it closed. */
  const finishBodyOf = async (
    t: TestHook,
    executionId: number,
    detail: SessionFinishDetail | undefined,
  ): Promise<{ body: Record<string, unknown>; sessionId: number }> => {
    const workDir = mkdtempSync(
      path.join(tmpdir(), `cartografo-t172-${String(executionId)}-`),
    );
    t.after(() => {
      rmSync(workDir, { recursive: true, force: true });
    });

    const work = await api<Work>(
      baseUrl,
      "POST",
      "/v1/jobs",
      {
        title: "a ticket that reports usage and model",
        entry_node_id: "implementar",
        execution_id: executionId,
      },
      201,
      token,
    );

    const bodies: Array<{ route: string; body: unknown }> = [];
    const doFetch: typeof fetch = async (input, init) => {
      bodies.push({
        route: String(input).slice(baseUrl.length),
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      });
      return fetch(input, init);
    };

    const probe = recordingAdapter({
      status: "completed",
      exitCode: 0,
      ...(detail === undefined ? {} : { detail }),
    });

    await createClaudeCodeDispatch({
      urlBase: baseUrl,
      token,
      doFetch,
      engines: {
        "claude-code": {
          adapter: probe.adapter,
          decodeSessionText: decodeClaudeCodeSessionText,
        },
      },
      worktrees: fakeWorktrees(workDir),
      timeoutSeconds: 60,
    })(work.id);

    const call = bodies.find((candidate) => candidate.route.endsWith("/finish"));
    assert.ok(call, "the dispatch never called PATCH /v1/sessions/:id/finish");
    const id = Number(/\/v1\/sessions\/(\d+)\/finish$/.exec(call.route)?.[1]);
    return { body: call.body as Record<string, unknown>, sessionId: id };
  };

  const USAGE = {
    input_tokens: 2,
    output_tokens: 5,
    cache_creation_input_tokens: 3022,
    cache_read_input_tokens: 15688,
  };

  await parent.test(
    "AT — a reported usage and model land in the finish body, value for value",
    async (t) => {
      const { body, sessionId } = await finishBodyOf(t, 1720, {
        usage: USAGE,
        models: ["claude-haiku-4-5-20251001", "claude-sonnet-5"],
      });

      assert.deepEqual(body.usage, USAGE, "the four counts cross untouched");
      assert.deepEqual(body.models, ["claude-haiku-4-5-20251001", "claude-sonnet-5"]);

      // ...and the control plane accepted them: a body the schema refuses would
      // have been a 400 the dispatch swallows into `finishFailure`, and the row
      // would read `null` with every assertion above still green.
      // Read by property and never destructured. The reason used to be that the
      // wire key was Portuguese and a local binding of it would have been an
      // identifier D18 forbids here; the route answers `sessions` since the
      // document tree was renamed, so what is left is only the habit.
      const listed = await api<{ sessions: Session[] }>(
        baseUrl,
        "GET",
        `/v1/sessions?execution_id=1720`,
        undefined,
        200,
        token,
      );
      const stored = listed.sessions.find((session) => session.id === sessionId);
      assert.ok(stored, "the session the dispatch closed is not in the projection");
      assert.deepEqual(stored.usage, USAGE);
      assert.deepEqual(stored.models, ["claude-haiku-4-5-20251001", "claude-sonnet-5"]);
    },
  );

  await parent.test(
    "AT — an adapter that reported neither sends usage: null and models: null",
    async (t) => {
      const { body } = await finishBodyOf(t, 1721, undefined);

      // Present-and-null, never absent: the same posture `timeout_reason` has
      // had since t163. An absent key and a null one read the same to the
      // server, and differently to whoever is reading the runner's calls.
      assert.ok("usage" in body, "the key has to be sent, not omitted");
      assert.ok("models" in body, "the key has to be sent, not omitted");
      assert.equal(body.usage, null);
      assert.equal(body.models, null);
      assert.notEqual(body.usage, 0, "absence never collapses into zero");
    },
  );
});

// --- t175: the work item's tier reaches the SessionSpec -----------------------

/**
 * The dispatch sets `modelTier` from the job, once, for whichever engine the
 * node resolved to.
 *
 * The spec and not the argv, for the same reason the t166 block above gives:
 * what this ticket claims here is that the DISPATCH carries the job's tier onto
 * the session it opens, and `command.test.ts` / `codex-command.test.ts` already
 * own the other half — that a spec carrying a tier becomes the right flag, or
 * deliberately no flag at all. Asserting the argv here would prove two halves
 * at once and locate neither when it breaks.
 *
 * The `tier: null` case is the one that would rot quietly: an unclassified job
 * has to produce a spec with NO `modelTier` key at all, not one whose value is
 * `undefined`. `buildCommand` reads absence, not falsiness — the same
 * conditional-spread discipline `envOverrides` and `permissions` already follow.
 */
test("t175 — the tier of the work item becomes the SessionSpec's modelTier", async (parent) => {
  const { baseUrl, token } = await bootUnpatched(parent);
  await registerSkill(baseUrl, token, WORK_SKILL);

  /** Dispatches one work carrying `tier`, and hands back the spec it produced. */
  const dispatchWithTier = async (
    t: TestHook,
    options: { versionId: string; executionId: number; title: string; tier: string | null },
  ): Promise<SessionSpec> => {
    const { createClaudeCodeDispatch } =
      await loadModule<typeof DispatchModule>(DISPATCH_MODULE);

    const workDir = mkdtempSync(
      path.join(tmpdir(), `cartografo-t175-${options.executionId}-`),
    );
    t.after(() => {
      rmSync(workDir, { recursive: true, force: true });
    });

    const work = await api<Work>(
      baseUrl,
      "POST",
      "/v1/jobs",
      {
        title: options.title,
        entry_node_id: "revisar",
        execution_id: options.executionId,
        graph_version_id: options.versionId,
        // Absent, not null: `POST /v1/jobs` treats both as unclassified, and
        // sending the key at all would prove less about the default path.
        ...(options.tier === null ? {} : { tier: options.tier }),
      },
      201,
      token,
    );

    const seen: SessionSpec[] = [];
    await createClaudeCodeDispatch({
      urlBase: baseUrl,
      token,
      engines: {
        "claude-code": {
          adapter: capturingAdapter(seen),
          decodeSessionText: decodeClaudeCodeSessionText,
        },
      },
      worktrees: fakeWorktrees(workDir),
      timeoutSeconds: 60,
      envOverrides: {
        FAKE_ENGINE_RECORD: path.join(workDir, "dispatch.json"),
        FAKE_ENGINE_LINES: linesWithoutBlock(),
      },
    })(work.id);

    assert.equal(seen.length, 1, "exactly one session per dispatch");
    return seen[0]!;
  };

  await parent.test("AT — a trivial job dispatches modelTier: 'trivial'", async (t) => {
    const { versionId } = await registerLineage(
      baseUrl,
      token,
      modelGraph("tier-trivial", {}),
    );

    const spec = await dispatchWithTier(t, {
      versionId,
      executionId: 1750,
      title: "a ticket triaged as trivial",
      tier: "trivial",
    });

    assert.equal(spec.modelTier, "trivial");
  });

  await parent.test("AT — a standard job dispatches modelTier: 'standard'", async (t) => {
    const { versionId } = await registerLineage(
      baseUrl,
      token,
      modelGraph("tier-standard", {}),
    );

    const spec = await dispatchWithTier(t, {
      versionId,
      executionId: 1751,
      title: "a ticket triaged as standard",
      tier: "standard",
    });

    assert.equal(spec.modelTier, "standard");
  });

  await parent.test(
    "AT — an unclassified job dispatches a spec with no modelTier key at all",
    async (t) => {
      const { versionId } = await registerLineage(
        baseUrl,
        token,
        modelGraph("tier-absent", {}),
      );

      const spec = await dispatchWithTier(t, {
        versionId,
        executionId: 1752,
        title: "a ticket nobody triaged",
        tier: null,
      });

      assert.ok(
        !("modelTier" in spec),
        "a `modelTier: undefined` key is still a key, and absence is what the adapters read",
      );
    },
  );

  await parent.test(
    "AT — the tier does not disturb the model the node declared",
    async (t) => {
      // The two travel together and answer different questions: `model` is what
      // the GRAPH pinned for this node (t166), `modelTier` is what the intake
      // said this work costs. The dispatch forwards both; deciding between them
      // is the adapter's job, below boundary 1, where the model names live.
      const { versionId } = await registerLineage(
        baseUrl,
        token,
        modelGraph("tier-with-model", { model: "claude-opus-5" }),
      );

      const spec = await dispatchWithTier(t, {
        versionId,
        executionId: 1753,
        title: "a trivial ticket on a node that pinned a model",
        tier: "trivial",
      });

      assert.equal(spec.model, "claude-opus-5", "the node's pin survives the tier");
      assert.equal(spec.modelTier, "trivial", "and the tier survives the pin");
    },
  );
});

// --- t204: the placeholders resolve, or no session opens ---------------------

/** The bundle whose manifests actually carry `{{input.<caminho>}}` placeholders. */
const BETS_SKILLS_DIR = path.join(
  REPO_ROOT,
  "factory-graphs",
  "asymmetric-bets",
  "skills",
);

/** The crossing fixture of t116, whose steps are hand-authored node inputs. */
const BETS_FIXTURE = path.join(
  REPO_ROOT,
  "tests",
  "fixtures",
  "asymmetric-bets-crossing.fixture.json",
);

/** The title the fixture carries, and the string a resolved prompt shows. */
const CROSSING_TITLE = "ASSET-1 sample crossing";

/**
 * The `collect-fundamentals` input the t116 fixture hand-authored.
 *
 * Read from the committed fixture instead of typed here: what these two cases
 * prove is that a REAL manifest resolves against a REAL input, and an input
 * retyped in the test would be a shape nobody else has to keep working.
 *
 * The frame keys are `crossing`/`node`/`input` since t308, which rebuilt the
 * fixture in English and dropped the invented thesis it used to carry.
 */
function fundamentalsInput(): Record<string, unknown> {
  const fixture = JSON.parse(readFileSync(BETS_FIXTURE, "utf8")) as {
    crossing: { node: string; input: Record<string, unknown> }[];
  };
  const step = fixture.crossing.find(
    (entry) => entry.node === "collect-fundamentals",
  );
  assert.ok(step !== undefined, "the fixture has no collect-fundamentals step");
  return step.input;
}

/** One committed factory manifest of the bets bundle. */
function factoryManifest(skillId: string): Record<string, unknown> {
  const file = path.join(BETS_SKILLS_DIR, `${skillId}.json`);
  assert.ok(existsSync(file), `artifact does not exist: ${file}`);
  return JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
}

/**
 * The traversal fixture, with one node repinned to a manifest that has
 * placeholders.
 *
 * `publicar` is the node that gets repinned because it is the graph's final
 * node: a dispatch that lands there opens a session and stops, with no
 * transition to assert around: the subject here is the prompt, not the routing.
 */
function placeholderGraph(
  className: string,
  manifest: Record<string, unknown>,
): Record<string, unknown> {
  const document = traversalGraph(className);
  const nodes = document.nodes as Array<Record<string, unknown>>;
  return {
    ...document,
    nodes: nodes.map((node) =>
      node.id === "publicar"
        ? {
            ...node,
            skill_ref: {
              id: manifest.id,
              version: manifest.version,
              hash: manifest.hash,
            },
          }
        : node,
    ),
  };
}

test("t204 — a skill's placeholders resolve into the session, or nothing opens", async (parent) => {
  const { baseUrl, token } = await bootUnpatched(parent);

  // ONE boot for the two subtests, the same economy the t141 block above
  // documents: a control plane per test is what made the conformance kit's C4
  // miss its settle window.
  const manifest = factoryManifest("collect-fundamentals");
  await api(baseUrl, "POST", "/v1/skills", manifest, 201, token);

  await parent.test(
    "AT19 — a resolved input reaches the session, with no token left behind",
    async (t) => {
      const { createClaudeCodeDispatch } =
        await loadModule<typeof DispatchModule>(DISPATCH_MODULE);

      const workDir = mkdtempSync(
        path.join(tmpdir(), "cartografo-t204-resolved-"),
      );
      const record = path.join(workDir, "dispatch-with-input.json");
      t.after(() => {
        rmSync(workDir, { recursive: true, force: true });
      });

      // The other two nodes still pin the traversal fixture's own manifests,
      // which this block does not register: the version is `unchecked`, so the
      // job goes in before it exists (t283). What the case is about — the
      // placeholders of the skill on `publicar` — is untouched by that.
      const job = await jobBeforeVersion(
        baseUrl,
        token,
        placeholderGraph("travessia-t204-at19", manifest),
        {
          title: "a ticket on a node whose skill carries a placeholder",
          entry_node_id: "publicar",
          execution_id: 2041,
        },
      );

      const inputs: string[] = [];
      await createClaudeCodeDispatch({
        urlBase: baseUrl,
        token,
        engines: claudeOnly(fakeAdapter()),
        worktrees: fakeWorktrees(workDir),
        timeoutSeconds: 60,
        // Asynchronous since t259: the production default is an HTTP call to
        // `GET /v1/jobs/:id/context`, and the seam took its signature.
        resolveInput: (dispatched, resolved) => {
          inputs.push(`${dispatched.id}:${resolved.node.id}`);
          return Promise.resolve(fundamentalsInput());
        },
        envOverrides: {
          FAKE_ENGINE_RECORD: record,
          FAKE_ENGINE_LINES: linesWithoutBlock(),
        },
      })(job.id);

      assert.deepEqual(
        inputs,
        [`${job.id}:publicar`],
        "the input is assembled once per dispatch, for the node being dispatched",
      );

      // The argv is the channel: `buildCommand` puts `instructions` on it, so
      // what the process received IS what the session was told.
      const argv = (
        JSON.parse(readFileSync(record, "utf8")) as FakeRecord
      ).argv.join("\n");

      assert.ok(
        argv.includes(CROSSING_TITLE),
        "the resolved title has to be in the text the session was given",
      );
      assert.ok(
        !argv.includes("{{"),
        "and not one placeholder may survive into a prompt",
      );
    },
  );

  await parent.test(
    "AT20 — with nothing to resolve against, the dispatch blocks before any session",
    async (t) => {
      const { createClaudeCodeDispatch, UnresolvedPlaceholderError } =
        await loadModule<typeof DispatchModule>(DISPATCH_MODULE);
      assert.equal(
        typeof UnresolvedPlaceholderError,
        "function",
        "artifact does not exist yet: UnresolvedPlaceholderError",
      );

      const workDir = mkdtempSync(
        path.join(tmpdir(), "cartografo-t204-closes-"),
      );
      const record = path.join(workDir, "never-dispatched.json");
      t.after(() => {
        rmSync(workDir, { recursive: true, force: true });
      });

      const job = await jobBeforeVersion(
        baseUrl,
        token,
        placeholderGraph("travessia-t204-at20", manifest),
        {
          title: "a ticket whose input nobody assembles",
          entry_node_id: "publicar",
          execution_id: 2042,
        },
      );

      const calls: { method: string; route: string }[] = [];
      const doFetch: typeof fetch = async (input, init) => {
        calls.push({
          method: init?.method ?? "GET",
          route: String(input).slice(baseUrl.length),
        });
        return fetch(input, init);
      };

      // No `resolveInput`: production wiring, which resolves `{}` — the honest
      // state until the node-input-assembly ticket exists.
      const dispatch = createClaudeCodeDispatch({
        urlBase: baseUrl,
        token,
        doFetch,
        engines: claudeOnly(fakeAdapter()),
        worktrees: fakeWorktrees(workDir),
        timeoutSeconds: 60,
        envOverrides: {
          FAKE_ENGINE_RECORD: record,
          FAKE_ENGINE_LINES: linesWithoutBlock(),
        },
      });

      const outcome = await dispatch(job.id);
      if (!outcome.blocked) {
        assert.fail("a placeholder that does not resolve blocks the work (t252)");
      }
      assert.ok(
        outcome.reason.includes("publicar") &&
          outcome.reason.includes(String(manifest.id)),
        `the reason has to name the node and the skill, and it reads: ${outcome.reason}`,
      );

      assert.deepEqual(
        calls.filter(
          (call) => call.method === "POST" && call.route === "/v1/sessions",
        ),
        [],
        "POST /v1/sessions must never be reached for a placeholder that does not resolve",
      );
      assert.ok(
        !existsSync(record),
        "and no engine process may have been spawned",
      );

      const sessions = await api<{ sessions: Session[] }>(
        baseUrl,
        "GET",
        "/v1/sessions?execution_id=2042",
        undefined,
        200,
        token,
      );
      assert.equal(sessions.sessions.length, 0);

      // Until t252 this asserted the OPPOSITE — "no block of its own" — and the
      // refusal travelled up through the controller's `finally` instead. That
      // is exactly the loop t252 closes: nothing about this failure changes
      // between one tick and the next, so the retry was infinite and silent.
      const blocks = calls.filter(
        (call) => call.method === "POST" && call.route.endsWith("/blocks"),
      );
      assert.equal(blocks.length, 1, "exactly one block is posted, by exactly one owner");

      const after = await api<Work>(
        baseUrl,
        "GET",
        `/v1/jobs/${job.id}`,
        undefined,
        200,
        token,
      );
      assert.equal(after.blocked, true);
      assert.equal(after.block_reason, outcome.reason);
    },
  );
});

/**
 * The t156 discipline, at the one place left that could regress it (t193).
 *
 * `control-plane-client.ts` reads the status before it decodes the body since
 * t156, and its own test pins that. This module used to have a second,
 * hand-rolled `call()` that decoded FIRST and checked the status three lines
 * later — so the same 502 from the same proxy came out of the other client as
 * an `ControlPlaneClientError` and out of this one as a raw `SyntaxError`, which
 * carries neither the status nor the text.
 *
 * The first call of a dispatch is the one under test because it is the one a
 * broken intermediary meets first, and because a dispatch that fails there has
 * opened nothing: no worktree, no session, no engine process.
 */
const HTML_502 = "<html>502 Bad Gateway</html>";

test("t193 — a non-JSON error body is an ControlPlaneClientError, never a raw SyntaxError", async (t) => {
  const { createClaudeCodeDispatch } = await loadModule<typeof DispatchModule>(
    DISPATCH_MODULE,
  );
  const { ControlPlaneClientError } = await loadModule<typeof ClientModule>(
    "src/controller/control-plane-client.ts",
  );

  const workDir = mkdtempSync(path.join(tmpdir(), "cartografo-t193-502-"));
  t.after(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  const routes: string[] = [];
  const doFetch: typeof fetch = async (input) => {
    routes.push(String(input));
    return new Response(HTML_502, {
      status: 502,
      headers: { "content-type": "text/html" },
    });
  };

  const dispatch = createClaudeCodeDispatch({
    urlBase: "http://127.0.0.1:4317",
    token: "ct_qualquer",
    doFetch,
    engines: claudeOnly(fakeAdapter()),
    worktrees: fakeWorktrees(workDir),
  });

  await assert.rejects(
    async () => dispatch(193),
    (error: unknown) => {
      assert.ok(
        error instanceof ControlPlaneClientError,
        `expected ControlPlaneClientError, got ${error instanceof Error ? error.name : String(error)}`,
      );
      assert.equal(error.status, 502);
      assert.equal(
        error.body,
        HTML_502,
        "the raw text is what is left for whoever logs it: whoever answered was not the control plane",
      );
      return true;
    },
  );

  assert.deepEqual(
    routes,
    ["http://127.0.0.1:4317/v1/jobs/193"],
    "it stops on the first call: nothing is opened before the work is even read",
  );
});

// --- t259: the production `resolveInput` is the real projection -------------

/**
 * The seam t204 left open, wired (t259, FR1).
 *
 * `resolveInput` defaulted to `{}` for four tickets — honestly, because nothing
 * assembled a node's input. t253 built that assembly and published it at
 * `GET /v1/jobs/:id/context`; what was missing was this one call. The three
 * cases below are the whole contract of the default: it asks that route through
 * the same client every other one goes through, it hands the `input` key WHOLE
 * to the renderer, a refusal from it propagates instead of blocking the work,
 * and an injected `resolveInput` still wins.
 */
test("t259 — the production resolveInput reads GET /v1/jobs/:id/context", async (parent) => {
  const { baseUrl, token } = await bootUnpatched(parent);

  await registerSkill(baseUrl, token, WORK_SKILL);
  await registerSkill(baseUrl, token, GATE_SKILL);

  /** The node this suite dispatches: `conferir` names `{{input.producao.nota}}`. */
  const NOTA = "the previous step left saida.md ready";

  /**
   * Wraps `fetch`, recording every route and optionally answering `/context`
   * itself.
   *
   * Standing in for the projection rather than producing one is deliberate:
   * what is under test here is the CALL — which route, which envelope key,
   * what happens when it refuses. That the projection itself is right is
   * `packages/core`'s own suite (t253), and that the two meet is the live
   * traversal in `test/controller/graph-traversal.e2e.test.ts`.
   */
  function contextStub(answer?: { status: number; body: unknown }): {
    doFetch: typeof fetch;
    routes: string[];
  } {
    const routes: string[] = [];
    const doFetch: typeof fetch = async (input, init) => {
      const route = String(input).slice(baseUrl.length);
      routes.push(`${init?.method ?? "GET"} ${route}`);
      if (answer !== undefined && route.endsWith("/context")) {
        return new Response(JSON.stringify(answer.body), {
          status: answer.status,
          headers: { "content-type": "application/json" },
        });
      }
      return await fetch(input, init);
    };
    return { doFetch, routes };
  }

  /** A job standing on the gate, in a class of its own. */
  async function jobOnGate(className: string, executionId: number): Promise<Work> {
    const versionId = await registerGraph(baseUrl, token, traversalGraph(className));
    return await api<Work>(
      baseUrl,
      "POST",
      "/v1/jobs",
      {
        title: "a ticket on a node whose skill reads what the previous node produced",
        entry_node_id: "conferir",
        execution_id: executionId,
        graph_version_id: versionId,
      },
      201,
      token,
    );
  }

  await parent.test(
    "t259 AT2 — the `input` envelope key reaches the renderer whole",
    async (t) => {
      const { createClaudeCodeDispatch } =
        await loadModule<typeof DispatchModule>(DISPATCH_MODULE);

      const workDir = mkdtempSync(path.join(tmpdir(), "cartografo-t259-context-"));
      t.after(() => {
        rmSync(workDir, { recursive: true, force: true });
      });

      const job = await jobOnGate("travessia-t259-at2", 2591);
      const record = path.join(workDir, "conferir.json");
      const { doFetch, routes } = contextStub({
        status: 200,
        body: { input: { producao: { nota: NOTA } } },
      });

      const outcome = await createClaudeCodeDispatch({
        urlBase: baseUrl,
        token,
        doFetch,
        engines: claudeOnly(fakeAdapter()),
        worktrees: fakeWorktrees(workDir),
        timeoutSeconds: 60,
        envOverrides: {
          FAKE_ENGINE_RECORD: record,
          FAKE_ENGINE_LINES: linesWithoutBlock(),
        },
      })(job.id);

      assert.deepEqual(outcome, { blocked: false }, "the placeholder resolved, so nothing blocks");
      assert.ok(
        routes.includes(`GET /v1/jobs/${job.id}/context`),
        `the default has to ask the projection for this job, and it asked: ${routes.join(", ")}`,
      );

      // The argv is the channel: `buildCommand` puts `instructions` on it, so
      // what the process received IS what the session was told (t204's AT19).
      const argv = (JSON.parse(readFileSync(record, "utf8")) as FakeRecord).argv.join("\n");
      assert.ok(
        argv.includes(NOTA),
        "the `input` key is handed over whole, so `{{input.producao.nota}}` resolves",
      );
      assert.ok(!argv.includes("{{input."), "and no token survives");
    },
  );

  await parent.test(
    "t259 AT2 — a refusal from /context propagates; the work is not blocked",
    async (t) => {
      const { createClaudeCodeDispatch } =
        await loadModule<typeof DispatchModule>(DISPATCH_MODULE);

      const workDir = mkdtempSync(path.join(tmpdir(), "cartografo-t259-context-500-"));
      t.after(() => {
        rmSync(workDir, { recursive: true, force: true });
      });

      const job = await jobOnGate("travessia-t259-at2-500", 2592);
      const { doFetch, routes } = contextStub({
        status: 500,
        body: { error: "erro_interno" },
      });

      // Not one of the five patterns `pre-session-failure.ts` recognizes, so it
      // is not reclassified into a block: a 5xx heals itself, and the tick loop
      // is the right handler for it.
      await assert.rejects(
        async () =>
          createClaudeCodeDispatch({
            urlBase: baseUrl,
            token,
            doFetch,
            engines: claudeOnly(fakeAdapter()),
            worktrees: fakeWorktrees(workDir),
            timeoutSeconds: 60,
            envOverrides: { FAKE_ENGINE_LINES: linesWithoutBlock() },
          })(job.id),
      );

      assert.deepEqual(
        routes.filter((route) => route.endsWith("/blocks")),
        [],
        "a transient refusal may never stop the work",
      );
      assert.equal(
        (await api<Work>(baseUrl, "GET", `/v1/jobs/${job.id}`, undefined, 200, token)).blocked,
        false,
      );
    },
  );

  await parent.test("t259 AT2 — an injected resolveInput still wins", async (t) => {
    const { createClaudeCodeDispatch } =
      await loadModule<typeof DispatchModule>(DISPATCH_MODULE);

    const workDir = mkdtempSync(path.join(tmpdir(), "cartografo-t259-injected-"));
    t.after(() => {
      rmSync(workDir, { recursive: true, force: true });
    });

    const job = await jobOnGate("travessia-t259-at2-injected", 2593);
    const record = path.join(workDir, "conferir.json");
    const { doFetch, routes } = contextStub();

    await createClaudeCodeDispatch({
      urlBase: baseUrl,
      token,
      doFetch,
      engines: claudeOnly(fakeAdapter()),
      worktrees: fakeWorktrees(workDir),
      timeoutSeconds: 60,
      resolveInput: () => Promise.resolve({ producao: { nota: "it came from the test" } }),
      envOverrides: {
        FAKE_ENGINE_RECORD: record,
        FAKE_ENGINE_LINES: linesWithoutBlock(),
      },
    })(job.id);

    assert.deepEqual(
      routes.filter((route) => route.endsWith("/context")),
      [],
      "an overridden seam does not also call the default's route",
    );

    const argv = (JSON.parse(readFileSync(record, "utf8")) as FakeRecord).argv.join("\n");
    assert.ok(argv.includes("it came from the test"));
  });
});

/**
 * The executor environment, merged into the input right before it renders
 * (t270 Half B).
 *
 * Two of the values `software-development` asks its nodes for are facts
 * about the MACHINE and not about the graph — the path of the test bench and
 * the commit the verification runs against — and the control plane's database
 * is exactly the wrong place for either (D1). So the dispatch gains a second
 * seam beside `resolveInput`, and this is the whole of what it decides: what
 * reaches `renderSkillInstructions` is `{...projected, ...executorEnv}`.
 *
 * Executor keys win on collision, and that is not a tie-break by convenience:
 * they are local ground truth about a filesystem and a `HEAD` that the
 * projection cannot have, so a projection that carried the same key is
 * carrying a stale copy of it.
 *
 * The channel under test is the ARGV, as everywhere else in this file: what the
 * process received is what the session was told.
 */
test("t270 — the executor environment merges into the input, and wins on a collision", async (parent) => {
  const { baseUrl, token } = await bootUnpatched(parent);

  await registerSkill(baseUrl, token, WORK_SKILL);
  await registerSkill(baseUrl, token, GATE_SKILL);

  /** What the control plane would project for the gate. */
  const FROM_PROJECTION = "this came from the control plane projection";
  /** ...and what only the machine running the session can know. */
  const FROM_EXECUTOR = "this came from the test bench of this machine";

  /** A job standing on the gate, in a class of its own. */
  async function jobOnGate(className: string, executionId: number): Promise<Work> {
    const versionId = await registerGraph(baseUrl, token, traversalGraph(className));
    return await api<Work>(
      baseUrl,
      "POST",
      "/v1/jobs",
      {
        title: "a ticket on a node that reads what only the executor machine knows",
        entry_node_id: "conferir",
        execution_id: executionId,
        graph_version_id: versionId,
      },
      201,
      token,
    );
  }

  /**
   * Dispatches the gate with both seams wired, and answers what the fake
   * session was told.
   */
  async function toldTo(
    t: { after: (fn: () => void) => void },
    label: string,
    executionId: number,
    projected: Record<string, unknown>,
    executorEnv: Record<string, unknown>,
  ): Promise<string> {
    const { createClaudeCodeDispatch } =
      await loadModule<typeof DispatchModule>(DISPATCH_MODULE);

    const workDir = mkdtempSync(path.join(tmpdir(), `cartografo-t270-${label}-`));
    t.after(() => {
      rmSync(workDir, { recursive: true, force: true });
    });

    const job = await jobOnGate(`travessia-t270-${label}`, executionId);
    const record = path.join(workDir, "conferir.json");

    const outcome = await createClaudeCodeDispatch({
      urlBase: baseUrl,
      token,
      engines: claudeOnly(fakeAdapter()),
      worktrees: fakeWorktrees(workDir),
      timeoutSeconds: 60,
      resolveInput: () => Promise.resolve(projected),
      executorEnvironment: () => Promise.resolve(executorEnv),
      envOverrides: {
        FAKE_ENGINE_RECORD: record,
        FAKE_ENGINE_LINES: linesWithoutBlock(),
      },
    })(job.id);

    assert.deepEqual(outcome, { blocked: false }, "every placeholder resolved");
    return (JSON.parse(readFileSync(record, "utf8")) as FakeRecord).argv.join("\n");
  }

  await parent.test("t270 AT — an executor key is enough on its own", async (t) => {
    // The projection carries nothing at all, which is what a bench-only value
    // looks like: `banco_de_testes.caminho` has no projection source and never
    // will (D1).
    const argv = await toldTo(t, "executor-only", 2702, {}, {
      producao: { nota: FROM_EXECUTOR },
    });

    assert.ok(argv.includes(FROM_EXECUTOR), "the executor's keys reach the renderer");
    assert.ok(!argv.includes("{{input."), "and no token survives");
  });

  await parent.test("t270 AT — a projected key survives the merge untouched", async (t) => {
    const argv = await toldTo(t, "projection-only", 2703, {
      producao: { nota: FROM_PROJECTION },
    }, {
      banco_de_testes: { caminho: "/srv/benches/cartografo" },
    });

    assert.ok(
      argv.includes(FROM_PROJECTION),
      "an executor environment that says nothing about a key may not erase it",
    );
    assert.ok(!argv.includes("{{input."));
  });

  await parent.test("t270 AT — on a collision the executor wins", async (t) => {
    const argv = await toldTo(t, "collision", 2704, {
      producao: { nota: FROM_PROJECTION },
    }, {
      producao: { nota: FROM_EXECUTOR },
    });

    assert.ok(argv.includes(FROM_EXECUTOR), "local ground truth is what the session is told");
    assert.ok(
      !argv.includes(FROM_PROJECTION),
      "a projection that carried the same key was carrying a stale copy of it",
    );
  });
});

// --- t262: a final node that pins a skill is dispatched like any other -------

/**
 * The lines a fake session prints when it reports what its node produced.
 *
 * `linesWithResult` above says which EDGE a gate took; this one carries no
 * label at all, which is what a `work` node with a single way out — or with
 * none — reports (`parse-node-result.ts`). The payload is the smallest object
 * `skill-do-crossing.json`'s `output` accepts, because the whole point of
 * the case below is a report that SURVIVES the registered schema: one that does
 * not is stored as `null` and would leave the job forever unfinished.
 */
function linesWithReport(nota: string): string {
  return JSON.stringify([
    { stream: "stdout", text: "I did the step and wrote what I did in saida.md." },
    { stream: "stdout", text: "```resultado" },
    { stream: "stdout", text: JSON.stringify({ nota }) },
    { stream: "stdout", text: "```" },
  ]);
}

/** The work, with the terminal flag the controller filters candidates on. */
type FinishedWork = Work & { completed: boolean };

/** The session, with the structured report `PATCH /finish` stored (t253). */
type SessionWithOutput = Session & { output: Record<string, unknown> | null };

// --- t265: an engine that refused stops the work instead of being retried ----

/**
 * A refusal is deterministic, so it blocks on its FIRST occurrence (t265, AT2).
 *
 * t198's first real traversal got four refused sessions in a row on the same
 * prompt — `stop_reason: "refusal"`, exit 1, zero output tokens — and the runner
 * re-leased the job after every one of them. What ended that loop was the
 * operator, not the system.
 *
 * The shape is `blockForPreSessionFailure`'s and not `DispatchError`'s, for the
 * reason t252 already wrote down: an outcome that reproduces identically on
 * every retry is a work that has to STOP, with a reason a person can read, and
 * `GET /v1/jobs` filtering `blocked === false` is the whole mechanism. What is
 * new here is only WHEN it is known — after a session ran, not before one
 * opened.
 */
test("t265 — an engine refusal blocks the work instead of failing the dispatch", async (t) => {
  const { createClaudeCodeDispatch, DispatchError } =
    await loadModule<typeof DispatchModule>(DISPATCH_MODULE);
  const { baseUrl, token } = await bootUnpatched(t);

  const workDir = mkdtempSync(path.join(tmpdir(), "cartografo-t265-workdir-"));
  t.after(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  const work = await api<Work>(
    baseUrl,
    "POST",
    "/v1/jobs",
    {
      title: "a ticket whose session the engine refused",
      entry_node_id: "implementar",
      execution_id: 265,
    },
    201,
    token,
  );

  const calls: Array<{ method: string; route: string; body: unknown }> = [];
  const doFetch: typeof fetch = async (input, init) => {
    calls.push({
      method: init?.method ?? "GET",
      route: String(input).slice(baseUrl.length),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    return fetch(input, init);
  };

  const probe = recordingAdapter({
    status: "failed",
    exitCode: 1,
    detail: {
      failureKind: "engine_refusal",
      refusalCategory: "reasoning_extraction",
    },
  });

  let failure: unknown = null;
  let outcome: { blocked: boolean; reason?: string } | null = null;
  try {
    outcome = await createClaudeCodeDispatch({
      urlBase: baseUrl,
      token,
      doFetch,
      engines: {
        "claude-code": {
          adapter: probe.adapter,
          decodeSessionText: decodeClaudeCodeSessionText,
        },
      },
      worktrees: fakeWorktrees(workDir),
      timeoutSeconds: 60,
    })(work.id);
  } catch (error) {
    failure = error;
  }

  assert.equal(
    failure instanceof DispatchError,
    false,
    `a refusal is a stop, not a dispatch failure, got: ${String(failure)}`,
  );
  assert.equal(failure, null, `nothing at all may be thrown: ${String(failure)}`);
  assert.ok(outcome !== null);
  assert.equal(outcome.blocked, true, "the caller has to be told the work stopped");
  assert.ok(
    (outcome.reason ?? "").includes("implementar"),
    `the reason has to name the node: ${String(outcome.reason)}`,
  );
  assert.ok(
    (outcome.reason ?? "").includes("reasoning_extraction"),
    `the reason has to carry the engine's own category: ${String(outcome.reason)}`,
  );

  const blocks = calls.filter(
    (call) => call.method === "POST" && call.route === `/v1/jobs/${work.id}/blocks`,
  );
  assert.equal(blocks.length, 1, "exactly one block, posted by the runner itself");
  assert.equal(
    calls.some((call) => call.route.endsWith("/transitions")),
    false,
    "a session that never answered advanced nothing",
  );

  const finish = calls.find(
    (call) => call.method === "PATCH" && call.route.endsWith("/finish"),
  );
  assert.ok(finish, "the session still has to be closed before the work is stopped");
  const closed = finish.body as Record<string, unknown>;
  assert.equal(closed.failure_kind, "engine_refusal");
  assert.equal(closed.refusal_category, "reasoning_extraction");

  const stopped = await api<Work>(
    baseUrl,
    "GET",
    `/v1/jobs/${work.id}`,
    undefined,
    200,
    token,
  );
  assert.equal(stopped.blocked, true, "and the work really stopped being a candidate");
  assert.equal(stopped.block_reason, outcome.reason);
});

// --- t296: a quota refusal is a WAIT, not a block and not a crash ------------

/**
 * The account said no, so the work stops being offered — and stays a candidate
 * (t296, AC2/AC3).
 *
 * This is the third fact `failed` was one word for, and it is the one whose
 * right answer is neither of the two this file already proves. A crash throws
 * and rides the control plane's cap. A refusal blocks, on the first occurrence,
 * because it reproduces identically forever. A quota does neither: the account
 * answers again by itself at an instant the engine usually names, so blocking
 * it puts a flag in a person's inbox for something nobody has to do, and
 * retrying it buys the same `429` three times in twenty seconds — which is
 * precisely what was measured (`notes/2026-08-18-n3-round.md`, hole 1: three
 * attempts, US$9.3, and then a job flagged "consecutive failures" twice in
 * three hours).
 *
 * Two halves, and the second is the one with teeth. The first says what one
 * dispatch does with the outcome: it closes the session with the kind, posts NO
 * block, and answers `{blocked: true}` so the controller moves to the next
 * candidate. The second says what the NEXT dispatch of the same job does while
 * the cooldown is running — nothing at all: no session is opened, so the second
 * attempt costs zero tokens, which is the whole difference between this and the
 * incident.
 *
 * One dispatch function for both, on purpose: the cooldown lives in that
 * closure and nowhere else (`quota-retry.ts`), so a test that built a second
 * dispatch would be testing two runners and would pass no matter what.
 */
test("t296 — a quota refusal blocks nothing and is not retried while it cools down", async (t) => {
  const { createClaudeCodeDispatch, DispatchError } =
    await loadModule<typeof DispatchModule>(DISPATCH_MODULE);
  const { baseUrl, token } = await bootUnpatched(t);

  const workDir = mkdtempSync(path.join(tmpdir(), "cartografo-t296-workdir-"));
  t.after(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  const work = await api<Work>(
    baseUrl,
    "POST",
    "/v1/jobs",
    {
      title: "a ticket whose account hit the session limit",
      entry_node_id: "implementar",
      execution_id: 296,
    },
    201,
    token,
  );

  const calls: Array<{ method: string; route: string; body: unknown }> = [];
  const doFetch: typeof fetch = async (input, init) => {
    calls.push({
      method: init?.method ?? "GET",
      route: String(input).slice(baseUrl.length),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    return fetch(input, init);
  };

  // No `quotaResetAt`: the engine that does not name its reset instant is the
  // case the backoff ladder exists for, and it is the one that keeps this test
  // free of any dependency on a clock.
  const probe = recordingAdapter({
    status: "failed",
    exitCode: 1,
    detail: { failureKind: "quota" },
  });

  const dispatch = createClaudeCodeDispatch({
    urlBase: baseUrl,
    token,
    doFetch,
    engines: {
      "claude-code": {
        adapter: probe.adapter,
        decodeSessionText: decodeClaudeCodeSessionText,
      },
    },
    worktrees: fakeWorktrees(workDir),
    timeoutSeconds: 60,
  });

  let failure: unknown = null;
  let outcome: { blocked: boolean; reason?: string } | null = null;
  try {
    outcome = await dispatch(work.id);
  } catch (error) {
    failure = error;
  }

  assert.equal(
    failure instanceof DispatchError,
    false,
    `a quota is a wait, not a dispatch failure, got: ${String(failure)}`,
  );
  assert.equal(failure, null, `nothing at all may be thrown: ${String(failure)}`);
  assert.ok(outcome !== null);
  assert.equal(outcome.blocked, true, "the caller has to be told this candidate is not runnable");

  const blocks = calls.filter(
    (call) => call.method === "POST" && call.route === `/v1/jobs/${work.id}/blocks`,
  );
  assert.deepEqual(
    blocks,
    [],
    "no block, ever: an account at its limit is not a job for a person to unblock",
  );

  const finish = calls.find(
    (call) => call.method === "PATCH" && call.route.endsWith("/finish"),
  );
  assert.ok(finish, "the session still has to be closed before the work is put down");
  const closed = finish.body as Record<string, unknown>;
  assert.equal(closed.status, "failed", "the status stays one of the six");
  assert.equal(
    closed.failure_kind,
    "quota",
    "and the kind is what keeps the control plane's cap from counting it",
  );

  const waiting = await api<Work>(
    baseUrl,
    "GET",
    `/v1/jobs/${work.id}`,
    undefined,
    200,
    token,
  );
  assert.equal(
    waiting.blocked,
    false,
    "the work stays a candidate: the board has to read 'in progress', not 'blocked'",
  );
  assert.equal(waiting.block_reason, null);

  // ...and now the half the incident is actually about.
  const opened = calls.filter(
    (call) => call.method === "POST" && call.route === "/v1/sessions",
  ).length;
  assert.equal(opened, 1, "the first attempt did open one session");

  const second = await dispatch(work.id);

  assert.equal(second.blocked, true, "the same job, offered again, is still not runnable");
  assert.equal(
    calls.filter((call) => call.method === "POST" && call.route === "/v1/sessions").length,
    opened,
    "and it opened no second session: a cooldown that still pays for a session is not one",
  );
  assert.equal(
    probe.specs.length,
    1,
    "the engine was never asked for anything the second time round",
  );
  assert.deepEqual(
    calls.filter(
      (call) => call.method === "POST" && call.route === `/v1/jobs/${work.id}/blocks`,
    ),
    [],
    "and still no block: waiting is not being stuck",
  );
});

test("t262 — the controller dispatches a final node that pins a skill, and only its report ends the traversal", async (t) => {
  const { ControlPlaneClient } = await loadModule<typeof ClientModule>(
    "src/controller/control-plane-client.ts",
  );
  const { Controller } = await loadModule<typeof ControllerModule>(
    "src/controller/controller.ts",
  );
  const { createClaudeCodeDispatch } =
    await loadModule<typeof DispatchModule>(DISPATCH_MODULE);

  const { baseUrl, token } = await bootUnpatched(t);

  const workDir = mkdtempSync(path.join(tmpdir(), "cartografo-t262-workdir-"));
  t.after(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  // Both nodes of the fixture are real `work` nodes pinning the same registered
  // skill, and `revisar` is the graph's only final node — the exact shape both
  // factory bundles have at `record-monitoring` and `deploy`.
  await registerSkill(baseUrl, token, WORK_SKILL);
  const versionId = await registerGraph(
    baseUrl,
    token,
    twoEngineGraph("final-node-with-skill-t262", undefined),
  );

  const work = await api<FinishedWork>(
    baseUrl,
    "POST",
    "/v1/jobs",
    {
      title: "a ticket that still has its last node to run",
      entry_node_id: "implementar",
      execution_id: 262,
      graph_version_id: versionId,
    },
    201,
    token,
  );

  const client = new ControlPlaneClient({ urlBase: baseUrl, token });
  await client.registerRunner("runner-t262", "the one that runs the final node");

  let currentRecord = path.join(workDir, "implementar.json");
  const controller = new Controller({
    client,
    runnerId: "runner-t262",
    projectId: 1,
    runnerCap: 1,
    projectCap: 4,
    ttlSeconds: 30,
    dispatch: async (jobId) =>
      createClaudeCodeDispatch({
        urlBase: baseUrl,
        token,
        engines: claudeOnly(fakeAdapter()),
        worktrees: fakeWorktrees(workDir),
        timeoutSeconds: 60,
        envOverrides: {
          FAKE_ENGINE_RECORD: currentRecord,
          FAKE_ENGINE_LINES: linesWithReport(
            "the step left saida.md ready",
          ),
        },
      })(jobId),
  });

  const jobNow = async (): Promise<FinishedWork> =>
    await api<FinishedWork>(
      baseUrl,
      "GET",
      `/v1/jobs/${work.id}`,
      undefined,
      200,
      token,
    );

  // --- 1. the ordinary node advances onto the final one ---------------------
  assert.ok(await controller.tick(), "the entry node was picked up");

  const arrived = await jobNow();
  assert.equal(arrived.current_node_id, "revisar", arrived.block_reason ?? "");
  assert.equal(arrived.blocked, false);
  assert.equal(
    arrived.completed,
    false,
    "standing on the last node is not having run it: `revisar` pins a skill (t262)",
  );

  // ...and that is the whole defect this ticket closes: the candidate list drops
  // a `completed` job before the runner ever sees it, so the last node's skill
  // used to get no session at all.
  assert.deepEqual(
    (await client.listReleasedJobs()).map((candidate) => candidate.id),
    [work.id],
    "a job that arrived with work left to do is still a candidate",
  );

  // --- 2. the final node gets a session, like any other node ----------------
  currentRecord = path.join(workDir, "revisar.json");
  assert.ok(
    await controller.tick(),
    "the final node has to be dispatched, not skipped",
  );

  const { sessions } = await api<{ sessions: SessionWithOutput[] }>(
    baseUrl,
    "GET",
    `/v1/sessions?job_id=${work.id}`,
    undefined,
    200,
    token,
  );
  assert.deepEqual(
    sessions.map((session) => session.node_id),
    ["implementar", "revisar"],
    "one session per node, the final one included",
  );
  const last = sessions[1];
  assert.equal(last.status, "completed");
  assert.deepEqual(
    last.output,
    { nota: "the step left saida.md ready" },
    "the report survived the pinned skill's own `output` schema",
  );
  assert.ok(
    existsSync(path.join(workDir, "revisar.json")),
    "the final node really opened an engine process",
  );

  // --- 3. and only NOW is the traversal over --------------------------------
  const finished = await jobNow();
  assert.equal(finished.current_node_id, "revisar", "a final node has nowhere to go");
  assert.equal(
    finished.completed,
    true,
    "the pinned skill ran and reported what it declares: the walk is over",
  );

  assert.deepEqual(
    (await client.listReleasedJobs()).map((candidate) => candidate.id),
    [],
    "and a finished job stops being anybody's candidate",
  );
  assert.equal(
    await controller.tick(),
    null,
    "so the next tick finds nothing, instead of re-running the last node forever",
  );
});

// --- t268: a report the control plane refused holds the job on its node ------

/**
 * The routing decision and the schema check finally read the same verdict
 * (t268, AT1/AT2).
 *
 * `PATCH /finish` has held a reported `output` against the pinned skill's own
 * `output` schema since t253 — storing `null` and the reasons when it refuses —
 * and the runner threw that answer away: it re-parsed the session's raw text on
 * its own account and routed the job from the label it found there. So a report
 * core rejected still moved the work along an edge, and the next node read an
 * `input` projection with nothing in it. That is gap 2 of
 * `notes/2026-08-17-second-bets-run.md`.
 *
 * Both shapes of node are proved here, because the gate is BEFORE routing and
 * not instead of it: a single-edge node has no decision to report and moves
 * anyway, and a gate whose label names a real edge would move on a report the
 * control plane just refused. Neither does now.
 */
test("t268 — a report the pinned skill's schema refused blocks instead of routing", async (parent) => {
  const { baseUrl, token } = await bootUnpatched(parent);

  await registerSkill(baseUrl, token, WORK_SKILL);
  await registerSkill(baseUrl, token, GATE_SKILL);

  /** One call the dispatch made, as the spy in front of `fetch` saw it. */
  interface Traced {
    method: string;
    route: string;
    body: unknown;
  }

  /** A spy that records every call and delegates to the real control plane. */
  function spyOn(): { doFetch: typeof fetch; calls: Traced[] } {
    const calls: Traced[] = [];
    const doFetch: typeof fetch = async (input, init) => {
      calls.push({
        method: init?.method ?? "GET",
        route: String(input).slice(baseUrl.length),
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      });
      return await fetch(input, init);
    };
    return { doFetch, calls };
  }

  /** A job standing on one node of the traversal fixture, in a class of its own. */
  async function jobOn(
    nodeId: string,
    className: string,
    executionId: number,
  ): Promise<Work> {
    const versionId = await registerGraph(baseUrl, token, traversalGraph(className));
    return await api<Work>(
      baseUrl,
      "POST",
      "/v1/jobs",
      {
        title: `ticket whose report the skill schema refuses (${nodeId})`,
        entry_node_id: nodeId,
        execution_id: executionId,
        graph_version_id: versionId,
      },
      201,
      token,
    );
  }

  /** The transitions a dispatch posted, in order, as `to_node_id` values. */
  function transitions(calls: Traced[]): string[] {
    return calls
      .filter((call) => call.method === "POST" && call.route.endsWith("/transitions"))
      .map((call) => (call.body as { to_node_id: string }).to_node_id);
  }

  /** The blocks it posted for one job, as the reasons they carry. */
  function blockReasons(calls: Traced[], jobId: number): string[] {
    return calls
      .filter((call) => call.method === "POST" && call.route === `/v1/jobs/${jobId}/blocks`)
      .map((call) => String((call.body as { reason: unknown }).reason));
  }

  /** The sessions the job has, as the control plane projects them. */
  async function sessionsOf(jobId: number): Promise<Array<{ id: number; output: unknown }>> {
    const { sessions } = await api<{ sessions: Array<{ id: number; output: unknown }> }>(
      baseUrl,
      "GET",
      `/v1/sessions?job_id=${jobId}`,
      undefined,
      200,
      token,
    );
    return sessions;
  }

  await parent.test(
    "t268 AT — a single-edge node whose report was refused does not transition",
    async (t) => {
      const { createClaudeCodeDispatch } =
        await loadModule<typeof DispatchModule>(DISPATCH_MODULE);

      const workDir = mkdtempSync(path.join(tmpdir(), "cartografo-t268-single-"));
      t.after(() => {
        rmSync(workDir, { recursive: true, force: true });
      });

      const job = await jobOn("implementar", "travessia-t268-single", 2681);
      const { doFetch, calls } = spyOn();

      // `do-crossing` requires `{nota: string}`, and this session reports a
      // routing label and nothing else — which is exactly what a node with one
      // way out has no use for. The edge is unconditional, so the old dispatch
      // took it without ever asking whether the report survived.
      await createClaudeCodeDispatch({
        urlBase: baseUrl,
        token,
        doFetch,
        engines: claudeOnly(fakeAdapter()),
        worktrees: fakeWorktrees(workDir),
        resolveInput: () => Promise.resolve({ pedido: "do the step" }),
        timeoutSeconds: 60,
        envOverrides: {
          FAKE_ENGINE_LINES: JSON.stringify([
            { stream: "stdout", text: "I did the step." },
            { stream: "stdout", text: "```resultado" },
            { stream: "stdout", text: JSON.stringify({ resultado: "sempre" }) },
            { stream: "stdout", text: "```" },
          ]),
        },
      })(job.id);

      assert.deepEqual(
        transitions(calls),
        [],
        "a report the control plane refused may not move the work",
      );

      const [session] = await sessionsOf(job.id);
      assert.equal(session.output, null, "the control plane stored nothing, which is the premise");

      const reasons = blockReasons(calls, job.id);
      assert.equal(reasons.length, 1, "exactly one block, posted by the runner itself");
      assert.ok(
        reasons[0].includes(String(session.id)),
        `the session is what a reader opens next: ${reasons[0]}`,
      );
      assert.ok(reasons[0].includes("nota"), `the schema problem has to be quoted: ${reasons[0]}`);
      assert.ok(reasons[0].includes("implementar"), reasons[0]);

      const after = await api<Work>(baseUrl, "GET", `/v1/jobs/${job.id}`, undefined, 200, token);
      assert.equal(after.current_node_id, "implementar", "the work stays on the node it failed");
      assert.equal(after.blocked, true);
    },
  );

  await parent.test(
    "t268 AT — ...and neither does a gate whose label named a real edge",
    async (t) => {
      const { createClaudeCodeDispatch } =
        await loadModule<typeof DispatchModule>(DISPATCH_MODULE);

      const workDir = mkdtempSync(path.join(tmpdir(), "cartografo-t268-gate-"));
      t.after(() => {
        rmSync(workDir, { recursive: true, force: true });
      });

      const job = await jobOn("conferir", "travessia-t268-gate", 2682);
      const { doFetch, calls } = spyOn();

      // `retrabalho` IS an edge of this gate, and `outcome: fail` is in the
      // manifest's enum: everything the routing decision reads is in order, and
      // `evidencia` — which the manifest also requires — is missing. So the
      // schema gate runs BEFORE routing, and not only where routing had nothing
      // to go on.
      await createClaudeCodeDispatch({
        urlBase: baseUrl,
        token,
        doFetch,
        engines: claudeOnly(fakeAdapter()),
        worktrees: fakeWorktrees(workDir),
        resolveInput: gateInput,
        timeoutSeconds: 60,
        envOverrides: {
          FAKE_ENGINE_LINES: JSON.stringify([
            { stream: "stdout", text: "Conferi o artefato." },
            { stream: "stdout", text: "```resultado" },
            {
              stream: "stdout",
              text: JSON.stringify({ resultado: "retrabalho", outcome: "fail" }),
            },
            { stream: "stdout", text: "```" },
          ]),
        },
      })(job.id);

      assert.deepEqual(
        transitions(calls),
        [],
        "the label matched an edge, and it still may not move on a refused report",
      );

      const [session] = await sessionsOf(job.id);
      const reasons = blockReasons(calls, job.id);
      assert.equal(reasons.length, 1);
      assert.ok(reasons[0].includes(String(session.id)), reasons[0]);
      assert.ok(
        reasons[0].includes("evidencia"),
        `the one missing field has to be quoted: ${reasons[0]}`,
      );

      const after = await api<Work>(baseUrl, "GET", `/v1/jobs/${job.id}`, undefined, 200, token);
      assert.equal(after.current_node_id, "conferir");
      assert.equal(after.blocked, true);
    },
  );

  /**
   * ...and neither does a session that reported nothing at all (t333, AT4).
   *
   * The gap t268 left open, end to end: a report core REFUSED already stops the
   * work, but a report core never received was accepted vacuously — the schema
   * was not even looked up — so the single edge out of `implementar` was taken
   * with `do-crossing`'s required `nota` never produced. That is the b3-radar
   * failure of 2026-08-30, where the block surfaced one node later and named the
   * consumer's manifest instead of the producer's silence.
   *
   * Nothing in this package changed for it to pass: `refusedReport`,
   * `blockForOutputSchemaRefusal` and `staleBench` are the same three lines
   * t268 wrote, and they fire the moment `finishSession` tells the truth.
   */
  await parent.test(
    "t333 AT — ...and neither does a session that reported nothing at all",
    async (t) => {
      const { createClaudeCodeDispatch } =
        await loadModule<typeof DispatchModule>(DISPATCH_MODULE);

      const workDir = mkdtempSync(path.join(tmpdir(), "cartografo-t333-silent-"));
      t.after(() => {
        rmSync(workDir, { recursive: true, force: true });
      });

      const job = await jobOn("implementar", "travessia-t333-silent", 3331);
      const { doFetch, calls } = spyOn();

      // Ordinary stdout and no fenced block anywhere: `parseNodeResult` answers
      // `null`, so `report.ts` omits the `output` key from `/finish` entirely
      // and the control plane is closing a session that reported NOTHING —
      // against a skill that requires `nota`.
      await createClaudeCodeDispatch({
        urlBase: baseUrl,
        token,
        doFetch,
        engines: claudeOnly(fakeAdapter()),
        worktrees: fakeWorktrees(workDir),
        resolveInput: () => Promise.resolve({ pedido: "do the step" }),
        timeoutSeconds: 60,
        envOverrides: {
          FAKE_ENGINE_LINES: JSON.stringify([
            { stream: "stdout", text: "I did the step." },
            { stream: "stdout", text: "There is nothing else to say about it." },
          ]),
        },
      })(job.id);

      assert.deepEqual(
        transitions(calls),
        [],
        "a node that produced no report may not move the work either",
      );

      const [session] = await sessionsOf(job.id);
      assert.equal(session.output, null, "there was never anything to store");

      const reasons = blockReasons(calls, job.id);
      assert.equal(reasons.length, 1, "exactly one block, posted by the runner itself");
      assert.ok(
        reasons[0].includes(String(session.id)),
        `the producing session is what a reader opens next: ${reasons[0]}`,
      );
      assert.ok(
        reasons[0].includes("implementar"),
        `...on the node that failed to produce, not the one that would read: ${reasons[0]}`,
      );
      assert.ok(
        reasons[0].includes("nota"),
        `...and the field nobody produced has to be quoted: ${reasons[0]}`,
      );

      const after = await api<Work>(baseUrl, "GET", `/v1/jobs/${job.id}`, undefined, 200, token);
      assert.equal(after.current_node_id, "implementar", "the work stays on the node it failed");
      assert.equal(after.blocked, true);
    },
  );
});

// --- t272: nothing before a session may retry forever ------------------------

/**
 * The t109 game run, reproduced (t272).
 *
 * `testar-alpha` declares `network: {allowed: true, domains: [...]}`, the
 * `claude-code` adapter cannot express a domain-scoped allow, and
 * `startSession` refuses BEFORE the spawn and before `POST /v1/sessions` — so no
 * session row is ever created and t265's session-streak cap has nothing to
 * count. What the note measured was the consequence: 38 `lease.granted` in about
 * two minutes, zero `session.opened`, nothing in anybody's inbox
 * (`notes/2026-08-17-t109-game-feature.md`, gap 2).
 *
 * A refusal for a policy the engine cannot enforce is deterministic in the
 * strong sense t252 demands — same skill hash, same policy, same refusal on
 * every tick — so it stops the work on the FIRST occurrence, quoting the
 * adapter's own message: what a person has to fix is the field
 * `permission-policy.ts` names, and a paraphrase here would be a second spelling
 * of it.
 */
test("t272 — a permission policy the adapter cannot enforce blocks the work on the first dispatch", async (t) => {
  const { createClaudeCodeDispatch } =
    await loadModule<typeof DispatchModule>(DISPATCH_MODULE);
  const { baseUrl, token } = await bootUnpatched(t);

  const workDir = mkdtempSync(path.join(tmpdir(), "cartografo-t272-refusal-"));
  t.after(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  const work = await api<Work>(
    baseUrl,
    "POST",
    "/v1/jobs",
    {
      title: "a ticket of the game, on node testar-alpha",
      entry_node_id: "testar-alpha",
      execution_id: 2721,
    },
    201,
    token,
  );

  const calls: Array<{ method: string; route: string }> = [];
  const doFetch: typeof fetch = async (input, init) => {
    calls.push({
      method: init?.method ?? "GET",
      route: String(input).slice(baseUrl.length),
    });
    return fetch(input, init);
  };

  // A counting adapter over the real one, so "no session was opened" is measured
  // at the interface too and not only inferred from the absence of a row.
  const real = fakeAdapter();
  let starts = 0;
  const counting: EngineAdapter = {
    engineName: real.engineName,
    startSession: (spec, listener) => {
      starts += 1;
      return real.startSession(spec, listener);
    },
    getStatus: (id) => real.getStatus(id),
    cancel: (id, status) => real.cancel(id, status),
    capabilities: () => real.capabilities(),
    verifyCli: () => real.verifyCli(),
  };

  const outcome = await createClaudeCodeDispatch({
    urlBase: baseUrl,
    token,
    doFetch,
    engines: {
      "claude-code": {
        adapter: counting,
        decodeSessionText: decodeClaudeCodeSessionText,
      },
    },
    worktrees: fakeWorktrees(workDir),
    timeoutSeconds: 60,
    // Exactly what `testar-alpha` declares, and what the adapter answers
    // `refuse` to: an allowlist per domain would take an egress proxy this
    // engine has not got (`engine/permission-policy.ts`).
    permissions: {
      filesystem: { write: ["**"] },
      network: { allowed: true, domains: ["docs.anthropic.com"] },
    },
  })(work.id);

  assert.equal(
    outcome.blocked,
    true,
    "the very first dispatch has to stop the work — the 38th is the bug",
  );
  assert.ok(
    (outcome.reason ?? "").includes("testar-alpha"),
    `the reason has to name the node: ${String(outcome.reason)}`,
  );
  assert.ok(
    (outcome.reason ?? "").includes(DOMAIN_SCOPED_NETWORK_REASON),
    `...and quote the adapter's own message verbatim: ${String(outcome.reason)}`,
  );

  assert.equal(
    starts,
    1,
    "the refusal comes from the adapter, so it was asked exactly once",
  );
  assert.deepEqual(
    calls.filter(
      (call) => call.method === "POST" && call.route === "/v1/sessions",
    ),
    [],
    "a refused policy may not reach POST /v1/sessions: there is no session to record",
  );

  const sessions = await api<{ sessions: Session[] }>(
    baseUrl,
    "GET",
    "/v1/sessions?execution_id=2721",
    undefined,
    200,
    token,
  );
  assert.equal(
    sessions.sessions.length,
    0,
    "and no session row exists to be counted by t265",
  );

  const timeline = await api<{ events: Event[] }>(
    baseUrl,
    "GET",
    `/v1/jobs/${work.id}/events`,
    undefined,
    200,
    token,
  );
  assert.deepEqual(
    timeline.events.map((event) => event.type),
    ["job.created", "job.blocked"],
    "one block and no session at all — the whole story of the loop, closed",
  );

  const stopped = await api<Work>(
    baseUrl,
    "GET",
    `/v1/jobs/${work.id}`,
    undefined,
    200,
    token,
  );
  assert.equal(
    stopped.blocked,
    true,
    "and the work really stopped being a candidate",
  );
  assert.equal(stopped.block_reason, outcome.reason);
});

/**
 * The other half: what CANNOT be classified is bounded, never blocked at once
 * (t272, FR2/FR3).
 *
 * A 500 on the graph-version read is the textbook transient failure t252 refused
 * to block on, and it still is: the first four dispatches reject and nothing is
 * written. What is new is that the streak is COUNTED — in this process, per job,
 * inside the closure `createClaudeCodeDispatch` returns — so "forever" has a
 * floor even for a cause nobody can name.
 *
 * Both subtests dispatch through ONE instance, which is the whole scope under
 * test: a counter that did not survive from one call to the next would make the
 * ceiling unreachable, and one shared by two instances would be a global.
 */
test("t272 — a pre-session failure nobody can classify is retried, then bounded", async (parent) => {
  const { baseUrl, token } = await bootUnpatched(parent);

  await registerSkill(baseUrl, token, WORK_SKILL);
  await registerSkill(baseUrl, token, GATE_SKILL);

  /** The POSTs a dispatch made, in the two shapes these subtests read. */
  interface Posted {
    route: string;
    body: unknown;
  }

  /**
   * A `fetch` that answers the graph-version read with 500 while it is armed,
   * and delegates everything else — including the job read itself, which happens
   * OUTSIDE the window this ticket classifies.
   *
   * `arm` is what lets one instance's counter be observed across a recovery: the
   * dispatch closure holds the streak, so proving the reset needs the SAME
   * closure to fail again after it succeeded.
   */
  function flakyGraphVersion(failures: number): {
    doFetch: typeof fetch;
    arm: (count: number) => void;
    blocks: () => Posted[];
    sessions: () => Posted[];
  } {
    let remaining = failures;
    const posted: Posted[] = [];
    const doFetch: typeof fetch = async (input, init) => {
      const route = String(input).slice(baseUrl.length);
      const method = init?.method ?? "GET";
      if (
        method === "GET" &&
        route.startsWith("/v1/graph-versions/") &&
        remaining > 0
      ) {
        remaining -= 1;
        return serverError();
      }
      if (method === "POST") {
        posted.push({
          route,
          body:
            typeof init?.body === "string"
              ? JSON.parse(init.body)
              : undefined,
        });
      }
      return fetch(input, init);
    };
    return {
      doFetch,
      arm: (count) => {
        remaining = count;
      },
      blocks: () => posted.filter((call) => call.route.endsWith("/blocks")),
      sessions: () => posted.filter((call) => call.route === "/v1/sessions"),
    };
  }

  await parent.test(
    "AT — four rejections, a fifth dispatch that opens a session, and a streak that starts over",
    async (t) => {
      const { createClaudeCodeDispatch } =
        await loadModule<typeof DispatchModule>(DISPATCH_MODULE);

      const workDir = mkdtempSync(path.join(tmpdir(), "cartografo-t272-flaky-"));
      t.after(() => {
        rmSync(workDir, { recursive: true, force: true });
      });

      const versionId = await registerGraph(
        baseUrl,
        token,
        traversalGraph("travessia-t272-transient"),
      );
      const work = await api<Work>(
        baseUrl,
        "POST",
        "/v1/jobs",
        {
          title: "a ticket whose graph-version read hiccuped",
          entry_node_id: "publicar",
          execution_id: 2722,
          graph_version_id: versionId,
        },
        201,
        token,
      );

      const flaky = flakyGraphVersion(4);
      const dispatch = createClaudeCodeDispatch({
        urlBase: baseUrl,
        token,
        doFetch: flaky.doFetch,
        engines: claudeOnly(fakeAdapter()),
        worktrees: fakeWorktrees(workDir),
        timeoutSeconds: 60,
        envOverrides: {
          FAKE_ENGINE_LINES: linesWithReport("publiquei saida.md"),
        },
      });

      for (const attempt of [1, 2, 3, 4]) {
        await assert.rejects(
          async () => dispatch(work.id),
          (error: unknown) => {
            assert.match(
              String(error),
              /500/,
              `attempt ${String(attempt)} has to keep throwing the control plane's own error`,
            );
            return true;
          },
        );
        assert.deepEqual(
          flaky.blocks(),
          [],
          `nothing may be blocked on attempt ${String(attempt)}: a 5xx heals itself`,
        );
      }

      // The fifth is the one that would have blocked, and instead it works: the
      // control plane came back, and the streak is a streak of FAILURES.
      const outcome = await dispatch(work.id);
      assert.equal(
        outcome.blocked,
        false,
        "a dispatch that ran is not a dispatch that stopped",
      );
      assert.equal(
        flaky.sessions().length,
        1,
        "and it really opened a session, which is the point of not blocking",
      );
      assert.deepEqual(
        flaky.blocks(),
        [],
        "with no block posted anywhere along the way",
      );

      // And a session is what CLEARS the streak: armed once more, the very next
      // failure is the first of a new one, so it throws. Without the reset it
      // would be the sixth of the old one and the work would stop here.
      flaky.arm(1);
      await assert.rejects(async () => dispatch(work.id));
      assert.deepEqual(
        flaky.blocks(),
        [],
        "a session opened in between, so the count started over instead of tipping the ceiling",
      );
    },
  );

  await parent.test(
    "AT — a failure that never heals blocks at the ceiling, exactly once",
    async (t) => {
      const { createClaudeCodeDispatch } =
        await loadModule<typeof DispatchModule>(DISPATCH_MODULE);

      const workDir = mkdtempSync(path.join(tmpdir(), "cartografo-t272-cap-"));
      t.after(() => {
        rmSync(workDir, { recursive: true, force: true });
      });

      const versionId = await registerGraph(
        baseUrl,
        token,
        traversalGraph("travessia-t272-cap"),
      );
      const work = await api<Work>(
        baseUrl,
        "POST",
        "/v1/jobs",
        {
          title: "a ticket whose graph-version read never came back",
          entry_node_id: "publicar",
          execution_id: 2723,
          graph_version_id: versionId,
        },
        201,
        token,
      );

      const flaky = flakyGraphVersion(Number.MAX_SAFE_INTEGER);
      const dispatch = createClaudeCodeDispatch({
        urlBase: baseUrl,
        token,
        doFetch: flaky.doFetch,
        engines: claudeOnly(fakeAdapter()),
        worktrees: fakeWorktrees(workDir),
        timeoutSeconds: 60,
      });

      for (const attempt of [1, 2, 3, 4]) {
        await assert.rejects(
          async () => dispatch(work.id),
          () => true,
          `attempt ${String(attempt)} is still below the ceiling`,
        );
      }

      const outcome = await dispatch(work.id);
      assert.equal(
        outcome.blocked,
        true,
        "the fifth consecutive failure is where forever stops",
      );
      assert.ok(
        (outcome.reason ?? "").includes("5"),
        `the reason has to say how many attempts it took: ${String(outcome.reason)}`,
      );
      assert.ok(
        (outcome.reason ?? "").includes("500"),
        `...and carry the last error's own message: ${String(outcome.reason)}`,
      );
      assert.ok(
        (outcome.reason ?? "").includes("publicar"),
        `...and name the node the work is standing on: ${String(outcome.reason)}`,
      );

      assert.equal(
        flaky.blocks().length,
        1,
        "exactly one block, on the attempt that reached the ceiling",
      );
      assert.deepEqual(
        flaky.sessions(),
        [],
        "and no session was ever opened, on any of the five",
      );

      const timeline = await api<{ events: Event[] }>(
        baseUrl,
        "GET",
        `/v1/jobs/${work.id}/events`,
        undefined,
        200,
        token,
      );
      assert.equal(
        timeline.events.filter((event) => event.type === "job.blocked").length,
        1,
        "one job.blocked, whatever the number of attempts that led to it",
      );

      const stopped = await api<Work>(
        baseUrl,
        "GET",
        `/v1/jobs/${work.id}`,
        undefined,
        200,
        token,
      );
      assert.equal(stopped.blocked, true);
      assert.equal(stopped.block_reason, outcome.reason);
    },
  );
});

/**
 * A `git` that could not START is a transient pre-session failure, one that ran
 * and refused is a block (issue #4).
 *
 * The bench read happens before the worktree, so the dispatch wraps it in the
 * same bounded retry as any unclassified failure: below the ceiling the dispatch
 * REJECTS (the loop turns again) and posts nothing; a refusal blocks on the
 * first dispatch. The seam is `executorEnvironment`, rejecting with the error
 * the resolver would have thrown — POSIX cannot produce exit 3221225794.
 */
test("issue #4 — a bench git that could not start is retried; one that refused blocks at once", async (parent) => {
  const { baseUrl, token } = await bootUnpatched(parent);

  await registerSkill(baseUrl, token, WORK_SKILL);
  await registerSkill(baseUrl, token, GATE_SKILL);

  const { ExecutorEnvironmentError } = await import(
    "../../src/dispatch/resolve-executor-environment.ts"
  );

  const posted: Array<{ route: string; body: unknown }> = [];
  const doFetch: typeof fetch = async (input, init) => {
    if ((init?.method ?? "GET") === "POST") {
      posted.push({
        route: String(input).slice(baseUrl.length),
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      });
    }
    return fetch(input, init);
  };

  async function workOn(className: string, executionId: number): Promise<Work> {
    const versionId = await registerGraph(baseUrl, token, traversalGraph(className));
    return await api<Work>(
      baseUrl,
      "POST",
      "/v1/jobs",
      {
        title: "a ticket whose bench read hit a git that could not start",
        entry_node_id: "conferir",
        execution_id: executionId,
        graph_version_id: versionId,
      },
      201,
      token,
    );
  }

  await parent.test("AT8 — exit 3221225794 with no output rejects below the ceiling and posts nothing", async (t) => {
    const { createClaudeCodeDispatch } = await loadModule<typeof DispatchModule>(DISPATCH_MODULE);
    const workDir = mkdtempSync(path.join(tmpdir(), "cartografo-issue4-transient-"));
    t.after(() => {
      rmSync(workDir, { recursive: true, force: true });
    });
    const work = await workOn("travessia-issue4-transient", 10531);
    posted.length = 0;

    const dispatch = createClaudeCodeDispatch({
      urlBase: baseUrl,
      token,
      doFetch,
      engines: claudeOnly(fakeAdapter()),
      worktrees: fakeWorktrees(workDir),
      timeoutSeconds: 60,
      executorEnvironment: () =>
        Promise.reject(
          new ExecutorEnvironmentError(
            "the reference `main` of the test bench could not be read",
            "git -C /srv/bench rev-parse main",
            "",
            { exitCode: 3221225794, errno: null, signal: null, stderrEmpty: true },
          ),
        ),
    });

    for (const attempt of [1, 2, 3, 4]) {
      await assert.rejects(
        async () => dispatch(work.id),
        (error: unknown) => {
          assert.ok(
            String(error).includes("3221225794"),
            `attempt ${String(attempt)} keeps the exit code in its message: ${String(error)}`,
          );
          return true;
        },
      );
    }
    assert.deepEqual(
      posted.filter((call) => call.route.endsWith("/blocks")),
      [],
      "no block below the ceiling",
    );
    assert.deepEqual(
      posted.filter((call) => call.route === "/v1/sessions"),
      [],
      "and no session was opened",
    );
  });

  await parent.test("AT8 — exit 128 with a fatal message blocks on the first dispatch, naming the flags", async (t) => {
    const { createClaudeCodeDispatch } = await loadModule<typeof DispatchModule>(DISPATCH_MODULE);
    const workDir = mkdtempSync(path.join(tmpdir(), "cartografo-issue4-refused-"));
    t.after(() => {
      rmSync(workDir, { recursive: true, force: true });
    });
    const work = await workOn("travessia-issue4-refused", 10532);
    posted.length = 0;

    const outcome = await createClaudeCodeDispatch({
      urlBase: baseUrl,
      token,
      doFetch,
      engines: claudeOnly(fakeAdapter()),
      worktrees: fakeWorktrees(workDir),
      timeoutSeconds: 60,
      executorEnvironment: () =>
        Promise.reject(
          new ExecutorEnvironmentError(
            "the reference `main` of the test bench could not be read",
            "git -C /srv/bench rev-parse main",
            "fatal: not a git repository",
            { exitCode: 128, errno: null, signal: null, stderrEmpty: false },
          ),
        ),
    })(work.id);

    assert.equal(outcome.blocked, true);
    for (const needle of ["--test-bench-path", "--reference-repo", "--main-branch", "exit 128"]) {
      assert.ok(
        (outcome.reason ?? "").includes(needle),
        `the reason names "${needle}": ${String(outcome.reason)}`,
      );
    }
    assert.equal(posted.filter((call) => call.route.endsWith("/blocks")).length, 1);
  });
});

// --- t273: the bench moves before the work does ------------------------------

/**
 * An accepted report carrying `merge_commit` advances the shared bench first
 * (t273, AT3).
 *
 * `integrar-branch`'s instructions promise that the executor — and not the
 * session — advances the main line, and until this ticket nobody kept that
 * promise: the t109 game run left the bench on the old commit and a person
 * typed `git merge --ff-only ticket-1` by hand before `testar` could open
 * (`notes/2026-08-17-t109-game-feature.md`, gap 3).
 *
 * The trigger is the SHAPE of the report and never a node or skill id (FR2), so
 * these cases run against the same `do-crossing` fixture every other
 * dispatch test uses: what makes one of them advance a bench is that its report
 * carries the field, and nothing else.
 *
 * No git anywhere here. The advance itself is real in
 * `test/dispatch/advance-main-line.test.ts`, against real repositories; what
 * this layer owns is the SEQUENCE — that the bench is asked first, that a
 * refusal stops the work on its node, and that a report without the field is
 * routed exactly as it was before.
 */
test("t273 — the bench is advanced before the transition, and a bench that refuses stops the work", async (parent) => {
  const { baseUrl, token } = await bootUnpatched(parent);

  await registerSkill(baseUrl, token, WORK_SKILL);

  /** A job standing on the single-edge node of the traversal fixture. */
  async function jobOn(className: string, executionId: number): Promise<Work> {
    const versionId = await registerGraph(baseUrl, token, traversalGraph(className));
    return await api<Work>(
      baseUrl,
      "POST",
      "/v1/jobs",
      {
        title: `work whose report carries a merge commit (${className})`,
        entry_node_id: "implementar",
        execution_id: executionId,
        graph_version_id: versionId,
      },
      201,
      token,
    );
  }

  /** What the fake session prints: a report the pinned skill's schema accepts. */
  function reportsWith(payload: Record<string, unknown>): Record<string, string> {
    return {
      FAKE_ENGINE_LINES: JSON.stringify([
        { stream: "stdout", text: "Did the step." },
        { stream: "stdout", text: "```resultado" },
        { stream: "stdout", text: JSON.stringify(payload) },
        { stream: "stdout", text: "```" },
      ]),
    };
  }

  /** The commit an integration would have reported. */
  const MERGE_COMMIT = "0fedcba9876543210fedcba9876543210fedcba9";

  await parent.test(
    "t273 AT3 — the advance runs first, with the commit the report named",
    async (t) => {
      const { createClaudeCodeDispatch } =
        await loadModule<typeof DispatchModule>(DISPATCH_MODULE);

      const workDir = mkdtempSync(path.join(tmpdir(), "cartografo-t273-advances-"));
      t.after(() => {
        rmSync(workDir, { recursive: true, force: true });
      });

      const job = await jobOn("travessia-t273-advances", 2731);

      // One list for both facts, because the ORDER is the claim: a bench
      // advanced after the transition would let `testar` open against a stale
      // checkout, which is the whole gap this ticket closes.
      const order: string[] = [];
      const asked: string[] = [];
      const doFetch: typeof fetch = async (input, init) => {
        if (String(input).endsWith("/transitions") && init?.method === "POST") {
          order.push("transition");
        }
        return await fetch(input, init);
      };

      const outcome = await createClaudeCodeDispatch({
        urlBase: baseUrl,
        token,
        doFetch,
        engines: claudeOnly(fakeAdapter()),
        worktrees: fakeWorktrees(workDir),
        resolveInput: () => Promise.resolve({ pedido: "do the step" }),
        advanceMainLine: (mergeCommit) => {
          order.push("bench");
          asked.push(mergeCommit);
          return Promise.resolve();
        },
        timeoutSeconds: 60,
        envOverrides: reportsWith({ nota: "integrated it", merge_commit: MERGE_COMMIT }),
      })(job.id);

      assert.equal(outcome.blocked, false);
      assert.deepEqual(asked, [MERGE_COMMIT], "the reported commit is what the bench is moved to");
      assert.deepEqual(order, ["bench", "transition"], "the bench moves BEFORE the work does");

      const after = await api<Work>(baseUrl, "GET", `/v1/jobs/${job.id}`, undefined, 200, token);
      assert.equal(after.current_node_id, "conferir", "and then the work moves as it always did");
      assert.equal(after.blocked, false);
    },
  );

  await parent.test(
    "t273 AT3 — a bench that cannot be advanced blocks the work instead of moving it",
    async (t) => {
      const { createClaudeCodeDispatch } =
        await loadModule<typeof DispatchModule>(DISPATCH_MODULE);

      const workDir = mkdtempSync(path.join(tmpdir(), "cartografo-t273-refuses-"));
      t.after(() => {
        rmSync(workDir, { recursive: true, force: true });
      });

      const job = await jobOn("travessia-t273-refuses", 2732);

      const posted: string[] = [];
      const transitions: string[] = [];
      const doFetch: typeof fetch = async (input, init) => {
        const route = String(input).slice(baseUrl.length);
        if (init?.method === "POST" && route === `/v1/jobs/${job.id}/blocks`) {
          posted.push(String(JSON.parse(String(init.body)).reason));
        }
        if (init?.method === "POST" && route.endsWith("/transitions")) {
          transitions.push(route);
        }
        return await fetch(input, init);
      };

      const outcome = await createClaudeCodeDispatch({
        urlBase: baseUrl,
        token,
        doFetch,
        engines: claudeOnly(fakeAdapter()),
        worktrees: fakeWorktrees(workDir),
        resolveInput: () => Promise.resolve({ pedido: "do the step" }),
        advanceMainLine: () =>
          Promise.reject(
            new Error(
              "the test bench could not be advanced: `git -C /srv/bench merge --ff-only " +
                "0fedcba` failed — Not possible to fast-forward, aborting.",
            ),
          ),
        timeoutSeconds: 60,
        envOverrides: reportsWith({ nota: "integrated it", merge_commit: MERGE_COMMIT }),
      })(job.id);

      assert.deepEqual(transitions, [], "a bench that did not move may not move the work");
      assert.equal(outcome.blocked, true, "the caller has to be told the work stopped");
      assert.equal(posted.length, 1, "exactly one block, posted by the runner itself");
      assert.equal(outcome.reason, posted[0], "and what it tells the caller is what it posted");
      assert.ok(
        posted[0].includes("fast-forward"),
        `the reason carries what git printed: ${posted[0]}`,
      );
      assert.ok(posted[0].includes("implementar"), `and the node it stopped on: ${posted[0]}`);

      const after = await api<Work>(baseUrl, "GET", `/v1/jobs/${job.id}`, undefined, 200, token);
      assert.equal(after.current_node_id, "implementar", "the work stays on the node it failed");
      assert.equal(after.blocked, true);
      assert.equal(after.block_reason, outcome.reason);
    },
  );

  await parent.test(
    "t273 AT3 — a report with no merge commit never asks the bench for anything",
    async (t) => {
      const { createClaudeCodeDispatch } =
        await loadModule<typeof DispatchModule>(DISPATCH_MODULE);

      const workDir = mkdtempSync(path.join(tmpdir(), "cartografo-t273-no-merge-"));
      t.after(() => {
        rmSync(workDir, { recursive: true, force: true });
      });

      const job = await jobOn("travessia-t273-no-merge", 2733);

      const asked: string[] = [];
      const outcome = await createClaudeCodeDispatch({
        urlBase: baseUrl,
        token,
        engines: claudeOnly(fakeAdapter()),
        worktrees: fakeWorktrees(workDir),
        resolveInput: () => Promise.resolve({ pedido: "do the step" }),
        advanceMainLine: (mergeCommit) => {
          asked.push(mergeCommit);
          return Promise.resolve();
        },
        timeoutSeconds: 60,
        envOverrides: reportsWith({ nota: "did what the node asked" }),
      })(job.id);

      assert.equal(outcome.blocked, false);
      assert.deepEqual(asked, [], "no routing change for a node that reports no merge commit");

      const after = await api<Work>(baseUrl, "GET", `/v1/jobs/${job.id}`, undefined, 200, token);
      assert.equal(after.current_node_id, "conferir", "and it advances exactly as it did before");
    },
  );
});

/* -------------------------------------------------------------------------- */
/* t332 — a `shell` node crosses the graph on the paths every other node uses  */
/* -------------------------------------------------------------------------- */

/** The command a shell node runs in this suite. */
const SHELL_NODE = fileURLToPath(
  new URL("../fixtures/shell-node.mjs", import.meta.url),
);

/**
 * The pin of a manifest, recomputed here rather than asked for.
 *
 * `command` is in the subset since t332, and that is not a detail of this test:
 * the registry recomputes the same pin at `POST /v1/skills` and refuses a
 * manifest whose hash does not match its content (D4). If the two recipes
 * disagreed about `command`, every registration below would answer `400` — which
 * is precisely the drift FR6 exists to prevent, proven here by a real
 * registration rather than by a unit test of a hash function.
 */
function manifestContentHash(manifest: Record<string, unknown>): string {
  const subset = {
    instructions: manifest.instructions,
    input: manifest.input,
    output: manifest.output,
    checks: manifest.checks,
    permissions: manifest.permissions,
    budgets: manifest.budgets,
    command: manifest.command,
  };
  return `sha256:${createHash("sha256")
    .update(JSON.stringify(canonicalValue(subset)), "utf8")
    .digest("hex")}`;
}

/**
 * The gate manifest of the traversal fixture, turned into a SHELL skill.
 *
 * Everything else is left exactly as it is — the same `output` schema, the same
 * checks, the same permissions, the same body — so what the three cases below
 * measure is the engine and nothing else. The body stays because a shell skill
 * still has one: it documents, for whoever reads the registry, what the command
 * does. What executes is `command.argv`.
 */
function shellSkillManifest(): Record<string, unknown> {
  const base = manifest(GATE_SKILL);
  const shell: Record<string, unknown> = {
    ...base,
    id: "shell-crossing",
    description:
      "Runs the deterministic check as a command, with no session and no model.",
    command: { argv: [process.execPath, SHELL_NODE] },
  };
  shell.hash = manifestContentHash(shell);
  return shell;
}

/** The traversal fixture with its gate moved onto the `shell` engine. */
function shellGateGraph(
  className: string,
  pin: Record<string, unknown>,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  const document = traversalGraph(className);
  const nodes = (document.nodes as Array<Record<string, unknown>>).map((node) =>
    node.id === "conferir"
      ? { ...node, engine: "shell", skill_ref: pin }
      : node,
  );
  return { ...document, nodes, ...extra };
}

test("t332 — a shell node advances, fails and is refused through the paths every node uses", async (parent) => {
  const { baseUrl, token } = await bootUnpatched(parent);
  const { createClaudeCodeDispatch, DispatchError } =
    await loadModule<typeof DispatchModule>(DISPATCH_MODULE);
  const { decodeShellSessionText } =
    await loadModule<typeof SessionTextModule>(SESSION_TEXT_MODULE);
  // Typed inline rather than through a top-level `import type`, like every
  // other module this file reaches for through `loadModule`: what runs is what
  // the loader hands back, and a second spelling of the same path above would
  // be one more thing to keep in step.
  const { ShellAdapter } = await loadModule<
    typeof import("../../src/engine/shell-adapter.ts")
  >("src/engine/shell-adapter.ts");

  await registerSkill(baseUrl, token, WORK_SKILL);

  const shellSkill = shellSkillManifest();
  // The registration is the first assertion of this test: a `201` here means
  // the control plane recomputed the pin over a subset that includes `command`.
  await api(baseUrl, "POST", "/v1/skills", shellSkill, 201, token);
  const pin = {
    id: shellSkill.id,
    version: shellSkill.version,
    hash: shellSkill.hash,
  };

  /**
   * A dispatch with BOTH routes wired: the agent engine for the nodes that
   * declare none, and `shell` for the one that does.
   *
   * The shell route carries no `commandBuilder` seam, unlike every other engine
   * in this file: there is no binary to swap out. What runs is the argv the
   * registered manifest declared, through the adapter's own path, which is the
   * only way these cases could prove anything about it.
   */
  const dispatchWith = (
    workDir: string,
    envOverrides: Record<string, string>,
  ): ((jobId: number) => Promise<DispatchModule.DispatchOutcome>) =>
    createClaudeCodeDispatch({
      urlBase: baseUrl,
      token,
      engines: {
        ...claudeOnly(fakeAdapter()),
        shell: {
          adapter: new ShellAdapter({ graceMs: 300 }),
          decodeSessionText: decodeShellSessionText,
        },
      },
      worktrees: fakeWorktrees(workDir),
      timeoutSeconds: 60,
      resolveInput: gateInput,
      envOverrides,
    });

  /** A job standing on the shell gate, in a class of its own. */
  async function jobOnTheGate(
    className: string,
    executionId: number,
    extra: Record<string, unknown> = {},
  ): Promise<Work> {
    const versionId = await registerGraph(
      baseUrl,
      token,
      shellGateGraph(className, pin, extra),
    );
    return await api<Work>(
      baseUrl,
      "POST",
      "/v1/jobs",
      {
        title: `a deterministic node inside the trail (${className})`,
        entry_node_id: "conferir",
        execution_id: executionId,
        graph_version_id: versionId,
      },
      201,
      token,
    );
  }

  const jobNow = async (id: number): Promise<Work> =>
    await api<Work>(baseUrl, "GET", `/v1/jobs/${id}`, undefined, 200, token);

  const sessionsOf = async (id: number): Promise<Session[]> =>
    (
      await api<{ sessions: Session[] }>(
        baseUrl,
        "GET",
        `/v1/sessions?job_id=${id}`,
        undefined,
        200,
        token,
      )
    ).sessions;

  await parent.test(
    "AT1 — a command that prints a valid report and exits 0 routes the job like any other node",
    async (t) => {
      const workDir = mkdtempSync(path.join(tmpdir(), "cartografo-t332-ok-"));
      const record = path.join(workDir, "received.json");
      t.after(() => {
        rmSync(workDir, { recursive: true, force: true });
      });

      const job = await jobOnTheGate("shell-node-advances", 3320);

      const outcome = await dispatchWith(workDir, {
        SHELL_NODE_RECORD: record,
        SHELL_NODE_REPORT: JSON.stringify({
          resultado: "aprovado",
          outcome: "pass",
          evidencia: "the command read saida.md and exited 0",
        }),
      })(job.id);

      assert.deepEqual(outcome, { blocked: false });
      assert.equal(
        (await jobNow(job.id)).current_node_id,
        "publicar",
        "the report of a command routes exactly like the report of a session",
      );

      const [session] = await sessionsOf(job.id);
      assert.ok(session !== undefined, "the shell node opened a session row");
      assert.equal(
        session.engine,
        "shell",
        "the engine the node declared is the engine the telemetry records",
      );
      assert.equal(session.status, "completed");
      assert.equal(session.exit_code, 0);

      // ...and the command really ran, in the worktree the dispatch minted for
      // it. The sidecar is the only channel that can say so.
      const received = JSON.parse(readFileSync(record, "utf8")) as {
        argv: string[];
        env: Record<string, string>;
        cwd: string;
      };
      assert.deepEqual(
        received.argv,
        [],
        "the manifest declared no argument past the script, and none was invented",
      );
      assert.equal(received.cwd, realpathSync(workDir));
      assert.ok(
        !("PATH" in received.env),
        `the skill allowlisted nothing, so nothing of the runner's environment may cross: ${Object.keys(
          received.env,
        ).join(", ")}`,
      );
    },
  );

  await parent.test(
    "AT2 — a command that exits non-zero blocks the job through the same failure ladder",
    async (t) => {
      const workDir = mkdtempSync(path.join(tmpdir(), "cartografo-t332-fail-"));
      t.after(() => {
        rmSync(workDir, { recursive: true, force: true });
      });

      // One failure is enough to block, so the case is one dispatch instead of
      // three. The ceiling is the GRAPH's own field (t265) and it is what the
      // control plane counts against — no shell-specific branch anywhere.
      const job = await jobOnTheGate("shell-node-fails", 3321, {
        max_consecutive_failures: 1,
      });

      await assert.rejects(
        () =>
          dispatchWith(workDir, { SHELL_NODE_EXIT_CODE: "7" })(job.id),
        (error: unknown) => {
          assert.ok(
            error instanceof DispatchError,
            `expected DispatchError, got: ${String(error)}`,
          );
          return true;
        },
        "a session that did not complete fails the dispatch, whichever engine ran it",
      );

      const [session] = await sessionsOf(job.id);
      assert.ok(session !== undefined);
      assert.equal(session.status, "failed");
      assert.equal(
        session.exit_code,
        7,
        "the exit code is never masked: it is what the command answered",
      );

      const blocked = await jobNow(job.id);
      assert.equal(
        blocked.blocked,
        true,
        "the streak the control plane counts is the same one it counts for a session",
      );
      assert.equal(
        blocked.current_node_id,
        "conferir",
        "and a job that failed did not move",
      );
    },
  );

  /**
   * A command that exits 0 and reports nothing usable (AT3).
   *
   * The path this lands on is t333's, not a shell one: a command that prints no
   * fence at all leaves `parseNodeResult` with nothing, `/finish` closes a
   * session that reported NOTHING against the `output` schema the node's skill
   * pins, and the control plane refuses it — the same refusal an agent session
   * gets for the same silence, with the missing fields quoted. That is the whole
   * claim of FR10: the report protocol is the report protocol, and the engine
   * that produced it is not a term in it. (A fence whose contents are not JSON
   * is a different case since t1580: a failed attempt, retried under the cap.)
   */
  await parent.test(
    "AT3 — a command that exits 0 with no usable report is refused like any other silence",
    async (t) => {
      const workDir = mkdtempSync(path.join(tmpdir(), "cartografo-t332-mute-"));
      t.after(() => {
        rmSync(workDir, { recursive: true, force: true });
      });

      const job = await jobOnTheGate("shell-node-says-nothing", 3322);

      await dispatchWith(workDir, {
        SHELL_NODE_REPORT: "none",
      })(job.id);

      const stuck = await jobNow(job.id);
      assert.equal(
        stuck.current_node_id,
        "conferir",
        "a node whose report was refused may not be routed from",
      );
      assert.equal(stuck.blocked, true);

      const [session] = await sessionsOf(job.id);
      assert.ok(session !== undefined);

      const reason = stuck.block_reason ?? "";
      assert.ok(
        reason.includes(String(session.id)),
        `the producing session is what a reader opens next: ${reason}`,
      );
      assert.ok(
        reason.includes("conferir"),
        `...on the node that produced nothing usable: ${reason}`,
      );
      assert.ok(
        reason.includes("evidencia"),
        `...and a field nobody produced has to be quoted: ${reason}`,
      );

      const { input_requests: pending } = await api<{
        input_requests: Question[];
      }>(
        baseUrl,
        "GET",
        "/v1/input-requests?status=pending",
        undefined,
        200,
        token,
      );
      assert.ok(
        !pending.some((question) => question.job_id === job.id),
        "a refused report stops the work where it is; it does not become a question",
      );

      assert.equal(session.status, "completed", "the command itself did not fail");
    },
  );
});

/* -------------------------------------------------------------------------- */
/* t370 — the node's external inputs, fetched before dispatch (AT18–AT21).     */
/*                                                                            */
/* The ticket's whole claim, end to end and against a real control plane: a    */
/* node declares `external.inputs`, the runner calls the named MCP server      */
/* BEFORE the session exists, and what the session finds is FILES — never the  */
/* server, never the transport, and never the credential that reached it       */
/* (RF-31, RF-32, RF-34). The two ways it can fail block the job with a        */
/* reason, on the same mechanism the other seven pre-session causes use.       */
/*                                                                            */
/* The MCP server is `test/fakes/mcp-server.mjs`, spawned for real over stdio; */
/* the ENGINE is still the fake one, for the reason the conformance kit        */
/* records. Discovery and connection resolution both go through the real       */
/* `ClaudeCodeAdapter`, reading a real `.mcp.json` written for the case — with */
/* `claude mcp list` pointed at a binary that does not exist, so the file      */
/* fallback is what answers, deterministically and with no CLI installed.      */
/* -------------------------------------------------------------------------- */

/** The fake MCP server, as a path the stdio transport can spawn. */
const FAKE_MCP_SERVER = fileURLToPath(
  new URL("../fakes/mcp-server.mjs", import.meta.url),
);

/** A binary that does not exist, so MCP discovery falls back to the files. */
const NO_SUCH_BINARY = path.join(
  tmpdir(),
  "cartografo-binary-that-does-not-exist-370",
);

/**
 * The credential the fake MCP server is configured with.
 *
 * Distinctive on purpose: AT19 sweeps every file of the worktree and every
 * string of the session spec for it, and a value that could plausibly occur
 * anywhere else would make that sweep prove nothing.
 */
const MCP_SECRET = "t370-secret-nobody-else-would-write-c0ffee";

test("t370 — external inputs are fetched before the session and land as files", async (parent) => {
  const { baseUrl, token } = await bootUnpatched(parent);

  interface Call {
    method: string;
    route: string;
    body?: unknown;
  }

  function spy(): { doFetch: typeof fetch; calls: Call[] } {
    const calls: Call[] = [];
    const doFetch: typeof fetch = async (input, init) => {
      calls.push({
        method: init?.method ?? "GET",
        route: String(input).slice(baseUrl.length),
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      });
      return fetch(input, init);
    };
    return { doFetch, calls };
  }

  /** The skill this ticket's nodes pin: it NAMES its external inputs. */
  function externalSkill(): Record<string, unknown> {
    const content = {
      instructions:
        "# Use what was fetched for you\n\n" +
        "The report is at {{input.external.report.path}} " +
        "(sha256 {{input.external.report.sha256}}), and the fixture at " +
        "{{input.external.fixture.path}}.\n\n" +
        "Do what the step asks: {{input.pedido}}.",
      input: {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        required: ["pedido"],
        properties: { pedido: { type: "string", minLength: 1 } },
      },
      output: {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        required: ["nota"],
        properties: { nota: { type: "string", minLength: 1 } },
      },
      checks: [],
      permissions: {
        filesystem: { read: ["**"], write: ["**"] },
        // The session runs network-CLOSED and still gets the fetched bytes:
        // every MCP call finished before `startSession` was reached (FR7).
        network: { allowed: false },
      },
    };

    // The hash is computed here rather than asked for, the same call the
    // factory-bundle tests make: a fixture that asks the implementation what
    // the right answer is proves only that it agrees with itself.
    const digest = createHash("sha256")
      .update(JSON.stringify(canonicalValue(content)), "utf8")
      .digest("hex");

    return {
      id: "use-external-inputs",
      version: "1.0.0",
      hash: `sha256:${digest}`,
      role: "work",
      description: "Does one step with what an MCP server was asked for.",
      preconditions: [],
      origin: { type: "native" },
      ...content,
    };
  }

  const SKILL = externalSkill();
  const registered = await api<{ hash: string }>(
    baseUrl,
    "POST",
    "/v1/skills",
    SKILL,
    201,
    token,
  );
  assert.equal(
    registered.hash,
    SKILL.hash,
    "the registry has to agree with the hash computed here",
  );

  /** The traversal graph, with `implementar` pinning the skill above. */
  function externalGraph(
    className: string,
    inputs: Record<string, unknown>[],
  ): Record<string, unknown> {
    const document = traversalGraph(className);
    const nodes = document.nodes as Array<Record<string, unknown>>;
    return {
      ...document,
      nodes: nodes.map((node) =>
        node.id === "implementar"
          ? {
              ...node,
              skill_ref: {
                id: SKILL.id,
                version: SKILL.version,
                hash: SKILL.hash,
              },
              external: { inputs },
            }
          : node,
      ),
    };
  }

  /** Writes the `.mcp.json` an adapter will read, and returns its directory. */
  function mcpConfig(root: string, mode = "normal"): string {
    writeFileSync(
      path.join(root, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          reports: {
            type: "stdio",
            command: process.execPath,
            args: [FAKE_MCP_SERVER],
            env: {
              CARTOGRAFO_FAKE_MCP_MODE: mode,
              // The whole point of RNF-12/13: the credential lives beside the
              // runner, in the engine's own configuration, and is expanded from
              // the runner's environment. Nothing downstream may ever see it.
              REPORTS_TOKEN: "${REPORTS_MCP_TOKEN}",
            },
          },
        },
      }),
    );
    return root;
  }

  /** What one dispatch's `startSession` was handed, if it was reached at all. */
  interface Seen {
    spec: SessionSpec | null;
    /** Whether each declared `as` already existed when the session opened. */
    present: Record<string, boolean>;
  }

  /**
   * The engine route, with the MCP capabilities live and `startSession`
   * watched.
   *
   * The watcher is what turns "before" into an assertion instead of a hope:
   * the files are looked for in `spec.workingDir` at the instant the session is
   * about to open, not after the dispatch has settled.
   */
  function route(
    configDir: string,
    seen: Seen,
    declared: readonly string[],
  ): Record<string, DispatchModule.EngineRoute> {
    const adapter = new ClaudeCodeAdapter({
      commandBuilder: (spec) => ({
        command: process.execPath,
        args: [FAKE_ENGINE, ...buildCommand(spec).args],
      }),
      graceMs: 300,
      mcpWorkingDir: configDir,
      credentialsPath: path.join(configDir, "no-user-scope-here.json"),
      mcpListCommandBuilder: () => ({ command: NO_SUCH_BINARY, args: [] }),
      probeEnvironment: { REPORTS_MCP_TOKEN: MCP_SECRET },
    });

    const watched: EngineAdapter = {
      engineName: adapter.engineName,
      startSession: async (spec, listener) => {
        seen.spec = spec;
        for (const as of declared) {
          seen.present[as] = existsSync(path.join(spec.workingDir, as));
        }
        return await adapter.startSession(spec, listener);
      },
      getStatus: (id) => adapter.getStatus(id),
      cancel: (id, status) => adapter.cancel(id, status),
      capabilities: () => adapter.capabilities(),
      verifyCli: () => adapter.verifyCli(),
      discoverMcpServers: () => adapter.discoverMcpServers(),
      resolveMcpServerConnection: (name) =>
        adapter.resolveMcpServerConnection(name),
    };

    return {
      "claude-code": {
        adapter: watched,
        decodeSessionText: decodeClaudeCodeSessionText,
      },
    };
  }

  /** Every file under a directory, recursively, as absolute paths. */
  function filesUnder(root: string): string[] {
    return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(root, entry.name);
      return entry.isDirectory() ? filesUnder(full) : [full];
    });
  }

  const REPORT_AS = "external/report.md";
  const FIXTURE_AS = "external/fixture.bin";

  /** The two entries every case below declares, or a variation of them. */
  function twoInputs(): Record<string, unknown>[] {
    return [
      {
        name: "report",
        server: "reports",
        tool: "read_file",
        arguments: { path: "notes/{{input.pedido}}.md" },
        as: REPORT_AS,
      },
      {
        name: "fixture",
        server: "reports",
        tool: "read_blob",
        arguments: {},
        as: FIXTURE_AS,
      },
    ];
  }

  const PEDIDO = "eqx";

  await parent.test(
    "AT18 — both files exist at their declared paths BEFORE startSession, with the fetched bytes",
    async (t) => {
      const { createClaudeCodeDispatch } =
        await loadModule<typeof DispatchModule>(DISPATCH_MODULE);

      const configDir = mkdtempSync(path.join(tmpdir(), "cartografo-t370-mcp-"));
      const workDir = mkdtempSync(path.join(tmpdir(), "cartografo-t370-work-"));
      t.after(() => {
        rmSync(configDir, { recursive: true, force: true });
        rmSync(workDir, { recursive: true, force: true });
      });
      mcpConfig(configDir);

      const versionId = await registerGraph(
        baseUrl,
        token,
        externalGraph("external-inputs-t370-at18", twoInputs()),
      );
      const job = await api<Work>(
        baseUrl,
        "POST",
        "/v1/jobs",
        {
          title: "a ticket whose node declares external inputs",
          entry_node_id: "implementar",
          execution_id: 3701,
          graph_version_id: versionId,
        },
        201,
        token,
      );

      const seen: Seen = { spec: null, present: {} };
      const outcome = await createClaudeCodeDispatch({
        urlBase: baseUrl,
        token,
        engines: route(configDir, seen, [REPORT_AS, FIXTURE_AS]),
        worktrees: fakeWorktrees(workDir),
        timeoutSeconds: 60,
        resolveInput: () => Promise.resolve({ pedido: PEDIDO }),
        envOverrides: {
          FAKE_ENGINE_RECORD: path.join(configDir, "engine.json"),
          FAKE_ENGINE_LINES: linesWithCrossingNote(),
        },
      })(job.id);

      assert.equal(
        outcome.blocked,
        false,
        `the dispatch had to run: ${JSON.stringify(outcome)}`,
      );

      // The ORDER is the property: the bytes are on disk at the instant the
      // session is about to open, not merely by the time the dispatch ends.
      assert.deepEqual(seen.present, { [REPORT_AS]: true, [FIXTURE_AS]: true });

      assert.deepEqual(
        readFileSync(path.join(workDir, REPORT_AS)),
        Buffer.from(mcpReadFileText(`notes/${PEDIDO}.md`), "utf8"),
        "the text tool's answer arrives byte for byte, argument interpolated",
      );
      assert.deepEqual(
        readFileSync(path.join(workDir, FIXTURE_AS)),
        MCP_FIXED_BLOB,
        "and a resource's base64 blob is decoded, not re-encoded as text",
      );

      // What the session was TOLD: the paths and the digests, through the same
      // `{{input.<path>}}` interpolation every other field goes through.
      const instructions = seen.spec?.instructions ?? "";
      const digest = createHash("sha256")
        .update(Buffer.from(mcpReadFileText(`notes/${PEDIDO}.md`), "utf8"))
        .digest("hex");
      assert.ok(
        instructions.includes(REPORT_AS),
        `the instructions have to name the path: ${instructions}`,
      );
      assert.ok(
        instructions.includes(digest),
        `the instructions have to carry the digest: ${instructions}`,
      );
      assert.ok(instructions.includes(FIXTURE_AS), instructions);
    },
  );

  await parent.test(
    "AT19 — the MCP credential reaches nothing the session can read",
    async (t) => {
      const { createClaudeCodeDispatch } =
        await loadModule<typeof DispatchModule>(DISPATCH_MODULE);

      const configDir = mkdtempSync(path.join(tmpdir(), "cartografo-t370-mcp-"));
      const workDir = mkdtempSync(path.join(tmpdir(), "cartografo-t370-work-"));
      t.after(() => {
        rmSync(configDir, { recursive: true, force: true });
        rmSync(workDir, { recursive: true, force: true });
      });
      mcpConfig(configDir);

      const versionId = await registerGraph(
        baseUrl,
        token,
        externalGraph("external-inputs-t370-at19", twoInputs()),
      );
      const job = await api<Work>(
        baseUrl,
        "POST",
        "/v1/jobs",
        {
          title: "a ticket whose server needs a credential",
          entry_node_id: "implementar",
          execution_id: 3702,
          graph_version_id: versionId,
        },
        201,
        token,
      );

      const seen: Seen = { spec: null, present: {} };
      await createClaudeCodeDispatch({
        urlBase: baseUrl,
        token,
        engines: route(configDir, seen, [REPORT_AS, FIXTURE_AS]),
        worktrees: fakeWorktrees(workDir),
        timeoutSeconds: 60,
        resolveInput: () => Promise.resolve({ pedido: PEDIDO }),
        envOverrides: {
          FAKE_ENGINE_RECORD: path.join(configDir, "engine.json"),
          FAKE_ENGINE_LINES: linesWithCrossingNote(),
        },
      })(job.id);

      const spec = seen.spec;
      assert.ok(spec !== null, "the session had to open for this to prove anything");

      assert.ok(
        !JSON.stringify(spec.envOverrides ?? {}).includes(MCP_SECRET),
        "the credential is not an environment variable of the session",
      );
      assert.ok(!spec.instructions.includes(MCP_SECRET), "nor part of the instructions");
      assert.ok(!spec.prompt.includes(MCP_SECRET), "nor of the prompt");

      // Every file of the worktree, the two declared targets included: what was
      // written there is the RESULT of the call, never the secret that allowed
      // it (RF-34).
      for (const file of filesUnder(workDir)) {
        assert.ok(
          !readFileSync(file, "utf8").includes(MCP_SECRET),
          `${file} carries the MCP credential`,
        );
      }
    },
  );

  await parent.test(
    "AT20 — a server nobody's engine names blocks the job, and asks nobody anything",
    async (t) => {
      const { createClaudeCodeDispatch } =
        await loadModule<typeof DispatchModule>(DISPATCH_MODULE);

      const configDir = mkdtempSync(path.join(tmpdir(), "cartografo-t370-mcp-"));
      const workDir = mkdtempSync(path.join(tmpdir(), "cartografo-t370-work-"));
      t.after(() => {
        rmSync(configDir, { recursive: true, force: true });
        rmSync(workDir, { recursive: true, force: true });
      });
      mcpConfig(configDir);

      const versionId = await registerGraph(
        baseUrl,
        token,
        externalGraph("external-inputs-t370-at20", [
          {
            name: "report",
            server: "nobody-has-this",
            tool: "read_file",
            arguments: {},
            as: REPORT_AS,
          },
        ]),
      );
      const job = await api<Work>(
        baseUrl,
        "POST",
        "/v1/jobs",
        {
          title: "a ticket naming a server this machine does not have",
          entry_node_id: "implementar",
          execution_id: 3703,
          graph_version_id: versionId,
        },
        201,
        token,
      );

      const seen: Seen = { spec: null, present: {} };
      const { doFetch, calls } = spy();
      const outcome = await createClaudeCodeDispatch({
        urlBase: baseUrl,
        token,
        doFetch,
        engines: route(configDir, seen, [REPORT_AS]),
        worktrees: fakeWorktrees(workDir),
        timeoutSeconds: 60,
        resolveInput: () => Promise.resolve({ pedido: PEDIDO }),
      })(job.id);

      if (!outcome.blocked) {
        assert.fail("a server discovery does not name blocks the job, it never throws");
      }
      assert.ok(
        outcome.reason.includes("nobody-has-this"),
        `the reason has to name the server, and it reads: ${outcome.reason}`,
      );

      assert.equal(seen.spec, null, "startSession is never reached");
      assert.deepEqual(
        calls.filter(
          (call) => call.method === "POST" && call.route === "/v1/sessions",
        ),
        [],
        "and no session row is written either",
      );

      const after = await api<Work>(
        baseUrl,
        "GET",
        `/v1/jobs/${job.id}`,
        undefined,
        200,
        token,
      );
      assert.equal(after.blocked, true);
      assert.equal(after.block_reason, outcome.reason);

      // No question is raised on this path, and that is structural rather than
      // careful: an `input_request` is created only when a SESSION asks, and no
      // session ever opened. `auto_approvable` does not apply because there is
      // nothing here that could be auto-answered.
      const pending = await api<{ input_requests: Question[] }>(
        baseUrl,
        "GET",
        "/v1/input-requests?status=pending",
        undefined,
        200,
        token,
      );
      assert.deepEqual(
        pending.input_requests.filter((request) => request.job_id === job.id),
        [],
        "an environment fault blocks; it does not ask a person a question",
      );
    },
  );

  await parent.test(
    "AT21 — a call that never answers blocks, naming the server and the tool, once",
    async (t) => {
      const { createClaudeCodeDispatch } =
        await loadModule<typeof DispatchModule>(DISPATCH_MODULE);

      const configDir = mkdtempSync(path.join(tmpdir(), "cartografo-t370-mcp-"));
      const workDir = mkdtempSync(path.join(tmpdir(), "cartografo-t370-work-"));
      t.after(() => {
        rmSync(configDir, { recursive: true, force: true });
        rmSync(workDir, { recursive: true, force: true });
      });
      mcpConfig(configDir, "silent-call");

      const versionId = await registerGraph(
        baseUrl,
        token,
        externalGraph("external-inputs-t370-at21", [
          {
            name: "report",
            server: "reports",
            tool: "read_file",
            arguments: { path: "notes/report.md" },
            as: REPORT_AS,
          },
        ]),
      );
      const job = await api<Work>(
        baseUrl,
        "POST",
        "/v1/jobs",
        {
          title: "a ticket whose server goes quiet",
          entry_node_id: "implementar",
          execution_id: 3704,
          graph_version_id: versionId,
        },
        201,
        token,
      );

      const seen: Seen = { spec: null, present: {} };
      const { doFetch, calls } = spy();
      const outcome = await createClaudeCodeDispatch({
        urlBase: baseUrl,
        token,
        doFetch,
        engines: route(configDir, seen, [REPORT_AS]),
        worktrees: fakeWorktrees(workDir),
        timeoutSeconds: 60,
        // The handshake has its own deadline in this direction, but this one
        // is all the call gets: not what the case measures, so it allows for a
        // loaded machine too (t960).
        mcpCallTimeoutMs: START_UP_ALLOWANCE_MS,
        resolveInput: () => Promise.resolve({ pedido: PEDIDO }),
      })(job.id);

      if (!outcome.blocked) {
        assert.fail("a call that never answers blocks the job");
      }
      assert.ok(outcome.reason.includes("reports"), outcome.reason);
      assert.ok(outcome.reason.includes("read_file"), outcome.reason);

      assert.equal(seen.spec, null, "no session opens on this path");
      assert.equal(
        calls.filter(
          (call) => call.method === "POST" && call.route.endsWith("/blocks"),
        ).length,
        1,
        "one dispatch, one block: nothing retries inside the same tick",
      );
    },
  );
});

/* -------------------------------------------------------------------------- */
/* t423 — a declared artifact leaves the worktree before the worktree does     */
/* -------------------------------------------------------------------------- */

/** The skill of the artifact suite, and the file its sessions declare. */
const ARTIFACT_SKILL_ID = "artifact-crossing";
const ARTIFACT_FILE = "report.md";
const ARTIFACT_ID = 42;
const ARTIFACT_BYTES = "what the step was asked to produce";

/**
 * `do-crossing` with one property of its `output` marked as an artifact.
 *
 * The manifest is the fixture's, edited in the one place this ticket is about:
 * `relatorio` is a string the session fills with a worktree-relative PATH, and
 * `x-artifact: true` is what tells the runner to replace that path with an id
 * before anybody stores the report. Everything else is left alone, so what the
 * cases below measure is the upload and nothing else.
 */
function artifactSkillManifest(): Record<string, unknown> {
  const base = manifest(WORK_SKILL);
  const skill: Record<string, unknown> = {
    ...base,
    id: ARTIFACT_SKILL_ID,
    description:
      "Produces the artifact the step declares, as a file, and names it in the report.",
    output: {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      required: ["nota", "relatorio"],
      properties: {
        nota: { type: "string", minLength: 1 },
        relatorio: { type: "string", minLength: 1, "x-artifact": true },
      },
    },
  };
  skill.hash = manifestContentHash(skill);
  return skill;
}

/**
 * The traversal graph with `implementar` pinned to the artifact skill.
 *
 * The node's own `contract.output_schema` carries the keyword too, because that
 * is the document the RUNNER reads: `resolve-node.ts` hands it the pinned node's
 * contract off the graph-version read the dispatch already makes, and no second
 * round trip is spent finding out what a step declared.
 */
function artifactGraph(
  className: string,
  hash: string,
): Record<string, unknown> {
  const document = traversalGraph(className);
  const nodes = (document.nodes as Array<Record<string, unknown>>).map((node) =>
    node.id === "implementar"
      ? {
          ...node,
          skill_ref: { id: ARTIFACT_SKILL_ID, version: "1.0.0", hash },
          contract: {
            ...(node.contract as Record<string, unknown>),
            output_schema: {
              type: "object",
              required: ["nota"],
              properties: {
                nota: { type: "string", minLength: 1 },
                relatorio: { type: "string", minLength: 1, "x-artifact": true },
              },
            },
          },
        }
      : node,
  );
  return { ...document, nodes };
}

/** The lines a fake session prints when it declares an artifact by path. */
function linesDeclaringArtifact(declared: unknown): string {
  return JSON.stringify([
    { stream: "stdout", text: "I produced what the step asked for." },
    { stream: "stdout", text: "```resultado" },
    {
      stream: "stdout",
      text: JSON.stringify({ nota: "the artifact is ready", relatorio: declared }),
    },
    { stream: "stdout", text: "```" },
  ]);
}

/**
 * The declared output of a step stops being a path and becomes an id (t423).
 *
 * Rafael's 2026-09-05 rule, end to end: an artifact is only what a step's
 * contract declares as output, never everything a session touched. A session
 * writes the file it promised, names it in its closing block, and the runner
 * gets it out of the worktree — BEFORE `release()` discards that worktree, and
 * off the disk afterwards, so the file does not then trip the uncommitted-work
 * guard that same release feeds.
 *
 * **One route is stubbed, and only one.** `POST /v1/sessions/:id/artifacts` is
 * the sibling ficha t422's to build, and it had not landed when this suite was
 * written: the control plane below is the real one, booted the same way every
 * other case here boots it, and the injected `doFetch` answers that ONE route
 * and delegates every other call untouched. So what is proved is the whole of
 * this ticket's own surface — when the upload happens, what it sends, what the
 * report becomes, what the worktree keeps — with the store's own behaviour left
 * to the ficha that owns it. Point the stub at the real route once t422 is in.
 */
test("t423 — a declared artifact is uploaded, the report carries its id, and the job moves on", async (parent) => {
  const { baseUrl, token } = await bootUnpatched(parent);

  await registerSkill(baseUrl, token, WORK_SKILL);
  await registerSkill(baseUrl, token, GATE_SKILL);
  const artifactSkill = artifactSkillManifest();
  await api(baseUrl, "POST", "/v1/skills", artifactSkill, 201, token);

  /** One call the dispatch made, as the stub in front of `fetch` saw it. */
  interface Traced {
    method: string;
    route: string;
    headers: Record<string, string>;
    body: unknown;
  }

  /**
   * A `fetch` that answers the artifact route itself and delegates the rest.
   *
   * The upload's body is RAW bytes, not JSON, so it is kept as text rather than
   * parsed: this is the one call of the dispatch that is not an envelope.
   */
  function stubArtifacts(): { doFetch: typeof fetch; calls: Traced[] } {
    const calls: Traced[] = [];
    const doFetch: typeof fetch = async (input, init) => {
      const route = String(input).slice(baseUrl.length);
      const headers: Record<string, string> = {};
      for (const [name, value] of new Headers(init?.headers)) headers[name] = value;
      const raw = init?.body;
      calls.push({
        method: init?.method ?? "GET",
        route,
        headers,
        body:
          typeof raw === "string"
            ? JSON.parse(raw)
            : raw === undefined || raw === null
              ? undefined
              : Buffer.from(raw as Uint8Array).toString("utf8"),
      });

      if (/^\/v1\/sessions\/\d+\/artifacts$/.test(route)) {
        return new Response(JSON.stringify({ id: ARTIFACT_ID, session_id: 1, name: "relatorio" }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      }
      return await fetch(input, init);
    };
    return { doFetch, calls };
  }

  /** A job standing on the artifact-producing node, in a class of its own. */
  async function jobOnImplementar(
    className: string,
    executionId: number,
  ): Promise<Work> {
    const versionId = await registerGraph(
      baseUrl,
      token,
      artifactGraph(className, artifactSkill.hash as string),
    );
    return await api<Work>(
      baseUrl,
      "POST",
      "/v1/jobs",
      {
        title: `ticket whose step declares an artifact (${className})`,
        entry_node_id: "implementar",
        execution_id: executionId,
        graph_version_id: versionId,
      },
      201,
      token,
    );
  }

  /** The uploads the dispatch made, in order. */
  function uploads(calls: Traced[]): Traced[] {
    return calls.filter(
      (call) => call.method === "POST" && call.route.endsWith("/artifacts"),
    );
  }

  /** The blocks it posted for one job, as the reasons they carry. */
  function blockReasons(calls: Traced[], jobId: number): string[] {
    return calls
      .filter(
        (call) =>
          call.method === "POST" && call.route === `/v1/jobs/${jobId}/blocks`,
      )
      .map((call) => String((call.body as { reason: unknown }).reason));
  }

  /** The transitions it posted, in order, as `to_node_id` values. */
  function transitions(calls: Traced[]): string[] {
    return calls
      .filter(
        (call) => call.method === "POST" && call.route.endsWith("/transitions"),
      )
      .map((call) => (call.body as { to_node_id: string }).to_node_id);
  }

  /** The sessions the job has, as the control plane projects them. */
  async function sessionsOf(
    jobId: number,
  ): Promise<Array<{ id: number; output: unknown }>> {
    const { sessions } = await api<{
      sessions: Array<{ id: number; output: unknown }>;
    }>(baseUrl, "GET", `/v1/sessions?job_id=${jobId}`, undefined, 200, token);
    return sessions;
  }

  /** The dispatch every case below runs, with its own lines and its own dir. */
  function runDispatch(
    createClaudeCodeDispatch: typeof DispatchModule.createClaudeCodeDispatch,
    workDir: string,
    doFetch: typeof fetch,
    lines: string,
    writeFiles?: Record<string, string>,
  ): (jobId: number) => Promise<DispatchModule.DispatchOutcome> {
    return createClaudeCodeDispatch({
      urlBase: baseUrl,
      token,
      doFetch,
      engines: claudeOnly(fakeAdapter()),
      worktrees: fakeWorktrees(workDir),
      resolveInput: () => Promise.resolve({ pedido: "produce the artifact" }),
      timeoutSeconds: 60,
      envOverrides: {
        FAKE_ENGINE_LINES: lines,
        ...(writeFiles === undefined
          ? {}
          : { FAKE_ENGINE_WRITE_FILES: JSON.stringify(writeFiles) }),
      },
    });
  }

  await parent.test(
    "t423 AT — the file the session declared goes up once, and the report carries the id",
    async (t) => {
      const { createClaudeCodeDispatch } =
        await loadModule<typeof DispatchModule>(DISPATCH_MODULE);

      const workDir = mkdtempSync(path.join(tmpdir(), "cartografo-t423-ok-"));
      t.after(() => {
        rmSync(workDir, { recursive: true, force: true });
      });

      const job = await jobOnImplementar("travessia-t423-ok", 4231);
      const { doFetch, calls } = stubArtifacts();

      await runDispatch(
        createClaudeCodeDispatch,
        workDir,
        doFetch,
        linesDeclaringArtifact(ARTIFACT_FILE),
        { [ARTIFACT_FILE]: ARTIFACT_BYTES },
      )(job.id);

      const sent = uploads(calls);
      assert.equal(sent.length, 1, "one declared artifact is one upload");
      const [session] = await sessionsOf(job.id);
      assert.equal(sent[0].route, `/v1/sessions/${String(session.id)}/artifacts`);
      assert.equal(sent[0].headers["content-type"], "application/octet-stream");
      assert.equal(
        sent[0].headers["x-artifact-name"],
        "relatorio",
        "the name is the contract's own property key",
      );
      assert.equal(sent[0].headers.authorization, `Bearer ${token}`);
      assert.equal(
        sent[0].body,
        ARTIFACT_BYTES,
        "the bytes of the file the session actually wrote",
      );

      assert.deepEqual(
        session.output,
        { nota: "the artifact is ready", relatorio: String(ARTIFACT_ID) },
        "the control plane accepted the report, and it names an artifact id, never a local path",
      );
      assert.ok(
        !existsSync(path.join(workDir, ARTIFACT_FILE)),
        "the uploaded file leaves the worktree, or it trips the uncommitted-work guard",
      );

      assert.deepEqual(blockReasons(calls, job.id), [], "nothing stopped this work");
      assert.deepEqual(transitions(calls), ["conferir"], "and it moved off the node");

      const after = await api<Work>(
        baseUrl,
        "GET",
        `/v1/jobs/${job.id}`,
        undefined,
        200,
        token,
      );
      assert.equal(after.current_node_id, "conferir");
      assert.equal(after.blocked, false);
    },
  );

  await parent.test(
    "t423 AT — a declared artifact the session never wrote blocks the work on its node",
    async (t) => {
      const { createClaudeCodeDispatch } =
        await loadModule<typeof DispatchModule>(DISPATCH_MODULE);

      const workDir = mkdtempSync(path.join(tmpdir(), "cartografo-t423-gone-"));
      t.after(() => {
        rmSync(workDir, { recursive: true, force: true });
      });

      const job = await jobOnImplementar("travessia-t423-gone", 4232);
      const { doFetch, calls } = stubArtifacts();

      await runDispatch(
        createClaudeCodeDispatch,
        workDir,
        doFetch,
        linesDeclaringArtifact("never-written.md"),
      )(job.id);

      assert.deepEqual(
        uploads(calls),
        [],
        "a declaration that failed its checks never reaches the network",
      );
      assert.deepEqual(
        transitions(calls),
        [],
        "and a report that was never stored may not move the work",
      );

      const reasons = blockReasons(calls, job.id);
      assert.equal(reasons.length, 1, "exactly one block, posted by exactly one owner");
      assert.ok(
        reasons[0].includes("never-written.md"),
        `the file the session named has to be quoted: ${reasons[0]}`,
      );
      assert.ok(
        reasons[0].includes("relatorio"),
        `...and the property that declared it: ${reasons[0]}`,
      );

      const [session] = await sessionsOf(job.id);
      assert.equal(
        session.output,
        null,
        "the control plane was never handed a report carrying a bare worktree path",
      );

      const after = await api<Work>(
        baseUrl,
        "GET",
        `/v1/jobs/${job.id}`,
        undefined,
        200,
        token,
      );
      assert.equal(after.current_node_id, "implementar", "the work stays where it failed");
      assert.equal(after.blocked, true);
    },
  );

  await parent.test(
    "t423 AT — a declared path that escapes the worktree blocks the work, naming the escape",
    async (t) => {
      const { createClaudeCodeDispatch } =
        await loadModule<typeof DispatchModule>(DISPATCH_MODULE);

      const workDir = mkdtempSync(path.join(tmpdir(), "cartografo-t423-escape-"));
      t.after(() => {
        rmSync(workDir, { recursive: true, force: true });
      });

      const job = await jobOnImplementar("travessia-t423-escape", 4233);
      const { doFetch, calls } = stubArtifacts();
      const escape = "../../etc/passwd";

      await runDispatch(
        createClaudeCodeDispatch,
        workDir,
        doFetch,
        linesDeclaringArtifact(escape),
        { [ARTIFACT_FILE]: ARTIFACT_BYTES },
      )(job.id);

      assert.deepEqual(uploads(calls), [], "nothing outside the worktree is ever read");
      assert.deepEqual(transitions(calls), []);

      const reasons = blockReasons(calls, job.id);
      assert.equal(reasons.length, 1);
      assert.ok(
        reasons[0].includes(escape),
        `the path that escaped has to be quoted: ${reasons[0]}`,
      );
      assert.ok(
        reasons[0].includes("relatorio"),
        `...and the property that declared it: ${reasons[0]}`,
      );

      const after = await api<Work>(
        baseUrl,
        "GET",
        `/v1/jobs/${job.id}`,
        undefined,
        200,
        token,
      );
      assert.equal(after.current_node_id, "implementar");
      assert.equal(after.blocked, true);
    },
  );
});

/* -------------------------------------------------------------------------- */
/* t371 — the way out: the declared output leaves once, or a person decides    */
/*                                                                            */
/* The other half of §3.6, end to end and against a real control plane: an     */
/* outward write happens only after the control plane ACCEPTED the step's      */
/* report (RF-33); a step attempted again does not deliver twice (RF-35); a    */
/* step the map marked `unsafe_to_retry` calls a person instead of repeating   */
/* itself (RF-36); and every call is written down (RF-37).                     */
/*                                                                            */
/* The MCP server is `test/fakes/mcp-server.mjs`, spawned for real over stdio, */
/* with its `deliver` tool keeping a log on disk: the count of `ok` lines in   */
/* that file is the number of deliveries the far side really received, which   */
/* is the only number RF-35 is about. A counter in this process would not      */
/* survive the client pool closing between two dispatches — which is exactly   */
/* the window a duplicate write slips through.                                 */
/* -------------------------------------------------------------------------- */

test("t371 — a node's declared output is delivered once, after the report is accepted", async (parent) => {
  const { baseUrl, token } = await bootUnpatched(parent);

  /**
   * The deadline of a delivery that hangs (t960).
   *
   * `write-external-outputs.ts` gives the handshake the same deadline as the
   * call, and the server is a `node` that has to boot before it can answer one.
   * These cases assert how many attempts happen and what a person is asked, so
   * the window's length is not what they measure.
   */
  const DELIVERY_WINDOW_MS = START_UP_ALLOWANCE_MS;

  /** One row of `external_call`, as `/v1` publishes it. */
  interface ExternalCall {
    id: number;
    node_id: string;
    direction: string;
    name: string;
    server: string;
    tool: string;
    started_at: string;
    finished_at: string | null;
    outcome: string | null;
    result_summary: string | null;
  }

  /** One question, as `GET /v1/input-requests` projects it. */
  interface Question {
    id: number;
    job_id: number;
    node_id: string | null;
    question: string;
    context: string | null;
    options: string[] | null;
    auto_approvable: boolean;
    status: string;
    origin: string | null;
  }

  /** The skill `implementar` pins here: its `output` is what `from` names. */
  function deliverySkill(): Record<string, unknown> {
    const content = {
      instructions:
        "# Do the step\n\nDo what the step asks: {{input.pedido}}.\n\n" +
        "Report the note under `nota`; what happens to it afterwards is not yours.",
      input: {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        required: ["pedido"],
        properties: { pedido: { type: "string", minLength: 1 } },
      },
      output: {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        required: ["nota"],
        properties: { nota: { type: "string", minLength: 1 } },
      },
      checks: [],
      permissions: {
        filesystem: { read: ["**"], write: ["**"] },
        // The session never reaches the server: the delivery happens after it
        // is terminal, from the runner, with the runner's own credential.
        network: { allowed: false },
      },
    };

    const digest = createHash("sha256")
      .update(JSON.stringify(canonicalValue(content)), "utf8")
      .digest("hex");

    return {
      id: "deliver-crossing",
      version: "1.0.0",
      hash: `sha256:${digest}`,
      role: "work",
      description: "Does one step whose result is handed over outside.",
      preconditions: [],
      origin: { type: "native" },
      ...content,
    };
  }

  const SKILL = deliverySkill();
  await api(baseUrl, "POST", "/v1/skills", SKILL, 201, token);

  /** The entry every case declares, unless it overrides something. */
  function delivery(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      name: "delivered_note",
      server: "reports",
      tool: MCP_DELIVER_TOOL,
      arguments: { folder: "clients/{{input.job.id}}" },
      from: "nota",
      ...overrides,
    };
  }

  /** The traversal graph, with `implementar` pinning the skill and delivering. */
  function deliveryGraph(
    className: string,
    outputs: Record<string, unknown>[],
    unsafe = false,
  ): Record<string, unknown> {
    const document = traversalGraph(className);
    const nodes = document.nodes as Array<Record<string, unknown>>;
    return {
      ...document,
      nodes: nodes.map((node) =>
        node.id === "implementar"
          ? {
              ...node,
              skill_ref: { id: SKILL.id, version: SKILL.version, hash: SKILL.hash },
              external: { outputs },
              ...(unsafe ? { unsafe_to_retry: true } : {}),
            }
          : node,
      ),
    };
  }

  /** Writes the `.mcp.json` an adapter reads, pointed at the delivery log. */
  /**
   * `lateBoot` is how a server comes up late without an edit to the fake: a
   * module that runs before it, which reports the pid and then holds the boot
   * for as long as a loaded machine would (t960).
   */
  function mcpConfig(
    root: string,
    mode: string,
    logPath: string,
    lateBoot?: { pidPath: string },
  ): string {
    const before =
      lateBoot === undefined
        ? []
        : [
            "--import=data:text/javascript," +
              encodeURIComponent(
                `import { writeFileSync } from "node:fs";` +
                  `writeFileSync(${JSON.stringify(lateBoot.pidPath)}, String(process.pid));` +
                  `await new Promise((resolve) => setTimeout(resolve, ${String(SLOW_BOOT_DELAY_MS)}));`,
              ),
          ];
    writeFileSync(
      path.join(root, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          reports: {
            type: "stdio",
            command: process.execPath,
            args: [...before, FAKE_MCP_SERVER],
            env: {
              CARTOGRAFO_FAKE_MCP_MODE: mode,
              CARTOGRAFO_FAKE_MCP_CALL_LOG: logPath,
            },
          },
        },
      }),
    );
    return root;
  }

  /** The engine route, with the MCP capabilities live and sessions counted. */
  function route(
    configDir: string,
    opened: SessionSpec[],
  ): Record<string, DispatchModule.EngineRoute> {
    const adapter = new ClaudeCodeAdapter({
      commandBuilder: (spec) => ({
        command: process.execPath,
        args: [FAKE_ENGINE, ...buildCommand(spec).args],
      }),
      graceMs: 300,
      mcpWorkingDir: configDir,
      credentialsPath: path.join(configDir, "no-user-scope-here.json"),
      mcpListCommandBuilder: () => ({ command: NO_SUCH_BINARY, args: [] }),
    });

    const watched: EngineAdapter = {
      engineName: adapter.engineName,
      startSession: async (spec, listener) => {
        opened.push(spec);
        return await adapter.startSession(spec, listener);
      },
      getStatus: (id) => adapter.getStatus(id),
      cancel: (id, status) => adapter.cancel(id, status),
      capabilities: () => adapter.capabilities(),
      verifyCli: () => adapter.verifyCli(),
      discoverMcpServers: () => adapter.discoverMcpServers(),
      resolveMcpServerConnection: (name) => adapter.resolveMcpServerConnection(name),
    };

    return {
      "claude-code": { adapter: watched, decodeSessionText: decodeClaudeCodeSessionText },
    };
  }

  /** Everything one case needs on disk, torn down with the case. */
  function scratch(
    t: TestHook,
    label: string,
    mode: string,
    lateBoot?: { pidPath: string },
  ): {
    configDir: string;
    workDir: string;
    logPath: string;
    opened: SessionSpec[];
  } {
    const configDir = mkdtempSync(path.join(tmpdir(), `cartografo-t371-${label}-mcp-`));
    const workDir = mkdtempSync(path.join(tmpdir(), `cartografo-t371-${label}-work-`));
    t.after(() => {
      rmSync(configDir, { recursive: true, force: true });
      rmSync(workDir, { recursive: true, force: true });
    });
    const logPath = path.join(configDir, "deliveries.jsonl");
    mcpConfig(configDir, mode, logPath, lateBoot);
    return { configDir, workDir, logPath, opened: [] };
  }

  /** The dispatch every case below builds, differing only in what it is given. */
  function dispatchWith(
    build: typeof DispatchModule.createClaudeCodeDispatch,
    place: ReturnType<typeof scratch>,
    lines: string,
    extra: Partial<DispatchModule.ClaudeCodeDispatchOptions> = {},
  ): (jobId: number) => Promise<DispatchModule.DispatchOutcome> {
    return build({
      urlBase: baseUrl,
      token,
      engines: route(place.configDir, place.opened),
      worktrees: fakeWorktrees(place.workDir),
      timeoutSeconds: 60,
      resolveInput: () => Promise.resolve({ pedido: "eqx" }),
      // The ladder's own waits, cut to nothing: what the case is about is how
      // MANY attempts happen, never how long they take.
      outputWriteBackoffMs: [10, 10],
      envOverrides: {
        FAKE_ENGINE_RECORD: path.join(place.configDir, "engine.json"),
        FAKE_ENGINE_LINES: lines,
      },
      ...extra,
    });
  }

  /** The call log of one job, as the control plane has it. */
  async function callsOf(jobId: number): Promise<ExternalCall[]> {
    const listed = await api<{ external_calls: ExternalCall[] }>(
      baseUrl,
      "GET",
      `/v1/jobs/${jobId}/external-calls`,
      undefined,
      200,
      token,
    );
    return listed.external_calls;
  }

  /** How many deliveries the far side really accepted. */
  function landed(logPath: string): number {
    return mcpDeliveryLog(logPath).filter((entry) => entry.fate === "ok").length;
  }

  /** A job standing on `implementar`, on a graph of its own. */
  async function jobOn(
    className: string,
    executionId: number,
    outputs: Record<string, unknown>[] = [delivery()],
    unsafe = false,
  ): Promise<Work> {
    const versionId = await registerGraph(
      baseUrl,
      token,
      deliveryGraph(className, outputs, unsafe),
    );
    return await api<Work>(
      baseUrl,
      "POST",
      "/v1/jobs",
      {
        title: "a ticket whose node hands its result over outside",
        entry_node_id: "implementar",
        execution_id: executionId,
        graph_version_id: versionId,
      },
      201,
      token,
    );
  }

  await parent.test(
    "AT1 — an accepted report delivers once, records two rows, and then transitions",
    async (t) => {
      const { createClaudeCodeDispatch } =
        await loadModule<typeof DispatchModule>(DISPATCH_MODULE);
      const place = scratch(t, "at1", "normal");
      const job = await jobOn("delivery-t371-at1", 3710);

      const outcome = await dispatchWith(
        createClaudeCodeDispatch,
        place,
        linesWithCrossingNote(),
      )(job.id);
      assert.equal(outcome.blocked, false, JSON.stringify(outcome));

      const deliveries = mcpDeliveryLog(place.logPath);
      assert.equal(deliveries.length, 1, "one declared output is one call");
      assert.equal(deliveries[0].fate, "ok");
      assert.deepEqual(
        deliveries[0].args,
        // The declared argument with `{{input.job.id}}` resolved, plus the value
        // at `from` under the name the declaration gave it.
        { folder: `clients/${String(job.id)}`, nota: "the step left saida.md ready" },
      );

      // ONE row per call, written in two phases and updated once — t370's own
      // shape, and not the two rows this ticket's acceptance criteria assumed
      // (`docs/spec/mcp-client.md` §6: "the row is updated once rather than
      // duplicated"). The two phases are still observable, and that is what is
      // asserted: an opening instant and a closing one, in that order.
      const calls = await callsOf(job.id);
      assert.equal(calls.length, 1, JSON.stringify(calls));
      assert.equal(calls[0].direction, "output");
      assert.equal(calls[0].name, "delivered_note");
      assert.equal(calls[0].server, "reports");
      assert.equal(calls[0].tool, MCP_DELIVER_TOOL);
      assert.equal(calls[0].outcome, "ok");
      assert.ok(
        calls[0].finished_at !== null && calls[0].started_at <= calls[0].finished_at,
        `the intent is written before the call and completed after it: ${JSON.stringify(calls[0])}`,
      );

      const after = await api<Work>(baseUrl, "GET", `/v1/jobs/${job.id}`, undefined, 200, token);
      assert.equal(after.current_node_id, "conferir", "and only then does the work move");
      assert.equal(after.blocked, false);

      // The ordering, asserted rather than assumed: the transition is recorded
      // no earlier than the delivery it depends on.
      const { events } = await api<{ events: { type: string; occurred_at: string }[] }>(
        baseUrl,
        "GET",
        `/v1/jobs/${job.id}/events`,
        undefined,
        200,
        token,
      );
      const moved = events.find((event) => event.type === "job.transitioned");
      assert.ok(moved !== undefined, JSON.stringify(events.map((event) => event.type)));
      assert.ok(
        String(calls[0].finished_at) <= moved.occurred_at,
        `the transition (${moved.occurred_at}) may not precede the delivery ` +
          `(${String(calls[0].finished_at)})`,
      );
    },
  );

  await parent.test(
    "AT2 — a report the control plane REFUSED delivers nothing at all",
    async (t) => {
      const { createClaudeCodeDispatch } =
        await loadModule<typeof DispatchModule>(DISPATCH_MODULE);
      const place = scratch(t, "at2", "normal");
      const job = await jobOn("delivery-t371-at2", 3711);

      // Prose and no fenced block: `implementar` pins a skill whose `output`
      // requires `nota`, so the control plane refuses the report and the work
      // holds on the node. RF-33 is structural here — `advance()` is never
      // reached, so there is no code path from a refused report to a delivery.
      // The dispatch itself resolves normally — a refused report is the control
      // plane's block, posted by `blockForOutputSchemaRefusal`, and t268 chose
      // not to make it a `{blocked: true}` ending. What the case is about is the
      // job's state and the silence on the wire.
      await dispatchWith(createClaudeCodeDispatch, place, linesWithoutBlock())(job.id);

      assert.deepEqual(mcpDeliveryLog(place.logPath), [], "nothing left this machine");
      assert.deepEqual(await callsOf(job.id), [], "and nothing was recorded either");

      const after = await api<Work>(baseUrl, "GET", `/v1/jobs/${job.id}`, undefined, 200, token);
      assert.equal(after.current_node_id, "implementar", "the work holds at the node");
      assert.equal(after.blocked, true);
    },
  );

  await parent.test(
    "AT3 — the same job and node dispatched again skips the delivery it already made",
    async (t) => {
      const { createClaudeCodeDispatch } =
        await loadModule<typeof DispatchModule>(DISPATCH_MODULE);
      const place = scratch(t, "at3", "normal");
      const job = await jobOn("delivery-t371-at3", 3712);

      const dispatch = dispatchWith(createClaudeCodeDispatch, place, linesWithCrossingNote());
      await dispatch(job.id);
      assert.equal(landed(place.logPath), 1);

      // Back to the node it came from, the way the rework cycle does it: the
      // job is on `conferir` now, so it is put back by hand — what is under
      // test is the SECOND delivery attempt, not how the work got there.
      await api(
        baseUrl,
        "POST",
        `/v1/jobs/${job.id}/transitions`,
        { to_node_id: "implementar", actor: { type: "user", ref: "rafael" } },
        200,
        token,
      );

      const again = await dispatch(job.id);
      assert.equal(again.blocked, false, JSON.stringify(again));

      assert.equal(
        landed(place.logPath),
        1,
        "RF-35: the far side received the delivery once, whatever this side did",
      );

      const calls = await callsOf(job.id);
      assert.deepEqual(
        calls.map((call) => call.outcome),
        ["ok", "skipped_duplicate"],
        "the skip is recorded as a skip, never as an `ok` nobody made",
      );
    },
  );

  await parent.test(
    "AT4 — a safe node retries the CALL, not the session, and lands exactly one delivery",
    async (t) => {
      const { createClaudeCodeDispatch } =
        await loadModule<typeof DispatchModule>(DISPATCH_MODULE);
      const place = scratch(t, "at4", "deliver-fails-twice");
      const job = await jobOn("delivery-t371-at4", 3713);

      const outcome = await dispatchWith(
        createClaudeCodeDispatch,
        place,
        linesWithCrossingNote(),
      )(job.id);
      assert.equal(outcome.blocked, false, JSON.stringify(outcome));

      const deliveries = mcpDeliveryLog(place.logPath);
      assert.deepEqual(
        deliveries.map((entry) => entry.fate),
        ["error", "error", "ok"],
        "three attempts, and only the third one landed",
      );
      assert.equal(landed(place.logPath), 1);

      assert.equal(
        place.opened.length,
        1,
        "ONE session for the whole thing: the ladder retries the call, never the step",
      );

      const calls = await callsOf(job.id);
      assert.deepEqual(
        calls.map((call) => call.outcome),
        ["error", "error", "ok"],
        "every attempt has its own row: the log is what happened, not what worked",
      );

      const after = await api<Work>(baseUrl, "GET", `/v1/jobs/${job.id}`, undefined, 200, token);
      assert.equal(after.current_node_id, "conferir");
    },
  );

  await parent.test(
    "AT5 — a safe node whose delivery never lands stops the work with a reason",
    async (t) => {
      const { createClaudeCodeDispatch } =
        await loadModule<typeof DispatchModule>(DISPATCH_MODULE);
      const place = scratch(t, "at5", "deliver-fails-twice");
      const job = await jobOn("delivery-t371-at5", 3714);

      const outcome = await dispatchWith(
        createClaudeCodeDispatch,
        place,
        linesWithCrossingNote(),
        // Two rungs is one fewer than the fake server needs, so the ladder runs
        // out with the delivery still unmade.
        { maxOutputWriteAttempts: 2 },
      )(job.id);

      assert.equal(outcome.blocked, true, JSON.stringify(outcome));
      assert.match(String(outcome.reason), /delivered_note/);
      assert.match(String(outcome.reason), /reports/);

      assert.equal(landed(place.logPath), 0);

      const after = await api<Work>(baseUrl, "GET", `/v1/jobs/${job.id}`, undefined, 200, token);
      assert.equal(after.current_node_id, "implementar", "the transition is never published");
      assert.equal(after.blocked, true);
      assert.match(String(after.block_reason), /delivered_note/);

      const pending = await api<{ input_requests: Question[] }>(
        baseUrl,
        "GET",
        `/v1/input-requests?job_id=${job.id}`,
        undefined,
        200,
        token,
      );
      assert.deepEqual(pending.input_requests, [], "a safe node asks nobody: it stops");
    },
  );

  await parent.test(
    "AT6 — an unsafe node whose call times out asks a person, with three options",
    async (t) => {
      const { createClaudeCodeDispatch } =
        await loadModule<typeof DispatchModule>(DISPATCH_MODULE);
      const place = scratch(t, "at6", "deliver-hangs-once");
      const job = await jobOn("delivery-t371-at6", 3715, [delivery()], true);

      const outcome = await dispatchWith(
        createClaudeCodeDispatch,
        place,
        linesWithCrossingNote(),
        { mcpCallTimeoutMs: DELIVERY_WINDOW_MS },
      )(job.id);

      // Asking is a successful dispatch, exactly as every other question is:
      // what blocks the job is the write of the input request itself.
      assert.equal(outcome.blocked, false, JSON.stringify(outcome));

      assert.deepEqual(
        mcpDeliveryLog(place.logPath).map((entry) => entry.fate),
        ["hang"],
        "one attempt and no more: repeating is what the flag forbids",
      );

      const asked = await api<{ input_requests: Question[] }>(
        baseUrl,
        "GET",
        `/v1/input-requests?job_id=${job.id}`,
        undefined,
        200,
        token,
      );
      assert.equal(asked.input_requests.length, 1, JSON.stringify(asked));
      const question = asked.input_requests[0];
      assert.equal(question.origin, "external_output_write");
      assert.equal(question.auto_approvable, false);
      assert.equal(question.node_id, "implementar");
      assert.deepEqual(question.options, ["retry", "skip this output", "mark as done"]);
      assert.match(question.question, /writes outside the system/);
      assert.match(String(question.context), /delivered_note/);

      const after = await api<Work>(baseUrl, "GET", `/v1/jobs/${job.id}`, undefined, 200, token);
      assert.equal(after.blocked, true, "the question is what blocks it");
      assert.equal(after.current_node_id, "implementar");
    },
  );

  await parent.test(
    "AT7 — answering `skip this output` moves the work with no session and no worktree",
    async (t) => {
      const { createClaudeCodeDispatch } =
        await loadModule<typeof DispatchModule>(DISPATCH_MODULE);
      const place = scratch(t, "at7", "deliver-hangs");
      const job = await jobOn("delivery-t371-at7", 3716, [delivery()], true);

      const dispatch = dispatchWith(createClaudeCodeDispatch, place, linesWithCrossingNote(), {
        mcpCallTimeoutMs: DELIVERY_WINDOW_MS,
      });
      await dispatch(job.id);

      const asked = await api<{ input_requests: Question[] }>(
        baseUrl,
        "GET",
        `/v1/input-requests?job_id=${job.id}`,
        undefined,
        200,
        token,
      );
      assert.equal(asked.input_requests.length, 1, JSON.stringify(asked));

      await api(
        baseUrl,
        "PATCH",
        `/v1/input-requests/${asked.input_requests[0].id}/answer`,
        { answer: "skip this output", answered_by: ANSWERED_BY },
        200,
        token,
      );

      const sessionsBefore = place.opened.length;
      const settled = await dispatch(job.id);
      assert.equal(settled.blocked, false, JSON.stringify(settled));

      assert.equal(
        place.opened.length,
        sessionsBefore,
        "re-opening the step's session is exactly the repeat `unsafe_to_retry` forbids",
      );
      assert.equal(
        mcpDeliveryLog(place.logPath).length,
        1,
        "and the server is not called a second time either",
      );

      const calls = await callsOf(job.id);
      assert.equal(
        calls.at(-1)?.outcome,
        "skipped_by_person",
        `the decision is recorded as what it was: ${JSON.stringify(calls)}`,
      );

      const after = await api<Work>(baseUrl, "GET", `/v1/jobs/${job.id}`, undefined, 200, token);
      assert.equal(after.current_node_id, "conferir", "the work moves on the person's word");
      assert.equal(after.blocked, false);
    },
  );

  await parent.test(
    "t960 AT10 — a server that boots late still gets its one attempt, inside a window that allows for it",
    async (t) => {
      const { createClaudeCodeDispatch } =
        await loadModule<typeof DispatchModule>(DISPATCH_MODULE);
      const pidPath = path.join(mkdtempSync(path.join(tmpdir(), "cartografo-t960-pid-")), "pid");
      t.after(() => rmSync(path.dirname(pidPath), { recursive: true, force: true }));
      const place = scratch(t, "t960-late", "deliver-hangs-once", { pidPath });
      const job = await jobOn("delivery-t960-late", 39601, [delivery()], true);

      const outcome = await dispatchWith(
        createClaudeCodeDispatch,
        place,
        linesWithCrossingNote(),
        { mcpCallTimeoutMs: DELIVERY_WINDOW_MS },
      )(job.id);

      assert.equal(outcome.blocked, false, JSON.stringify(outcome));
      assert.deepEqual(
        mcpDeliveryLog(place.logPath).map((entry) => entry.fate),
        ["hang"],
        "the handshake took as long as the machine made it, and the one attempt still happened",
      );
    },
  );

  await parent.test(
    "t960 AT10 — a handshake that runs out of time closes the server it started",
    async (t) => {
      const { createClaudeCodeDispatch } =
        await loadModule<typeof DispatchModule>(DISPATCH_MODULE);
      const pidPath = path.join(mkdtempSync(path.join(tmpdir(), "cartografo-t960-pid-")), "pid");
      const reapServer = (): void => {
        if (!existsSync(pidPath)) return;
        try {
          process.kill(Number(readFileSync(pidPath, "utf8")), "SIGKILL");
        } catch {
          /* already gone: what this test wants */
        }
      };
      // A server left behind keeps this file's process open through its pipes,
      // so a red here has to end in a report and not in a hung suite.
      t.after(() => {
        reapServer();
        rmSync(path.dirname(pidPath), { recursive: true, force: true });
      });
      const place = scratch(t, "t960-leak", "normal", { pidPath });
      const job = await jobOn("delivery-t960-leak", 39602, [delivery()], true);

      // Shorter than the boot, so the handshake is what runs out.
      await dispatchWith(createClaudeCodeDispatch, place, linesWithCrossingNote(), {
        mcpCallTimeoutMs: 1_000,
      })(job.id);

      // A server stopped before it reported its pid left nothing to look for.
      const limit = Date.now() + 5_000;
      while (!existsSync(pidPath) && Date.now() < limit) await delay(50);
      if (!existsSync(pidPath)) return;

      const pid = Number(readFileSync(pidPath, "utf8"));
      const isAlive = (): boolean => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      while (isAlive() && Date.now() < limit + 5_000) await delay(50);
      assert.equal(isAlive(), false, `the MCP server ${String(pid)} outlived the dispatch`);
    },
  );

  await parent.test(
    "AT8 — answering `retry` opens a new session, and the far side still received one delivery",
    async (t) => {
      const { createClaudeCodeDispatch } =
        await loadModule<typeof DispatchModule>(DISPATCH_MODULE);
      const place = scratch(t, "at8", "deliver-hangs-once");
      const job = await jobOn("delivery-t371-at8", 3717, [delivery()], true);

      const dispatch = dispatchWith(createClaudeCodeDispatch, place, linesWithCrossingNote(), {
        mcpCallTimeoutMs: DELIVERY_WINDOW_MS,
      });
      await dispatch(job.id);

      const asked = await api<{ input_requests: Question[] }>(
        baseUrl,
        "GET",
        `/v1/input-requests?job_id=${job.id}`,
        undefined,
        200,
        token,
      );
      assert.equal(asked.input_requests.length, 1, JSON.stringify(asked));
      await api(
        baseUrl,
        "PATCH",
        `/v1/input-requests/${asked.input_requests[0].id}/answer`,
        { answer: "retry", answered_by: ANSWERED_BY },
        200,
        token,
      );

      const retried = await dispatch(job.id);
      assert.equal(retried.blocked, false, JSON.stringify(retried));

      assert.equal(
        place.opened.length,
        2,
        "`retry` is the one answer that legitimately redispatches: the skill never " +
          "touched the external system, only this step did",
      );
      assert.equal(
        landed(place.logPath),
        1,
        "RF-35: however many attempts there were, the far side accepted exactly one",
      );

      const after = await api<Work>(baseUrl, "GET", `/v1/jobs/${job.id}`, undefined, 200, token);
      assert.equal(after.current_node_id, "conferir");
      assert.equal(after.blocked, false);
    },
  );
});
