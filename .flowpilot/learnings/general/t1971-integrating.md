### t1971 (integrating, unverified)

- AT14 in tool-surface.claude-code.test.ts pins, as one exact array, which adapters have auditToolSurface. Each adapter ticket that closes its MCP surface flips one entry, so parallel tickets always conflict on it, and on the matching 'ignores mcpServers' bullet under growth item 18 in docs/formats/engine-adapter.md.
  - symptom: A merge conflict in AT14's expected boolean array, with each side showing a different adapter set to true, plus a conflict in the engine-adapter.md bullet listing the adapters that ignore mcpServers.
  - avoid: Combine the two sides: set every adapter either side set to true, and list only the adapters both sides still leave ignoring the field. Never pick one side.
  - applies to: packages/runner/test/engine/tool-surface.claude-code.test.ts, docs/formats/engine-adapter.md, adding auditToolSurface to an engine adapter
