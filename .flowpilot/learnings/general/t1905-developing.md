### t1905 (developing, unverified)

- The closed list of block codes is pinned by count in a third test the t1716 trio does not mention: specs/events/tests/schemas.test.mjs (t1716 test) asserts the exact number of job.blocked enum members.
  - symptom: Every workspace group passes, but the root group of npm test fails with '27 !== 26' (or the next count) in schemas.test.mjs.
  - avoid: When adding a block code, bump the count in specs/events/tests/schemas.test.mjs along with packages/core/test/block-codes.test.ts and packages/runner/test/dispatch/block-codes.test.ts.
  - applies to: specs/events/schemas/job.blocked.schema.json, specs/events/tests/schemas.test.mjs, adding a block code
