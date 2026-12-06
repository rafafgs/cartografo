### t1716 (developing, unverified)

- The migration count is pinned in three places, and a fourth test pins the pins: t1282 AT30 greps migrate.test.ts and startup.test.ts for the literal number.
  - symptom: After adding a migration and moving the counts in migrate.test.ts and startup.test.ts, session-capability.test.ts AT30 fails.
  - avoid: Move the number in packages/core/test/session-capability.test.ts AT30 in the same change.
  - applies to: packages/core/migrations
- A block code lives in several closed places: BLOCK_CODES (core), RUNNER_BLOCK_CODES (runner), the enum in job.blocked.schema.json and the taxonomy table; the block-code tests also hard-code the lists and counts.
  - symptom: A new code added on one side is refused with 400 validation_failed, or the list-parity, completeness and /blocks source-guard tests fail.
  - avoid: Add the code to all of them, post through postBlock in dispatch/blocks.ts, and drive the new producer in packages/runner/test/dispatch/block-codes.test.ts.
  - applies to: packages/core/src/domain/block-code.ts, packages/runner/src/dispatch, specs/events
