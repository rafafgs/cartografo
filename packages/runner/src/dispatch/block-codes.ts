/**
 * The block codes the runner raises (t1716).
 *
 * A copy, on purpose: the control plane owns the whole closed list
 * (`packages/core/src/domain/block-code.ts`) and the runner does not import that
 * package (D1). A test there holds the two together, so that a code added on one
 * side alone fails before it reaches a server that would refuse it with a 400.
 * Who raises each one, and the keys of its data, are tabled in
 * `specs/events/taxonomy.md`.
 */
export const RUNNER_BLOCK_CODES = [
  'question_at_never_node',
  'routing_at_never_node',
  'uncommitted_work',
  'engine_refusal',
  'output_schema_refused',
  'main_line_advance_failed',
  'artifact_refused',
  'external_output_failed',
  'artifact_upload_exhausted',
  'skill_input_unresolved',
  'skill_not_registered',
  'skill_pin_mismatch',
  'engine_unknown',
  'permission_policy_refused',
  'capability_unmapped',
  'command_line_too_long',
  'input_values_too_large',
  'graph_version_missing',
  'executor_environment_failed',
  'external_input_failed',
  'pre_session_retries_exhausted',
  'subgraph_refused',
  'child_stuck',
] as const;

/** One of {@link RUNNER_BLOCK_CODES}. */
export type RunnerBlockCode = (typeof RUNNER_BLOCK_CODES)[number];

/** What one block of the runner says: the sentence, the kind, what explains it. */
export interface RunnerBlock {
  reason: string;
  code: RunnerBlockCode;
  /** Keys per code; every one is present, `null` where the value is unknown. */
  data: Record<string, unknown>;
}
