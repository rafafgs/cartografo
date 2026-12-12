-- 0042_runner_tool_surface — the adapter's tool-surface audit, carried by the probe (t1974).
--
-- Two columns on `runner_probe`, added beside the existing probe fields:
--
--   tool_surface_supported  INTEGER NOT NULL DEFAULT 0
--   tool_surface            TEXT   (JSON of the supported payload without the
--                                   `supported` key; NULL when unsupported)
--
-- **Why a pair, mirroring `mcp_supported` / `mcp_servers` (migration 0028).** An
-- adapter that has no `auditToolSurface()`, or whose call failed, is not an
-- engine whose tool surface was found closed — and not one found open either.
-- Storing only the payload would leave no way to tell "unknown" from an audit.
-- The flag carries that fact; the repository refuses to read `tool_surface`
-- when the flag is off, so a stale or absent payload can never be published as
-- a claim. The stakes are higher than for the MCP list: an absent audit read as
-- "closed" would be a false security claim.
--
-- **Existing rows** keep the default `0` and read as unsupported until their
-- runner reports again. Nothing is rewritten and nothing is dropped.
--
-- **Why no CHECK.** The shape is enforced where it enters, in `readProbeReport`
-- (`src/routes/runners.ts`), the arrangement migration 0039 already has.
--
-- English top to bottom (2026-08-18 language mandate).
--
-- No migration opens a transaction of its own: src/db/migrate.ts is what transacts.

ALTER TABLE runner_probe ADD COLUMN tool_surface_supported INTEGER NOT NULL DEFAULT 0;
ALTER TABLE runner_probe ADD COLUMN tool_surface TEXT;
