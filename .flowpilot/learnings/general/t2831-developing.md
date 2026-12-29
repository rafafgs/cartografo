### t2831 (developing, unverified)

- The runner's table of project-scoped reads must list every GET answering 404 unknown_project, including one whose route writes that refusal itself instead of calling requireProject.
  - symptom: t1961 AT5 in the runner fails with 'the control plane guards these routes and the table does not list them', although only core files changed.
  - avoid: Add the route to PROJECT_SCOPED_READS and run the runner's project-scoped-routes and project-scope-sweep tests.
  - applies to: packages/runner/src/dispatch/project-scoped-routes.ts, packages/core/src/routes/*
- In docs/spec/intake.md section 6, every code span in a table cell that starts with 'filters' is parsed as a query parameter.
  - symptom: spec-intake-http-codes.test.ts reports a filter the route never reads after an error code is added to the GET /v1/intake row.
  - avoid: Put a refusal for that row in the Response cell and leave the filters cell as the filter list only.
  - applies to: docs/spec/intake.md
