/**
 * `contract.replaces_earlier_report` in the document's validators (t2827).
 *
 * Three judges have to agree on the shape — the schema, `validateStructure` and
 * the reference script — and `validateContracts` has to stop promising a key
 * that an opted-in node may take away.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { Ajv2020 } from 'ajv/dist/2020.js';

import {
  classifyContracts,
  validateContracts,
  validateStructure,
  type ContractReport,
  type SkillContractShape,
  type StructureReport,
} from '../src/domain/graph.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..', '..');
const RESERVED = ['job', 'project', 'perguntas_respondidas', 'traversal'];

type Doc = Record<string, unknown>;

const { validarEstrutura } = (await import(
  pathToFileURL(path.join(REPO_ROOT, 'scripts', 'validate-graph.mjs')).href
)) as { validarEstrutura: (doc: unknown) => StructureReport };

const schemaAccepts = new Ajv2020({
  strict: false,
  allErrors: true,
  validateFormats: false,
}).compile(
  JSON.parse(readFileSync(path.join(REPO_ROOT, 'schema', 'graph.schema.json'), 'utf8')) as Doc,
);

/** A document of one work node whose contract carries `extra`. */
function oneNode(extra: Doc, node: Doc = {}): Doc {
  return {
    problem_class: 'replaces-fixture',
    lineage: { type: 'base' },
    metadata: { name: 'Replaces fixture', schema_version: '1.0.0' },
    nodes: [
      {
        id: 'repair',
        role: 'worker',
        node_type: 'work',
        skill_ref: { id: 'repair', version: '1.0.0', hash: `sha256:${'a'.repeat(64)}` },
        contract: {
          input_schema: {},
          output_schema: {},
          checks: [{ type: 'deterministic', command: 'true' }],
          ...extra,
        },
        ...node,
      },
    ],
    edges: [],
    initial_node: 'repair',
    final_nodes: ['repair'],
    custom_fields: [],
  };
}

/** What turns the node of {@link oneNode} into a subgraph node. */
const SUBGRAPH: Doc = {
  node_type: 'subgraph',
  skill_ref: undefined,
  subgraph: { class: 'another-class', input_map: { title: 'a title' }, output_map: {} },
};

/** The same document with the `undefined` keys really gone, as JSON carries it. */
const asJson = (doc: Doc): Doc => JSON.parse(JSON.stringify(doc)) as Doc;

/** The errors of a document, after both validators answered the same. */
function errorsOf(doc: Doc): StructureReport['errors'] {
  const report = validateStructure(doc);
  assert.deepEqual(report, validarEstrutura(doc), 'the two validators agree');
  return report.errors;
}

const NOT_A_BOOLEAN = {
  code: 'invalid_field',
  message: '"contract.replaces_earlier_report" of node "repair" has to be a boolean',
  target: 'repair',
};
const WITHOUT_BUCKET = {
  code: 'replaces_without_bucket',
  message:
    'node "repair" declares "contract.replaces_earlier_report" and no "contract.produces": the top level of "input" holds other nodes\' data and the control plane\'s own keys, so it cannot be replaced',
  target: 'repair',
};
const ON_SUBGRAPH = {
  code: 'replaces_on_subgraph_node',
  message:
    'subgraph node "repair" may not declare "contract.replaces_earlier_report": its report is assembled from "output_map", with the same keys on every run',
  target: 'repair',
};

test('t2827 AT13 — the four structural refusals, the same in both validators', () => {
  for (const value of ['yes', 1, null, {}]) {
    assert.deepEqual(
      errorsOf(oneNode({ produces: 'draft', replaces_earlier_report: value })),
      [NOT_A_BOOLEAN],
      JSON.stringify(value),
    );
  }

  assert.deepEqual(errorsOf(oneNode({ replaces_earlier_report: true })), [WITHOUT_BUCKET]);
  assert.deepEqual(
    errorsOf(oneNode({ produces: '  ', replaces_earlier_report: true })),
    [WITHOUT_BUCKET],
    'a blank name is no bucket',
  );

  for (const name of RESERVED) {
    assert.deepEqual(errorsOf(oneNode({ produces: name, replaces_earlier_report: true })), [
      {
        code: 'replaces_reserved_bucket',
        message: `node "repair" declares "contract.replaces_earlier_report" on the bucket "${name}", which the control plane itself publishes`,
        target: 'repair',
      },
    ]);
  }

  const subgraph = asJson(oneNode({ produces: 'draft', replaces_earlier_report: true }, SUBGRAPH));
  assert.deepEqual(errorsOf(subgraph), [ON_SUBGRAPH]);
  assert.deepEqual(
    errorsOf(asJson(oneNode({ replaces_earlier_report: true }, SUBGRAPH))),
    [WITHOUT_BUCKET, ON_SUBGRAPH],
    'every rule that applies is reported',
  );

  const nameless = asJson(oneNode({ replaces_earlier_report: true }, { id: undefined }));
  const refusal = errorsOf(nameless).find((error) => error.code === 'replaces_without_bucket');
  assert.equal(refusal?.target, 0, 'a node with no id is targeted by its position');

  for (const doc of [
    oneNode({ produces: 'draft', replaces_earlier_report: true }),
    oneNode({ replaces_earlier_report: false }),
    oneNode({ produces: 'job', replaces_earlier_report: false }),
    asJson(oneNode({ replaces_earlier_report: false }, SUBGRAPH)),
  ]) {
    assert.deepEqual(errorsOf(doc), []);
  }
});

test('t2827 AT14 — the schema accepts the opt-in and expresses the same four refusals', () => {
  const accepts = (doc: Doc): boolean => schemaAccepts(asJson(doc)) === true;

  assert.equal(
    accepts(oneNode({ produces: 'draft', replaces_earlier_report: true })),
    true,
    JSON.stringify(schemaAccepts.errors),
  );
  assert.equal(accepts(oneNode({ replaces_earlier_report: false })), true);
  assert.equal(accepts(oneNode({ produces: 'job', replaces_earlier_report: false })), true);
  assert.equal(accepts(oneNode({ replaces_earlier_report: false }, SUBGRAPH)), true);

  for (const value of ['yes', null]) {
    assert.equal(accepts(oneNode({ produces: 'draft', replaces_earlier_report: value })), false);
  }
  assert.equal(accepts(oneNode({ replaces_earlier_report: true })), false);
  assert.equal(accepts(oneNode({ produces: '  ', replaces_earlier_report: true })), false);
  for (const name of RESERVED) {
    assert.equal(accepts(oneNode({ produces: name, replaces_earlier_report: true })), false, name);
  }
  assert.equal(
    accepts(oneNode({ produces: 'draft', replaces_earlier_report: true }, SUBGRAPH)),
    false,
  );
});

/** One node of a contract fixture; every node writes the bucket `draft`. */
interface Step {
  id: string;
  replaces?: boolean;
  input?: Doc;
  /** `null` leaves the pin unresolved. */
  output?: Doc | null;
}

/** Checks the contracts of a graph; a straight chain unless `edges` says otherwise. */
function contractsOf(steps: Step[], edges?: Array<[string, string]>): ContractReport {
  const walk =
    edges ?? steps.slice(1).map((step, index): [string, string] => [steps[index].id, step.id]);
  const skills = new Map<string, SkillContractShape>();
  for (const step of steps) {
    if (step.output === null) continue;
    skills.set(step.id, { input: step.input ?? {}, output: step.output ?? { type: 'object' } });
  }
  const doc = {
    nodes: steps.map((step) => ({
      id: step.id,
      node_type: 'work',
      skill_ref: { id: step.id, version: '1.0.0', hash: `sha256:${step.id}` },
      contract: {
        produces: 'draft',
        ...(step.replaces === undefined ? {} : { replaces_earlier_report: step.replaces }),
      },
    })),
    edges: walk.map(([from, to]) => ({ from, to, condition: 'always' })),
    initial_node: steps[0].id,
    final_nodes: [steps[steps.length - 1].id],
    custom_fields: [],
  };
  return validateContracts(doc, (ref) => skills.get(ref.id));
}

const text = { type: 'string' };

test('t2827 AT15 — an output that declares nothing to replace, or hides a key, fails the contracts', () => {
  for (const output of [{ type: 'object' }, { type: 'object', properties: {} }]) {
    const report = contractsOf([{ id: 'repair', replaces: true, output }]);
    assert.deepEqual(report.problems, [
      {
        code: 'replaces_without_declared_output',
        node_id: 'repair',
        message:
          'node "repair" declares "contract.replaces_earlier_report", and its pinned skill\'s "output" declares no property: there is nothing it could replace',
      },
    ]);
    assert.equal(classifyContracts(report), 'failed');
  }

  const properties = { decision: text };
  const branch = { properties: { decision: text, files: { type: 'array' } } };
  const hidden: Array<[string, Doc, string]> = [
    ['oneOf', { properties, oneOf: [branch] }, 'files'],
    ['anyOf', { properties, anyOf: [branch] }, 'files'],
    ['allOf', { properties, allOf: [branch] }, 'files'],
    ['then', { properties, if: {}, then: branch }, 'files'],
    ['else', { properties, if: {}, else: branch }, 'files'],
    ['dependentSchemas', { properties, dependentSchemas: { decision: branch } }, 'files'],
    ['nested', { properties, allOf: [{ if: {}, then: { oneOf: [branch] } }] }, 'files'],
    ['top $ref', { properties, $ref: '#/$defs/rest' }, '#/$defs/rest'],
    ['branch $ref', { properties, oneOf: [{ $ref: '#/$defs/rest' }] }, '#/$defs/rest'],
  ];
  for (const [label, output, named] of hidden) {
    const report = contractsOf([{ id: 'repair', replaces: true, output }]);
    assert.deepEqual(
      report.problems.map((problem) => [problem.code, problem.node_id]),
      [['replaces_output_not_flat', 'repair']],
      label,
    );
    for (const quoted of ['"repair"', `"${named}"`, 'top-level "properties"']) {
      assert.ok(report.problems[0].message.includes(quoted), `${label}: ${report.problems[0].message}`);
    }
    assert.equal(classifyContracts(report), 'failed', label);

    assert.deepEqual(
      contractsOf([{ id: 'repair', output }]).problems,
      [],
      `${label}: only an opted-in node is held to it`,
    );
  }

  assert.deepEqual(
    contractsOf([
      {
        id: 'repair',
        replaces: true,
        output: {
          properties: { decision: text, files: { $ref: '#/$defs/files' } },
          oneOf: [{ properties: { files: { type: 'array' } }, required: ['files'] }, {}],
        },
      },
    ]).problems,
    [],
    'a branch over declared keys, and a $ref inside one property, hide nothing',
  );

  const unresolved = contractsOf([{ id: 'repair', replaces: true, output: null }]);
  assert.deepEqual(
    unresolved.problems.map((problem) => problem.code),
    ['skill_ref_unresolved'],
  );
});

test('t2827 AT16 — a key an opted-in node may leave out is not promised after it', () => {
  const files = { files: { type: 'array' } };
  const writer: Step = { id: 'A', output: { properties: files, required: ['files'] } };
  const optional = { properties: { ...files, decision: text }, required: ['decision'] };
  const reader: Step = {
    id: 'C',
    input: {
      required: ['draft'],
      properties: { draft: { type: 'object', required: ['files'], properties: files } },
    },
  };
  const loop: Array<[string, string]> = [
    ['A', 'gate'],
    ['gate', 'C'],
    ['gate', 'B'],
    ['B', 'gate'],
  ];

  for (const [label, steps, edges] of [
    ['chain', [writer, { id: 'B', replaces: true, output: optional }, reader], undefined],
    ['loop', [writer, { id: 'gate' }, { id: 'B', replaces: true, output: optional }, reader], loop],
  ] as Array<[string, Step[], Array<[string, string]> | undefined]>) {
    const { problems } = contractsOf(steps, edges);
    assert.equal(problems.length, 1, `${label}: ${JSON.stringify(problems)}`);
    const [problem] = problems;
    assert.equal(problem.code, 'unproduced_input', label);
    assert.equal(problem.node_id, 'C', label);
    assert.equal('key' in problem ? problem.key : null, 'draft.files', 'the bucket itself stays');
    assert.ok(
      problem.message.includes('"B" replaces its earlier report and may leave it out'),
      `${label}: ${problem.message}`,
    );

    const swap = (step: Step): Step[] => steps.map((each) => (each.id === 'B' ? step : each));
    assert.deepEqual(
      contractsOf(swap({ id: 'B', output: optional }), edges).problems,
      [],
      `${label}: without the opt-in (guard)`,
    );
    assert.deepEqual(
      contractsOf(
        swap({ id: 'B', replaces: true, output: { ...optional, required: ['files'] } }),
        edges,
      ).problems,
      [],
      `${label}: with the key required of B (guard)`,
    );
  }
});

test('t2827 AT16 — the message names only an opted-in node whose removal reaches the reader', () => {
  const files = { files: { type: 'array' } };
  const optional = { properties: files };
  const input = {
    required: ['draft'],
    properties: { draft: { type: 'object', required: ['files'], properties: files } },
  };
  const { problems } = contractsOf([
    { id: 'first', output: { properties: { decision: text }, required: ['decision'] } },
    { id: 'C', input },
    { id: 'after', replaces: true, output: optional },
  ]);

  assert.equal(problems.length, 1, JSON.stringify(problems));
  assert.equal(problems[0].message.includes('replaces its earlier report'), false);
});
