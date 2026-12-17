### t2198 (developing, unverified)

- packages/runner/src/dispatch/blocks.ts is at 598 of the 600-line budget.
  - symptom: file-size-budget.test.ts AT2 fails after adding even a short doc comment or one more block function.
  - avoid: Put new logic or a new block in a sibling module, or plan a split, before editing blocks.ts.
  - applies to: packages/runner/src/dispatch/blocks.ts
