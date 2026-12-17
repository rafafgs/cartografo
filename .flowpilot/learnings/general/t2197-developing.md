### t2197 (developing, unverified)

- The README disclosure gate (scripts/check-readme-disclosure.mjs, part of npm run lint) requires the README to cite packages/runner/src/engine/command.ts before the first bash fence.
  - symptom: Rewriting the README's environment paragraph to cite only environment.ts makes lint fail with disclosure_citation_missing.
  - avoid: Keep a link to packages/runner/src/engine/command.ts in the README's How-to-run disclosure, or change ENVIRONMENT_CITATION and its test together.
  - applies to: README.md, scripts/check-readme-disclosure.mjs
- Skill registration refuses every invalid manifest with 422 manifest_rejected and a details list, not 400.
  - symptom: A new acceptance test expecting 400 for a bad manifest field fails although the refusal works.
  - avoid: Assert 422 and error manifest_rejected for manifest validation in packages/core/src/repositories/skill.ts; 400 invalid_body is the probe and route convention.
  - applies to: packages/core/src/repositories/skill.ts, packages/core/test/*skill*
- Since t2197, e2e tests that put a fake claude on PATH and control it through FAKE_ENGINE_* variables in the runner's process env no longer reach the engine.
  - symptom: The session completes but the expected output file is missing (intake: no items; surveyor: no operations), or the sidecar never appears.
  - avoid: Add CARTOGRAFO_SESSION_ENV listing the FAKE_ENGINE_* names to the spawned process env; never add test-only names to a production list.
  - applies to: packages/runner/test/**/*.e2e.test.ts, packages/surveyor/test/*.e2e.test.ts
