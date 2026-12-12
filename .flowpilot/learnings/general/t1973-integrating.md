### t1973 (integrating, unverified)

- A local `const f = (m: string): never => { throw ... }` does not narrow under TypeScript's control-flow analysis, and replacing assert.fail with it file-wide reaches helpers outside its scope.
  - symptom: npm test passes, because tests run TypeScript without type checking, but npm run typecheck fails in the runner with TS2722 'possibly undefined' after a guard, or TS2304 'Cannot find name'.
  - avoid: Declare never-returning helpers as module-level `function name(): never` declarations, replace calls one by one rather than file-wide, and run npm run typecheck before committing.
  - applies to: packages/runner/src/engine/conformance-kit.ts, TypeScript helpers that throw
