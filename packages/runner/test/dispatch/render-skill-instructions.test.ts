/**
 * Acceptance tests for rendering a registered skill into a session (t161,
 * FR3–FR6).
 *
 * This is the half of the ticket that closes `skill-manifest.md`'s own "not
 * implemented yet: render `instructions` into a session". Three things have to be
 * true at once for it to be worth anything:
 *
 * - the text a session receives is the REGISTERED manifest's, plus the node's
 *   own contract — not a literal somebody typed into the dispatch;
 * - a pin that does not match refuses the dispatch BEFORE a session exists,
 *   which is the whole point of pinning by hash (D4);
 * - the permissions the session runs under are the ones the manifest declared,
 *   so `permissions` stops being a document nobody reads.
 *
 * The AT12–AT18 block at the bottom is t204, and it closes the other half of the
 * same sentence: `{{input.<path>}}` used to reach the model as literal text,
 * silently. Now it resolves against the node's input — or the render refuses,
 * before any session exists, which is the fail-closed rule the manifest format
 * decided long before there was an engine to obey it.
 *
 * English per D18 — the manifest's own KEYS too, since the 2026-08-15 amendment
 * (t178). The rendered CONTENT stays Portuguese, like every other prompt in this
 * package: it stands in for the manifest's free text, which is written in
 * Portuguese.
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import type * as ClientModule from '../../src/controller/control-plane-client.ts';
import type * as InputValuesModule from '../../src/dispatch/render-input-values.ts';
import type * as RenderModule from '../../src/dispatch/render-skill-instructions.ts';
import type * as ResolveModule from '../../src/dispatch/resolve-node.ts';
import { composeSingleArgument, type SessionSpec } from '../../src/engine/types.ts';

const PACKAGE_ROOT = path.resolve(import.meta.dirname, '..', '..');
const MODULE_PATH = 'src/dispatch/render-skill-instructions.ts';

let cache: typeof RenderModule | null = null;

async function loadModule(): Promise<typeof RenderModule> {
  assert.ok(
    existsSync(path.join(PACKAGE_ROOT, MODULE_PATH)),
    `artifact does not exist yet: packages/runner/${MODULE_PATH}`,
  );
  cache ??= (await import(
    new URL('../../src/dispatch/render-skill-instructions.ts', import.meta.url).href
  )) as typeof RenderModule;
  return cache;
}

async function loadClient(): Promise<typeof ClientModule> {
  return (await import(
    new URL('../../src/controller/control-plane-client.ts', import.meta.url).href
  )) as typeof ClientModule;
}

const SKILL_ID = 'check-crossing';
const SKILL_HASH = `sha256:${'a'.repeat(64)}`;

/** The manifest the registry gives back, in the recut this module reads. */
function registeredSkill(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: SKILL_ID,
    version: '1.0.0',
    hash: SKILL_HASH,
    role: 'gate',
    description: 'Checks the artifact of the previous step with its own evidence.',
    input: { type: 'object', required: ['nota'] },
    output: { type: 'object', required: ['outcome'] },
    preconditions: ['the previous step left the artifact in the session directory'],
    checks: [
      {
        id: 'check-with-evidence',
        type: 'agentic',
        description: 'An agentic gate checks with its own evidence.',
        instruction: 'Read the artifact and say whether it meets the request.',
        required_evidence: ['saida.md'],
      },
    ],
    permissions: {
      filesystem: { read: ['**'], write: [] },
      network: { allowed: true, domains: ['127.0.0.1'] },
    },
    instructions: '# Check one step\n\nJudge with your own evidence, never with the report of whoever produced it.',
    origin: { type: 'native' },
    registered_at: '2026-08-15T12:00:00.000Z',
    ...overrides,
  };
}

/** The node the dispatch resolved, with as many edges as the case needs. */
function resolvedNode(edges: ResolveModule.GraphEdge[], hash = SKILL_HASH): ResolveModule.ResolvedNode {
  return {
    versionId: 'sha256:cafe',
    node: {
      id: 'conferir',
      role: 'tester',
      node_type: 'gate',
      description: 'Checks the artifact and routes.',
      skill_ref: { id: SKILL_ID, version: '1.0.0', hash },
      contract: {
        input_schema: { type: 'object', required: ['nota'] },
        output_schema: {
          type: 'object',
          required: ['outcome'],
          properties: { outcome: { enum: ['aprovado', 'retrabalho'] } },
        },
        checks: [
          { type: 'deterministic', command: 'test -s saida.md', description: 'The artifact exists.' },
        ],
      },
    },
    edges,
  };
}

const SINGLE_EDGE: ResolveModule.GraphEdge[] = [
  { from: 'conferir', to: 'publicar', condition: 'sempre' },
];
const TWO_EDGES: ResolveModule.GraphEdge[] = [
  { from: 'conferir', to: 'publicar', condition: 'aprovado' },
  { from: 'conferir', to: 'implementar', condition: 'retrabalho' },
];

/** A reader that serves one skill, or refuses with the status it is given. */
async function makeReader(
  body: Record<string, unknown> | null,
): Promise<{ read: RenderModule.ReadSkill; routes: string[] }> {
  const { ControlPlaneClientError } = await loadClient();
  const routes: string[] = [];
  const read: RenderModule.ReadSkill = async (route) => {
    routes.push(route);
    if (body === null) {
      throw new ControlPlaneClientError(`GET ${route} answered 404`, 404, { error: 'skill_nao_encontrada' });
    }
    return body as unknown as RenderModule.RegisteredSkill;
  };
  return { read, routes };
}

test('AT6 — the rendered text carries the manifest, the node contract and the escalation protocol', async () => {
  const { renderSkillInstructions, ESCALATION_PROTOCOL } = await loadModule();
  const { read, routes } = await makeReader(registeredSkill());

  const rendered = await renderSkillInstructions(resolvedNode(SINGLE_EDGE), read, {});

  assert.ok(rendered !== null, 'a node with a registered, correctly pinned skill renders');
  // Keyed by the id AND the version the node pins, since t215: the registry
  // carries a lineage now, and asking by id alone would resolve "the latest".
  assert.deepEqual(routes, [`/v1/skills/${SKILL_ID}?version=1.0.0`], 'the pin names the version it asks for');

  const text = rendered.instructions;

  // 1. the escalation protocol, verbatim: a session that does not know how to
  // ask never asks, and this ticket is the first thing that dispatches sessions
  // WITHOUT the fixed literal that used to carry it.
  assert.ok(
    text.includes(ESCALATION_PROTOCOL),
    'the escalation protocol has to travel with every rendered instruction',
  );
  assert.ok(ESCALATION_PROTOCOL.includes('```input-request'), 'and it is the block, not a mention of it');

  // 2. the manifest itself.
  assert.ok(text.includes('Checks the artifact of the previous step with its own evidence.'));
  assert.ok(
    text.includes('Judge with your own evidence, never with the report of whoever produced it.'),
    'the skill instructions are rendered verbatim',
  );
  assert.ok(text.includes(SKILL_ID) && text.includes(SKILL_HASH), 'the session is told what it is pinned to');

  // 3. the node's OWN contract — which is where the routing vocabulary lives
  // (`docs/spec/graph.md`). Until t267 this comment went on to say the
  // manifest's `output` never reached the text, and that was the bug: the one
  // schema `PATCH /v1/sessions/:id/finish` really checks a report against is the
  // SKILL's, and it is rendered too now. See the t267 block at the bottom.
  assert.ok(text.includes('"aprovado"') && text.includes('"retrabalho"'));
  assert.ok(text.includes('test -s saida.md'), 'the node verifications are part of the contract');

  // 4. checks and permissions, for the session's own visibility.
  assert.ok(text.includes('check-with-evidence'));
  assert.ok(text.includes('required_evidence'));
  assert.ok(text.includes('"write"') && text.includes('"allowed"'));
});

test('AT7 — an unregistered skill refuses to render at all', async () => {
  const { renderSkillInstructions, SkillNotRegisteredError } = await loadModule();
  const { read } = await makeReader(null);

  await assert.rejects(
    async () => renderSkillInstructions(resolvedNode(SINGLE_EDGE), read, {}),
    (error: unknown) => {
      assert.ok(
        error instanceof SkillNotRegisteredError,
        `expected SkillNotRegisteredError, got: ${String(error)}`,
      );
      assert.equal(error.nodeId, 'conferir');
      assert.equal(error.skillId, SKILL_ID);
      assert.ok(error.message.includes('conferir'), error.message);
      assert.ok(error.message.includes(SKILL_ID), error.message);
      return true;
    },
  );
});

test('AT8 — a hash that does not match the registered one refuses to render', async () => {
  const { renderSkillInstructions, SkillPinMismatchError } = await loadModule();
  const { read } = await makeReader(registeredSkill());

  const declared = `sha256:${'b'.repeat(64)}`;

  await assert.rejects(
    async () => renderSkillInstructions(resolvedNode(SINGLE_EDGE, declared), read, {}),
    (error: unknown) => {
      assert.ok(
        error instanceof SkillPinMismatchError,
        `expected SkillPinMismatchError, got: ${String(error)}`,
      );
      assert.equal(error.nodeId, 'conferir');
      assert.equal(error.declared, declared);
      assert.equal(error.registered, SKILL_HASH);
      assert.match(error.message, new RegExp(declared));
      assert.match(error.message, new RegExp(SKILL_HASH));
      return true;
    },
  );
});

test('AT9 — the routing protocol is appended only when the node has more than one way out', async () => {
  const { renderSkillInstructions } = await loadModule();

  const single = await renderSkillInstructions(
    resolvedNode(SINGLE_EDGE),
    (await makeReader(registeredSkill())).read,
    {},
  );
  const none = await renderSkillInstructions(
    resolvedNode([]),
    (await makeReader(registeredSkill())).read,
    {},
  );
  const gate = await renderSkillInstructions(
    resolvedNode(TWO_EDGES),
    (await makeReader(registeredSkill())).read,
    {},
  );

  assert.ok(single !== null && none !== null && gate !== null);

  // The claim is about the ROUTING half, and it is the same claim it always
  // was: a node with one way out is deterministic, and asking it to choose
  // invents a decision it does not have. What changed in t259 is that every
  // node with an `output_schema` is now told to REPORT — the block is there for
  // all three, and only the gate is asked to name an edge inside it.
  assert.ok(
    !single.instructions.includes('more than one way out'),
    'a node with one way out is deterministic: asking it to choose invents a decision',
  );
  assert.ok(!none.instructions.includes('more than one way out'));

  assert.ok(gate.instructions.includes('```resultado'), 'a gate is told how to report its outcome');
  assert.ok(gate.instructions.includes('more than one way out'));
  // The exact `condition` labels of THIS node, so the session is choosing from
  // the real edges and not from a vocabulary somebody remembered.
  assert.ok(gate.instructions.includes('aprovado'));
  assert.ok(gate.instructions.includes('retrabalho'));
});

/* -- t259: every node is told how to report, not just the ones that route --- */

/** The same node, with whatever `contract` the case needs. */
function nodeWithContract(
  edges: ResolveModule.GraphEdge[],
  contract: Record<string, unknown>,
): ResolveModule.ResolvedNode {
  const base = resolvedNode(edges);
  return { ...base, node: { ...base.node, contract } };
}

/** Renders that node and gives back the text. */
async function renderContract(
  edges: ResolveModule.GraphEdge[],
  contract: Record<string, unknown>,
): Promise<string> {
  const { renderSkillInstructions } = await loadModule();
  const rendered = await renderSkillInstructions(
    nodeWithContract(edges, contract),
    (await makeReader(registeredSkill())).read,
    {},
  );
  assert.ok(rendered !== null, 'the node pins a registered skill, so it renders');
  return rendered.instructions;
}

/**
 * The other half of the routing protocol, and the half nothing carried (t259).
 *
 * `routingProtocol` only ever spoke to a node with two or more ways out, and it
 * only ever asked for a routing label. So a `work` node — every node of the
 * software bundle but one — was handed an `output_schema` in its prompt, told
 * it would be checked against it, and never told HOW to hand its result back.
 * There was no producer for `session.output` at all, which is what the next
 * node's `input` is projected from.
 */
test('t259 AT5 — a single-edge node with an output_schema is told to report it', async () => {
  const OUTPUT_SCHEMA = {
    type: 'object',
    required: ['branch'],
    properties: { branch: { type: 'string' } },
  };
  const text = await renderContract(SINGLE_EDGE, {
    input_schema: { type: 'object' },
    output_schema: OUTPUT_SCHEMA,
    checks: [],
  });

  assert.ok(
    text.includes('```resultado'),
    'a work node with a contract to fulfil has to be told how to hand its result back',
  );
  assert.ok(
    !text.includes('more than one way out'),
    'and it is never asked to choose an edge it does not have',
  );
});

test('t259 AT5 — a node with more than one way out gets ONE merged block', async () => {
  const text = await renderContract(TWO_EDGES, {
    input_schema: { type: 'object' },
    output_schema: {
      type: 'object',
      required: ['outcome'],
      properties: { outcome: { enum: ['pass', 'fail'] } },
    },
    checks: [],
  });

  assert.equal(
    text.split('```resultado').length - 1,
    1,
    'the routing label is a FIELD of the report, never a second block beside it',
  );
  assert.ok(text.includes('more than one way out'), 'the gate is still told it decides');
  assert.ok(text.includes('aprovado') && text.includes('retrabalho'), 'and with its real labels');
});

test('t259 AT5 — a node with no output_schema is told nothing about reporting', async () => {
  const empty = await renderContract(SINGLE_EDGE, {
    input_schema: { type: 'object' },
    output_schema: {},
    checks: [],
  });
  const absent = await renderContract(SINGLE_EDGE, { input_schema: { type: 'object' }, checks: [] });

  for (const text of [empty, absent]) {
    assert.ok(
      !text.includes('```resultado'),
      'there is nothing to conform to, so there is nothing to ask for',
    );
  }
});

test('AT10 — the manifest permissions become the session permissions', async () => {
  const { renderSkillInstructions } = await loadModule();

  const gate = await renderSkillInstructions(
    resolvedNode(TWO_EDGES),
    (await makeReader(registeredSkill())).read,
    {},
  );
  assert.ok(gate !== null);
  assert.deepEqual(gate.permissions, {
    filesystem: { write: [] },
    network: { allowed: true, domains: ['127.0.0.1'] },
  });

  // A closed network carries no domains: the manifest's own rule is that
  // `domains` is ignored when `allowed` is false, and carrying it here would
  // make the policy resolution refuse a session the manifest never restricted.
  const closed = await renderSkillInstructions(
    resolvedNode(SINGLE_EDGE),
    (
      await makeReader(
        registeredSkill({
          permissions: {
            filesystem: { read: ['**'], write: ['**'] },
            network: { allowed: false, domains: ['example.com'] },
          },
        }),
      )
    ).read,
    {},
  );
  assert.ok(closed !== null);
  assert.deepEqual(closed.permissions, {
    filesystem: { write: ['**'] },
    network: { allowed: false },
  });
});

/* -------------------------------------------------------------------------- */
/* t167 — the escalation paragraph is per node, not one paragraph for all      */
/* -------------------------------------------------------------------------- */

/** The same node as above, declaring a policy (or deliberately declaring none). */
function nodeWithPolicy(policy: string | undefined): ResolveModule.ResolvedNode {
  const resolved = resolvedNode(SINGLE_EDGE);
  if (policy !== undefined) {
    (resolved.node as unknown as Record<string, unknown>).escalation_policy = policy;
  }
  return resolved;
}

/** Renders one node against the standard manifest. */
async function renderPolicy(policy: string | undefined): Promise<string> {
  const { renderSkillInstructions } = await loadModule();
  const rendered = await renderSkillInstructions(
    nodeWithPolicy(policy),
    (await makeReader(registeredSkill())).read,
    {},
  );
  assert.ok(rendered !== null);
  return rendered.instructions;
}

test('t167, t2199 — a "never" node is told nobody will answer, and to end with its reason', async () => {
  const { NEVER_ESCALATION_PROTOCOL } = await loadModule();
  const text = await renderPolicy('never');

  assert.ok(
    text.endsWith(`\n\n---\n\n${NEVER_ESCALATION_PROTOCOL}`),
    'the rendered prompt ends with the paragraph (t261)',
  );
  assert.equal(
    NEVER_ESCALATION_PROTOCOL.split('```input-request').length - 1,
    1,
    'exactly one block is asked for',
  );
  assert.ok(NEVER_ESCALATION_PROTOCOL.includes('"question"'));
  for (const key of ['"context"', '"options"', '"recommendation"', '"default"']) {
    assert.ok(!NEVER_ESCALATION_PROTOCOL.includes(key), `${key} is not asked of this node`);
  }
  assert.ok(NEVER_ESCALATION_PROTOCOL.includes('INSTEAD of the result block'));
  assert.ok(!NEVER_ESCALATION_PROTOCOL.includes('in the node result'));
});

test('t2199 AT6 — a "never" gate is pointed at the input-request block, not at a failure report', async () => {
  const { renderSkillInstructions, NEVER_ESCALATION_PROTOCOL } = await loadModule();
  const resolved = resolvedNode(TWO_EDGES);
  (resolved.node as unknown as Record<string, unknown>).escalation_policy = 'never';
  const rendered = await renderSkillInstructions(
    resolved,
    (await makeReader(registeredSkill())).read,
    {},
  );
  assert.ok(rendered !== null);

  const routing = rendered.instructions.split(NEVER_ESCALATION_PROTOCOL)[0];
  assert.ok(routing.includes('`input-request` block'), 'the routing paragraph names the block');
  assert.ok(!routing.includes('```input-request'), 'and carries no fence of its own');
  assert.ok(!rendered.instructions.includes('report that as a failure of the'));
});

test('t167 — an "always" node keeps the block and is told to use it before closing', async () => {
  const { ESCALATION_PROTOCOL, ALWAYS_ESCALATION_PROTOCOL } = await loadModule();
  const text = await renderPolicy('always');

  assert.ok(
    text.includes(ESCALATION_PROTOCOL),
    'always still escalates through the same block: the addition is on top of it',
  );
  assert.ok(
    text.includes(ALWAYS_ESCALATION_PROTOCOL),
    'plus the sentence that makes it escalate even when it believes it knows',
  );
});

test('t167 — a node with no policy renders exactly what it rendered before', async () => {
  const { ESCALATION_PROTOCOL, ALWAYS_ESCALATION_PROTOCOL, NEVER_ESCALATION_PROTOCOL } =
    await loadModule();

  const absent = await renderPolicy(undefined);
  const declared = await renderPolicy('on_uncertainty');

  assert.equal(
    absent,
    declared,
    'declaring the default has to be indistinguishable from declaring nothing',
  );

  // The regression pin, in the layout t261 moved it to: the paragraph is the
  // LAST section of the text, separated by the same divider every other section
  // uses, and neither of the two other paragraphs appears anywhere in it. It
  // used to be the first thing in the text, and that is precisely what made
  // every claude-code session on this prompt come back refused.
  assert.ok(
    !absent.startsWith(ESCALATION_PROTOCOL),
    'the rendered text may not OPEN with the escalation paragraph (t261)',
  );
  assert.ok(
    absent.endsWith(`\n\n---\n\n${ESCALATION_PROTOCOL}`),
    'nothing may be inserted around the paragraph every session already had',
  );
  assert.ok(!absent.includes(ALWAYS_ESCALATION_PROTOCOL));
  assert.ok(!absent.includes(NEVER_ESCALATION_PROTOCOL));
});

/* -------------------------------------------------------------------------- */
/* t261 — the escalation paragraph renders LAST, and never opens the prompt    */
/*                                                                            */
/* Measured, not guessed (on-call session, 2026-08-17): `claude --print`        */
/* answers `stop_reason: "refusal"` with `stop_details.category:                */
/* "reasoning_extraction"` on the exact prompt this module rendered for the    */
/* node `triage`, 5/5. The bisection isolated it to POSITION: the same         */
/* paragraph moved to the end of the same prompt reaches `end_turn` 2/2, and a */
/* softer rewording left at the top still refuses. A fenced JSON template that */
/* OPENS a system prompt is what the safeguard classifier bites on.            */
/* -------------------------------------------------------------------------- */

test('t261 — the rendered instructions never open with the escalation block', async () => {
  const { ESCALATION_PROTOCOL, ALWAYS_ESCALATION_PROTOCOL, NEVER_ESCALATION_PROTOCOL } =
    await loadModule();

  for (const policy of [undefined, 'on_uncertainty', 'always', 'never']) {
    const text = await renderPolicy(policy);
    assert.ok(
      !text.trimStart().startsWith('```input-request'),
      `a "${String(policy)}" node's prompt may not open with the fence: it is refused before it runs`,
    );
    assert.ok(
      text.startsWith('# Node `conferir` — skill'),
      `a "${String(policy)}" node's prompt opens with the node header, and with nothing before it`,
    );
  }

  assert.ok(!(await renderPolicy(undefined)).startsWith(ESCALATION_PROTOCOL));
  assert.ok(!(await renderPolicy('on_uncertainty')).startsWith(ESCALATION_PROTOCOL));
  assert.ok(
    !(await renderPolicy('always')).startsWith(`${ESCALATION_PROTOCOL}\n\n${ALWAYS_ESCALATION_PROTOCOL}`),
    'the `always` variant is the same paragraph plus a sentence, and it moves with it',
  );
  assert.ok(!(await renderPolicy('never')).startsWith(NEVER_ESCALATION_PROTOCOL));
});

test('t261 — the escalation paragraph lands after the result-report block', async () => {
  const { ESCALATION_PROTOCOL, ALWAYS_ESCALATION_PROTOCOL, NEVER_ESCALATION_PROTOCOL } =
    await loadModule();

  // The standard node declares an `output_schema`, so `resultProtocol` renders
  // the report block — and the bisected position is AFTER it, not merely
  // "somewhere below the top". (The fence is spelled only inside string
  // literals here: a triple backtick in a comment desyncs the D18 sweep's
  // masking scanner.)
  const cases: ReadonlyArray<readonly [string | undefined, string]> = [
    [undefined, ESCALATION_PROTOCOL],
    ['always', ALWAYS_ESCALATION_PROTOCOL],
    ['never', NEVER_ESCALATION_PROTOCOL],
  ];

  for (const [policy, paragraph] of cases) {
    const text = await renderPolicy(policy);
    const report = text.indexOf('```resultado');
    assert.ok(report > 0, `the "${String(policy)}" case renders a report block, or it proves nothing`);
    assert.ok(
      text.indexOf(paragraph) > report,
      `a "${String(policy)}" node's escalation paragraph has to come after the report block`,
    );
  }
});

test('t261 — the codex composition still does not open with the fence', async () => {
  const { renderSkillInstructions, ESCALATION_PROTOCOL } = await loadModule();

  const rendered = await renderSkillInstructions(
    resolvedNode(SINGLE_EDGE),
    (await makeReader(registeredSkill())).read,
    {},
  );
  assert.ok(rendered !== null);

  // The other adapter reads the SAME string: claude-code hands it to
  // `--system-prompt`, codex concatenates it ahead of the prompt. Reordering
  // inside the renderer is what fixes both, and this is that claim run rather
  // than read.
  const spec: SessionSpec = {
    workingDir: '/tmp/t261',
    instructions: rendered.instructions,
    prompt: 'Do what the node asks for.',
    timeoutSeconds: 60,
  };
  const composed = composeSingleArgument(spec);

  assert.ok(!composed.trimStart().startsWith('```input-request'));
  assert.ok(!composed.startsWith(ESCALATION_PROTOCOL), 'and not with the paragraph that carries it');
  assert.ok(composed.includes(ESCALATION_PROTOCOL), 'the paragraph still travels — only its place moved');
});

test('AT11 — a node that declares no skill_ref renders nothing, instead of inventing one', async () => {
  const { renderSkillInstructions } = await loadModule();
  const { read, routes } = await makeReader(registeredSkill());

  const node = resolvedNode(SINGLE_EDGE);
  delete node.node.skill_ref;

  assert.equal(
    await renderSkillInstructions(node, read, {}),
    null,
    'nothing is pinned, so there is nothing to refuse and nothing to render',
  );
  assert.deepEqual(routes, [], 'and the registry was never asked');
});

/* -------------------------------------------------------------------------- */
/* t204 — the placeholders resolve, or no session opens at all                 */
/* -------------------------------------------------------------------------- */

/**
 * Renders the standard node against a manifest carrying `instructions`.
 *
 * The pin is untouched on purpose: what these cases are about is the body, and
 * the two refusals that come before it already have their own tests above.
 */
async function renderBody(
  instructions: string,
  input: Record<string, unknown>,
): Promise<string> {
  const { renderSkillInstructions } = await loadModule();
  const rendered = await renderSkillInstructions(
    resolvedNode(SINGLE_EDGE),
    (await makeReader(registeredSkill({ instructions }))).read,
    input,
  );
  assert.ok(rendered !== null);
  return rendered.instructions;
}

/** The one refusal this ticket adds, loaded and checked for existence first. */
async function loadUnresolvedError(): Promise<typeof RenderModule.UnresolvedPlaceholderError> {
  const module = await loadModule();
  assert.equal(
    typeof module.UnresolvedPlaceholderError,
    'function',
    'artifact does not exist yet: UnresolvedPlaceholderError',
  );
  return module.UnresolvedPlaceholderError;
}

/** Renders a body that cannot resolve, and hands back the refusal it produced. */
async function refusalOf(
  instructions: string,
  input: Record<string, unknown>,
): Promise<RenderModule.UnresolvedPlaceholderError> {
  const { renderSkillInstructions } = await loadModule();
  const UnresolvedPlaceholderError = await loadUnresolvedError();

  let refusal: RenderModule.UnresolvedPlaceholderError | null = null;
  await assert.rejects(
    async () =>
      renderSkillInstructions(
        resolvedNode(SINGLE_EDGE),
        (await makeReader(registeredSkill({ instructions }))).read,
        input,
      ),
    (error: unknown) => {
      assert.ok(
        error instanceof UnresolvedPlaceholderError,
        `expected UnresolvedPlaceholderError, got: ${String(error)}`,
      );
      refusal = error;
      return true;
    },
  );

  assert.ok(refusal !== null);
  return refusal;
}

test('AT12 — a path that resolves to a string substitutes the string verbatim', async () => {
  // The value carries `<`, `&` and quotes on purpose: FR3 decides there is no
  // escaping, because what is being injected is a manifest a human reviewed at
  // the import gate (D4). A renderer that escaped here would be silently
  // rewriting the reviewed text.
  const title = 'Navelar Logistics (NVLR3) — "repricing" & <sale of the road haulage arm>';
  const text = await renderBody(
    '**Thesis:** {{input.triaged_thesis.title}} ({{input.triaged_thesis.asset}})',
    { triaged_thesis: { title, asset: 'NVLR3' } },
  );

  assert.ok(
    text.includes(`**Thesis:** ${title} (NVLR3)`),
    'the string goes in exactly as it came, with no escaping and no quoting',
  );
  assert.ok(!text.includes('{{'), 'and nothing that looks like a placeholder survives');
});

test('AT13 — a path that resolves to any other JSON value substitutes its compact JSON', async () => {
  const scope = [
    'terms of the road haulage sale: price, form of payment and the liabilities that stay',
    'port contract: term, price-revision clause and customer concentration',
  ];

  const text = await renderBody(
    [
      'Fronts: {{input.triaged_thesis.research_scope}}',
      'Positions: {{input.portfolio.open_positions}}',
      'Discarded: {{input.triaged_thesis.discarded}}',
      'Note: {{input.triaged_thesis.note}}',
      'Portfolio: {{input.portfolio}}',
    ].join('\n'),
    {
      triaged_thesis: { research_scope: scope, discarded: false, note: null },
      portfolio: { open_positions: 7, current_exposure_pct: 62.5 },
    },
  );

  // `JSON.stringify` with no spacing argument IS the compact form, so comparing
  // against it is what proves no whitespace was added on the way in.
  assert.ok(text.includes(`Fronts: ${JSON.stringify(scope)}`), text);
  assert.ok(text.includes('Positions: 7'));
  assert.ok(text.includes('Discarded: false'));
  assert.ok(text.includes('Note: null'), 'null is a value that resolved, never a path that did not');
  assert.ok(text.includes('Portfolio: {"open_positions":7,"current_exposure_pct":62.5}'), text);
});

test('AT14 — a body with no `{{input.` token renders byte-for-byte what it always rendered', async () => {
  const literal = [
    '# Check one step',
    '',
    'Judge with your own evidence, never with the report of whoever produced it.',
    '',
    'A double-brace `{{other.format}}` is not a node input: it goes straight through.',
  ].join('\n');

  const empty = await renderBody(literal, {});
  const rich = await renderBody(literal, {
    triaged_thesis: { title: 'nothing this body quotes' },
    other: { format: 'nor this' },
  });

  assert.ok(empty.includes(literal), 'the manifest body travels into the session unchanged');
  assert.equal(
    empty,
    rich,
    'with nothing to interpolate, what the input carries cannot change a single byte',
  );
});

test('AT15 — a path absent from the input refuses the render instead of leaking the token', async () => {
  const refusal = await refusalOf('**Thesis:** {{input.triaged_thesis.title}}', { triaged_thesis: {} });

  assert.equal(refusal.nodeId, 'conferir');
  assert.equal(refusal.skillId, SKILL_ID);
  assert.deepEqual(refusal.paths, ['triaged_thesis.title']);
  assert.ok(refusal.message.includes('conferir'), refusal.message);
  assert.ok(refusal.message.includes(SKILL_ID), refusal.message);
  assert.ok(refusal.message.includes('triaged_thesis.title'), refusal.message);
});

test('AT16 — every unresolved path is listed on the one refusal, deduplicated and in order', async () => {
  const refusal = await refusalOf(
    [
      '**Thesis:** {{input.triaged_thesis.title}} ({{input.triaged_thesis.asset}})',
      '',
      'Fronts: {{input.scope}}',
      '',
      'Repeated on purpose: {{input.triaged_thesis.title}}',
    ].join('\n'),
    { triaged_thesis: { asset: 'NVLR3' } },
  );

  assert.deepEqual(
    refusal.paths,
    ['triaged_thesis.title', 'scope'],
    'first-occurrence order, one entry per path, and the resolvable one is not among them',
  );
});

test('AT17 — a path that walks through a value that is not an object is unresolved', async () => {
  const throughText = await refusalOf('**Thesis:** {{input.triaged_thesis.title}}', {
    triaged_thesis: 'the thesis as text, and not as an object',
  });
  assert.deepEqual(throughText.paths, ['triaged_thesis.title']);

  const throughList = await refusalOf('**First front:** {{input.scope.0}}', {
    scope: ['terms of the road haulage sale'],
  });
  assert.deepEqual(
    throughList.paths,
    ['scope.0'],
    'an array is not a plain object: indexing into one is not a path this format has',
  );
});

/* --- AT18: the real factory manifests, against the real crossing fixture --- */

const REPO_ROOT = path.resolve(PACKAGE_ROOT, '..', '..');
const BETS_SKILLS_DIR = path.join(REPO_ROOT, 'factory-graphs', 'asymmetric-bets', 'skills');
const BETS_FIXTURE = path.join(
  REPO_ROOT,
  'tests',
  'fixtures',
  'asymmetric-bets-crossing.fixture.json',
);

/**
 * One step of the crossing the t116 fixture hand-authored.
 *
 * The frame keys are `crossing`/`node`/`input` since t308, which rebuilt the
 * fixture in English and dropped the invented thesis it used to carry. What
 * this case reads out of it did not change: the hand-authored input of each
 * node, against the manifest that node's graph entry pins.
 */
interface CrossingStep {
  node: string;
  input: Record<string, unknown>;
}

/** The six nodes the fixture models, each with the skill its graph node pins. */
const BETS_NODES: ReadonlyArray<readonly [string, string]> = Object.freeze([
  ['triage', 'triage-thesis'],
  ['collect-fundamentals', 'collect-fundamentals'],
  ['analyze-asymmetry', 'analyze-asymmetry'],
  ['red-team', 'red-team-thesis'],
  ['size-risk', 'size-risk'],
  ['decide', 'escalate-decision'],
]);

/** A committed factory manifest, read from the bundle it ships in. */
function factoryManifest(skillId: string): Record<string, unknown> {
  const file = path.join(BETS_SKILLS_DIR, `${skillId}.json`);
  assert.ok(existsSync(file), `artifact does not exist: ${file}`);
  return JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
}

/** How many `{{input.` occurrences a manifest's body carries. */
function placeholderCount(manifest: Record<string, unknown>): number {
  return [...String(manifest.instructions).matchAll(/\{\{input\./g)].length;
}

/** A node pinning one factory manifest, with the manifest's own contract on it. */
function factoryNode(nodeId: string, manifest: Record<string, unknown>): ResolveModule.ResolvedNode {
  return {
    versionId: 'sha256:asymmetric-bets',
    node: {
      id: nodeId,
      role: 'investor',
      node_type: String(manifest.role) === 'gate' ? 'gate' : 'work',
      description: String(manifest.description),
      skill_ref: {
        id: String(manifest.id),
        version: String(manifest.version),
        hash: String(manifest.hash),
      },
      contract: {
        input_schema: manifest.input,
        output_schema: manifest.output,
        checks: [],
      },
    },
    edges: [],
  };
}

test('AT18 — the asymmetric-bets manifests resolve against the crossing fixture', async (parent) => {
  const { renderSkillInstructions } = await loadModule();
  const fixture = JSON.parse(readFileSync(BETS_FIXTURE, 'utf8')) as { crossing: CrossingStep[] };

  let covered = 0;

  for (const [nodeId, skillId] of BETS_NODES) {
    await parent.test(`${nodeId} → ${skillId}`, async () => {
      const step = fixture.crossing.find((entry) => entry.node === nodeId);
      assert.ok(step !== undefined, `the fixture has no step for the node "${nodeId}"`);

      const manifest = factoryManifest(skillId);
      const occurrences = placeholderCount(manifest);
      assert.ok(occurrences > 0, `"${skillId}" carries no placeholder: this case would prove nothing`);
      covered += occurrences;

      const rendered = await renderSkillInstructions(
        factoryNode(nodeId, manifest),
        (await makeReader(manifest)).read,
        step.input,
      );

      assert.ok(rendered !== null);
      assert.ok(
        !rendered.instructions.includes('{{input.'),
        `"${skillId}" reached the session with an unresolved placeholder`,
      );
    });
  }

  await parent.test('the six of them account for 26 of the bundle\'s 30 occurrences', () => {
    assert.equal(covered, 26);
    assert.equal(placeholderCount(factoryManifest('record-crossing')), 4);
  });

  // The seventh node is not in the fixture, and the reason is worth pinning:
  // two of its four placeholders are fields the CONTROL PLANE produces (which
  // nodes ran, and when the job arrived where it is standing — `input.traversal`
  // since t270), and the t116 fixture models the contract chaining between
  // nodes, not the projection around them.
  await parent.test('record-monitoring → record-crossing, against a literal input', async () => {
    const manifest = factoryManifest('record-crossing');
    const input: Record<string, unknown> = {
      triaged_thesis: {
        title: 'Navelar Logistics (NVLR3) — repricing after the sale of the road haulage arm',
        asset: 'NVLR3',
      },
      traversal: {
        nodes_visited: [
          'triage',
          'collect-fundamentals',
          'analyze-asymmetry',
          'red-team',
          'size-risk',
          'decide',
        ],
        entered_at: '2026-08-16T19:04:11.802Z',
      },
    };

    const rendered = await renderSkillInstructions(
      factoryNode('record-monitoring', manifest),
      (await makeReader(manifest)).read,
      input,
    );

    assert.ok(rendered !== null);
    assert.ok(!rendered.instructions.includes('{{input.'));
    const traversal = input.traversal as Record<string, unknown>;
    assert.ok(rendered.instructions.includes(JSON.stringify(traversal.nodes_visited)));
    assert.ok(
      rendered.instructions.includes('2026-08-16T19:04:11.802Z'),
      'the instant goes in whole; the manifest tells the session to slice the date off it',
    );

    // And the claim that made it a separate case: strip the two wiring fields
    // and it is exactly those two that no crossing fixture could have supplied.
    const UnresolvedPlaceholderError = await loadUnresolvedError();
    await assert.rejects(
      async () =>
        renderSkillInstructions(
          factoryNode('record-monitoring', manifest),
          (await makeReader(manifest)).read,
          { triaged_thesis: input.triaged_thesis },
        ),
      (error: unknown) => {
        assert.ok(error instanceof UnresolvedPlaceholderError, String(error));
        assert.deepEqual(error.paths, ['traversal.nodes_visited', 'traversal.entered_at']);
        return true;
      },
    );
  });
});

/* -------------------------------------------------------------------------- */
/* t215 — the pin resolves by (id, version), never by "the latest".            */
/*                                                                            */
/* The header of the module under test used to say the version needed no       */
/* separate check because "the registry is create-only, so an `id` only ever   */
/* carried the one `hash` it was registered with". D22 ended that: a lineage   */
/* has many versions, and asking `GET /v1/skills/:id` with no query resolves   */
/* the LATEST one — so a node pinned to 1.0.0 would start refusing its own     */
/* dispatch the instant somebody registered 1.1.0. The route has to name the   */
/* version, and the hash check stays exactly what it was: tamper detection.    */
/* -------------------------------------------------------------------------- */

test('t215 AT — skillRoute names the pinned version, not just the id', async () => {
  const { skillRoute } = await loadModule();

  assert.equal(skillRoute('do-crossing', '1.2.3'), '/v1/skills/do-crossing?version=1.2.3');
  assert.equal(
    skillRoute('a/b', '1.0.0'),
    '/v1/skills/a%2Fb?version=1.0.0',
    'the id is still encoded: it is graph data, never a path fragment to trust',
  );
});

test('t215 AT — the request renderSkillInstructions makes carries the version the node pins', async () => {
  const { renderSkillInstructions } = await loadModule();

  // A registry answering with 2.0.0's content while the node pins 1.0.0 is what
  // "resolve the latest" would look like from here. The route the reader
  // RECORDS is the assertion: it has to have asked for 1.0.0 in the first place.
  const { read, routes } = await makeReader(registeredSkill());
  const rendered = await renderSkillInstructions(resolvedNode(SINGLE_EDGE), read, {});

  assert.ok(rendered !== null);
  assert.deepEqual(routes, [`/v1/skills/${SKILL_ID}?version=1.0.0`]);
  assert.ok(
    routes.every((route) => route.includes('version=1.0.0')),
    `the dispatch asked the registry for something other than the pinned version: ${routes.join(', ')}`,
  );
});

/* -------------------------------------------------------------------------- */
/* t267 — the session sees the VALUES it has, and the schema it is judged by   */
/*                                                                            */
/* Both halves of the same defect: a session was told what it would be checked */
/* against, and it was the wrong thing. The node's `contract.output_schema`    */
/* was rendered under "it is against it that your output is checked", while    */
/* `/finish` validates against the SKILL's `output`                            */
/* (`packages/core/src/repositories/session.ts:resolveOutputSchema`) — two     */
/* different schemas by design (`docs/spec/graph.md`). And the input reached   */
/* the model only through the placeholders a manifest author remembered to     */
/* write, which is how `analyze-asymmetry` escalated on the second real bets   */
/* crossing over fields the projection was in fact carrying.                   */
/* -------------------------------------------------------------------------- */

/** The sibling module, loaded the same way, so a missing artifact reds for the right reason. */
async function loadInputValues(): Promise<typeof InputValuesModule> {
  assert.ok(
    existsSync(path.join(PACKAGE_ROOT, 'src/dispatch/render-input-values.ts')),
    'artifact does not exist yet: packages/runner/src/dispatch/render-input-values.ts',
  );
  return (await import(
    new URL('../../src/dispatch/render-input-values.ts', import.meta.url).href
  )) as typeof InputValuesModule;
}

/** Renders the standard node against a manifest declaring `input`, with real values. */
async function renderValues(
  declared: Record<string, unknown>,
  input: Record<string, unknown>,
): Promise<string> {
  const { renderSkillInstructions } = await loadModule();
  const rendered = await renderSkillInstructions(
    resolvedNode(SINGLE_EDGE),
    (await makeReader(registeredSkill({ input: declared }))).read,
    input,
  );
  assert.ok(rendered !== null);
  return rendered.instructions;
}

/**
 * The input-values block alone, from its heading to the node contract.
 *
 * The right-hand bound is FR4's placement claim run rather than read: the block
 * goes right after the manifest body and before `## The contract of node`.
 */
function inputValuesBlock(text: string): string {
  const start = text.indexOf('### Input values');
  assert.ok(start >= 0, 'the rendered text carries no "### Input values" heading');
  const rest = text.slice(start);
  const end = rest.indexOf('\n## The contract of node');
  assert.ok(end > 0, 'the input-values block has to sit before the node contract, and does not');
  return rest.slice(0, end);
}

/** One `##` section of the text, up to the next one. */
function section(text: string, heading: string): string {
  const start = text.indexOf(heading);
  assert.ok(start >= 0, `the rendered text carries no "${heading}" heading`);
  const rest = text.slice(start + heading.length);
  const end = rest.indexOf('\n## ');
  return end === -1 ? rest : rest.slice(0, end);
}

test('AT19 — the values the skill declares reach the session, not only the schema', async () => {
  const text = await renderValues(
    { type: 'object', required: ['x'], properties: { x: { type: 'string' } } },
    { x: 'value-from-the-previous-node' },
  );

  assert.ok(
    inputValuesBlock(text).includes('value-from-the-previous-node'),
    'the value itself has to be in the block, not merely the shape it satisfies',
  );
});

test('AT20 — only the keys the skill declares are shown', async () => {
  const block = inputValuesBlock(
    await renderValues(
      { type: 'object', required: ['x'], properties: { x: { type: 'string' } } },
      { x: 'v', y: 'not-declared' },
    ),
  );

  assert.ok(block.includes('"x"') && block.includes('"v"'));
  assert.ok(
    !block.includes('not-declared'),
    'a key the manifest never declared is not this session\'s input: showing it invents a contract',
  );
});

test('AT21 — a skill declaring no shape at all gets the whole resolved input', async () => {
  const block = inputValuesBlock(
    await renderValues({}, { triaged_thesis: { asset: 'NVLR3' }, note: 'no schema at all' }),
  );

  assert.ok(block.includes('NVLR3'));
  assert.ok(
    block.includes('no schema at all'),
    'with nothing declared there is no key set to restrict to, so everything is shown',
  );
});

/**
 * Rewritten by t1905. Its over-cap half used to pin the cut-and-mark block; an
 * agent session over the cap is now refused before any text is composed (that
 * half is t1905 AT5, below). The under-cap half is unchanged.
 */
test('AT22 — an input under the cap renders with no marker line', async () => {
  const declared = { type: 'object', properties: { x: { type: 'string' } } };
  const small = inputValuesBlock(await renderValues(declared, { x: 'fits with room to spare' }));
  assert.ok(
    !small.includes('bytes'),
    `a value under the cap carries no marker line at all: ${small}`,
  );
});

test('AT23 — the skill\'s own `output` is rendered, as the thing /finish checks', async () => {
  const { renderSkillInstructions } = await loadModule();

  const output = {
    type: 'object',
    required: ['outcome', 'reason'],
    properties: { outcome: { enum: ['aprovado', 'retrabalho'] }, reason: { type: 'string' } },
    additionalProperties: false,
  };

  const rendered = await renderSkillInstructions(
    resolvedNode(SINGLE_EDGE),
    (await makeReader(registeredSkill({ output }))).read,
    {},
  );
  assert.ok(rendered !== null);
  const text = rendered.instructions;

  assert.ok(
    text.includes(JSON.stringify(output, null, 2)),
    'the manifest\'s own schema, key order untouched, is what the session has to satisfy',
  );

  assert.ok(text.includes('### What you have to produce'), 'under the heading that names it');

  // FR6: after the permissions block, and before the report protocol that
  // closes the text for a node with a shape to fill. And the prose has to say
  // WHAT checks it, or the schema is one more document in a prompt full of them.
  // Anchored on the newline, and that is not decoration: the contract section
  // above forward-references this heading in its prose, and in English the
  // whole reference fits on one rendered line — in Portuguese the same sentence
  // wrapped mid-heading, so a bare `indexOf` used to find the heading itself.
  const permissions = text.indexOf('## The permissions of this session');
  const heading = text.indexOf('\n### What you have to produce');
  assert.ok(heading > permissions, 'the validator section comes after the permissions block');
  assert.ok(heading < text.indexOf('```resultado'), 'and before the block it describes how to fill');

  const validator = text.slice(permissions);
  assert.ok(validator.includes('finish'), `the section names the route that checks it: ${validator}`);
  assert.ok(validator.includes('`resultado`'), 'and the block it checks');
  assert.ok(validator.includes(SKILL_ID), 'and the skill it came from');
});

test('AT24 — the node contract still renders, and no longer claims to be the validator', async () => {
  const text = await renderValues({ required: ['nota'] }, { nota: 'a note' });

  // Still there: it is the schema the routing vocabulary is keyed against, and
  // dropping it would cost the session the reason its edges are labelled the way
  // they are.
  assert.ok(
    text.includes(JSON.stringify(resolvedNode([]).node.contract?.output_schema, null, 2)),
    'the node\'s own output_schema is documentation worth showing, and it stays shown',
  );

  const contract = section(text, '## The contract of node');
  assert.ok(
    !contract.includes('it is against it'),
    `the node contract section may not claim to be what the report is checked against: ${contract}`,
  );
  assert.ok(
    !/checked against/i.test(contract),
    `nothing in the node contract section may claim it verifies the report: ${contract}`,
  );
  assert.ok(
    /document/.test(contract),
    'and it says what it IS instead, so the session knows why it is being shown',
  );
});

/* -------------------------------------------------------------------------- */
/* t332 — the command of a shell skill renders like its instructions           */
/* -------------------------------------------------------------------------- */

/**
 * Renders the standard node against a manifest carrying a `command` block.
 *
 * The whole point of these cases is that `command.argv` goes through the SAME
 * interpolation `instructions` goes through — same grammar, same substitution rules,
 * same fail-closed refusal — so the fixtures below deliberately reuse the
 * placeholder shapes AT12–AT17 already pinned for the body.
 */
async function renderCommandOf(
  command: Record<string, unknown>,
  input: Record<string, unknown>,
): Promise<RenderModule.RenderedSkill> {
  const { renderSkillInstructions } = await loadModule();
  const rendered = await renderSkillInstructions(
    resolvedNode(SINGLE_EDGE),
    (await makeReader(registeredSkill({ command }))).read,
    input,
  );
  assert.ok(rendered !== null);
  return rendered;
}

test('AT25 — a placeholder inside an argv element resolves exactly as it does in the body', async () => {
  const rendered = await renderCommandOf(
    { argv: ['node', 'script.mjs', '{{input.date}}'] },
    { date: '2026-08-31' },
  );

  assert.deepEqual(
    rendered.command?.argv,
    ['node', 'script.mjs', '2026-08-31'],
    'the token is replaced INSIDE the element, and the element stays one element',
  );
});

test('AT25 — every element is scanned, and a non-string value goes in as compact JSON', async () => {
  const rendered = await renderCommandOf(
    { argv: ['{{input.binary}}', '--window', '{{input.window}}', '--assets', '{{input.assets}}'] },
    { binary: '/usr/local/bin/radar', window: 30, assets: ['NVLR3', 'PETR4'] },
  );

  assert.deepEqual(rendered.command?.argv, [
    '/usr/local/bin/radar',
    '--window',
    '30',
    '--assets',
    '["NVLR3","PETR4"]',
  ]);
});

test('AT25 — env_allowlist crosses the boundary into the interface\'s own spelling', async () => {
  // The manifest is a product format and spells its keys `snake_case`; the
  // `EngineAdapter` interface is the adapter's vocabulary and spells them
  // `camelCase`. This is the one place the two meet, exactly as
  // `resolveSkillPermissions` is for `permissions`.
  const rendered = await renderCommandOf(
    { argv: ['/bin/true'], env_allowlist: ['PATH', 'HOME'] },
    {},
  );

  assert.deepEqual(rendered.command?.envAllowlist, ['PATH', 'HOME']);
});

test('AT25 — the allowlist is data, never interpolated as a placeholder carrier', async () => {
  // A name is an environment variable's name: it is not a template, and a
  // manifest that writes one is naming a variable that does not exist. Leaving
  // it alone is what keeps the refusal below about the argv, which is the half
  // that executes.
  const rendered = await renderCommandOf(
    { argv: ['/bin/true'], env_allowlist: ['PATH'] },
    { PATH: '/nope' },
  );

  assert.deepEqual(rendered.command?.envAllowlist, ['PATH']);
});

/** Renders a manifest that cannot resolve, and hands back the refusal. */
async function refusalOfManifest(
  overrides: Record<string, unknown>,
): Promise<RenderModule.UnresolvedPlaceholderError> {
  const { renderSkillInstructions } = await loadModule();
  const UnresolvedPlaceholderError = await loadUnresolvedError();

  let refusal: RenderModule.UnresolvedPlaceholderError | null = null;
  await assert.rejects(
    async () =>
      renderSkillInstructions(
        resolvedNode(SINGLE_EDGE),
        (await makeReader(registeredSkill(overrides))).read,
        {},
      ),
    (error: unknown) => {
      assert.ok(
        error instanceof UnresolvedPlaceholderError,
        `expected UnresolvedPlaceholderError, got: ${String(error)}`,
      );
      refusal = error;
      return true;
    },
  );

  assert.ok(refusal !== null);
  return refusal;
}

test('AT26 — an unresolved placeholder in the argv refuses before any session opens', async () => {
  const refusal = await refusalOfManifest({ command: { argv: ['node', '{{input.date}}'] } });

  assert.deepEqual(refusal.paths, ['date']);
  assert.equal(refusal.nodeId, 'conferir');
  assert.equal(refusal.skillId, SKILL_ID);
});

test('AT26 — the body and the argv report their gaps on ONE refusal, in order', async () => {
  // The body is read first and the argv second, and both are read completely
  // before anything is thrown: whoever is assembling this input fixes both gaps
  // in one round trip, which is the reason AT16 exists for the body alone.
  const refusal = await refusalOfManifest({
    instructions: 'Run it for {{input.window}}.',
    command: { argv: ['node', '{{input.date}}', '{{input.window}}'] },
  });

  assert.deepEqual(refusal.paths, ['window', 'date']);
});

test('AT27 — a manifest with no command block renders exactly what it always rendered', async () => {
  const { renderSkillInstructions } = await loadModule();
  const rendered = await renderSkillInstructions(
    resolvedNode(SINGLE_EDGE),
    (await makeReader(registeredSkill())).read,
    {},
  );

  assert.ok(rendered !== null);
  assert.equal(
    rendered.command,
    undefined,
    'absent means absent: every agent node in every registered graph produces a spec with no command',
  );
  assert.ok(rendered.instructions.length > 0, 'and the rest of the rendering is untouched');
});

/* -------------------------------------------------------------------------- */
/* t1905 — an agent node over the input cap is refused before composing        */
/* -------------------------------------------------------------------------- */

const OVER_CAP_DECLARED = { type: 'object', properties: { x: { type: 'string' } } };
const OVER_CAP_INPUT = { x: 'a'.repeat(80_000) };

test('t1905 AT5 — an agent node over the cap is refused before anything is composed', async () => {
  const { renderSkillInstructions } = await loadModule();
  const { InputValuesTooLargeError } = await loadInputValues();

  await assert.rejects(
    async () =>
      renderSkillInstructions(
        resolvedNode(SINGLE_EDGE),
        (await makeReader(registeredSkill({ input: OVER_CAP_DECLARED }))).read,
        OVER_CAP_INPUT,
      ),
    (error: unknown) => {
      assert.ok(
        error instanceof InputValuesTooLargeError,
        `expected InputValuesTooLargeError, got: ${String(error)}`,
      );
      assert.equal(error.nodeId, 'conferir');
      assert.equal(error.skillId, SKILL_ID);
      assert.equal(error.measuredBytes, 80_013);
      return true;
    },
  );
});

test('t1905 AT6 — a shell node is exempt, and keeps today\'s cut-and-mark block', async () => {
  const { renderSkillInstructions } = await loadModule();

  const shell = resolvedNode(SINGLE_EDGE);
  const node = { ...shell.node, engine: 'shell' } as ResolveModule.ResolvedNode['node'];
  const rendered = await renderSkillInstructions(
    { ...shell, node },
    (await makeReader(registeredSkill({ input: OVER_CAP_DECLARED, command: { argv: ['/bin/true'] } }))).read,
    OVER_CAP_INPUT,
  );

  assert.ok(rendered !== null);
  assert.ok(
    rendered.instructions.includes('Cut at the prompt limit'),
    'no process reads a shell node\'s instructions, so the block renders as it always did',
  );
});

test('t1905 AT7 — an unresolved placeholder still reports before the input size', async () => {
  const { renderSkillInstructions } = await loadModule();
  const UnresolvedPlaceholderError = await loadUnresolvedError();

  await assert.rejects(
    async () =>
      renderSkillInstructions(
        resolvedNode(SINGLE_EDGE),
        (
          await makeReader(
            registeredSkill({ input: OVER_CAP_DECLARED, instructions: 'Read {{input.missing}}.' }),
          )
        ).read,
        OVER_CAP_INPUT,
      ),
    (error: unknown) => {
      assert.ok(
        error instanceof UnresolvedPlaceholderError,
        `expected UnresolvedPlaceholderError, got: ${String(error)}`,
      );
      return true;
    },
  );
});
