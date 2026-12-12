### t1971 (developing, unverified)

- The codex session now ignores $CODEX_HOME/config.toml entirely (--ignore-user-config), including a custom model_provider and a default model.
  - symptom: A session on a host whose config.toml names a custom provider goes to api.openai.com and ends with the engine's own error instead of using the provider.
  - avoid: Pin the model with CODEX_MODEL_* (or spec.model) in the adapter's environment; do not rely on config.toml for anything a session needs.
  - applies to: packages/runner/src/engine/codex-command.ts, operator setup of codex sessions
- A server's env key that is also present in the adapter's own environment (buildCommand's env argument, default process.env) with a different value is refused as mcp servers invalid.
  - symptom: A listed stdio server with env {HOME: ...} or {PATH: ...} fails at start with 'the environment variable "HOME" is given two different values'.
  - avoid: Name server env keys that do not collide with the runner's own environment, or give the same value.
  - applies to: packages/runner/src/engine/codex-mcp-config.ts, the first ticket that populates SessionSpec.mcpServers
