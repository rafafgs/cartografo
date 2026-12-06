### t1716 (developing, unverified)

- packages/runner/src/dispatch/blocks.ts is at 595 of the 600-line budget.
  - symptom: file-size-budget.test.ts fails after a small addition to blocks.ts.
  - avoid: Plan a split before adding another block function there.
  - applies to: packages/runner/src/dispatch/blocks.ts
