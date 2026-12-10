/**
 * What kind a block is: the closed list (t1716).
 *
 * `job.block_reason` is prose for a person. A program that has to act on a block
 * reads this code instead, and the data beside it. The list is the contract of
 * `job.blocked.data.code`; who raises each code, and the keys of its data, are
 * tabled in `specs/events/taxonomy.md`.
 *
 * All but four are raised by the runner, which keeps its own copy
 * (`packages/runner/src/dispatch/block-codes.ts`) because it does not import
 * this package. `test/block-codes.test.ts` holds the two together.
 *
 * Pure: no database and no clock.
 */
export const BLOCK_CODES = [
  // The control plane's own.
  'unclassified',
  'input_request_pending',
  'failure_streak',
  'abandoned_attempts',
  // The runner's.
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

/** One of {@link BLOCK_CODES}. */
export type BlockCode = (typeof BLOCK_CODES)[number];
