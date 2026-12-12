### t1972 (developing, unverified)

- A conformance check that every closedBy entry appears in the recorded argv (t1973) will fail for copilot: COPILOT_HOME is an environment variable, not an argv flag.
  - symptom: The conformance kit reports copilot's closedBy 'COPILOT_HOME' as absent from the argv.
  - avoid: Accept environment variable names in closedBy when checking, or look in the recorded env as well as the argv.
  - applies to: packages/runner conformance kit, CopilotAdapter.auditToolSurface, t1973
- The adapter sets COPILOT_HOME after the environment builder through withSessionHome, so an envOverrides.COPILOT_HOME or environmentBuilder value is silently ignored for copilot sessions. A fresh home does not see a login the CLI stores in a file under ~/.copilot, only env tokens and BYOK.
  - symptom: A test or operator that sets COPILOT_HOME or relies on a file login sees the session run with an empty home (auth failure from the CLI) while discoverMcpServers still reads the operator's home.
  - avoid: Pass credentials through COPILOT_GITHUB_TOKEN, GH_TOKEN, GITHUB_TOKEN or BYOK variables. To observe a copilot session's home, use CopilotAdapter's sessionHomeRoot option and sessionHomePath(engineRef, root).
  - applies to: packages/runner/src/engine/copilot-adapter.ts, tests that run a real copilot session
