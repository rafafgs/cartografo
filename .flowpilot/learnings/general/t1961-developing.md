### t1961 (developing, unverified)

- The tests of the MCP catalogue call callTool with a fake fetch that answers one route and sometimes assert the exact request list. The omitted-project_id check makes an extra GET /v1/projects.
  - symptom: Making the check the default inside callTool turns 17 unrelated MCP unit tests red, with 'the control plane answered 404 on /v1/projects' or a request-list mismatch.
  - avoid: Leave the check behind callTool's options.requireProject, which only handleMessage sets. Test the check through the real process (project-required.test.ts), not through a fake-fetch client.
  - applies to: packages/mcp/src/protocol.ts, packages/mcp/test/tools.test.ts, packages/mcp/test/composition-tools.test.ts
- PROJECT_SCOPED_READS is checked against the live control plane's /openapi.json by project-scoped-routes.test.ts, and project-scope-sweep.test.ts reuses that probe.
  - symptom: A new GET route that calls requireProject fails project-scoped-routes.test.ts until it is added to the table. A new source file that names such a route fails project-scope-sweep.test.ts until it is on the audited list.
  - avoid: Add the route to packages/runner/src/dispatch/project-scoped-routes.ts. Classify the file in AUDITED in packages/runner/test/project-scope-sweep.test.ts as scoped or default-by-design, with a reason. A runner call built for a project must carry project_id=<n>, or createDispatchControlPlaneClient throws UnscopedControlPlaneCallError.
  - applies to: packages/runner/src/dispatch/project-scoped-routes.ts, packages/runner/test/project-scope-sweep.test.ts, adding a requireProject route
