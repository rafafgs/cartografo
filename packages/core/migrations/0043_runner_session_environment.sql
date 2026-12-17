-- 0043_runner_session_environment — the adapter's session-environment audit, carried by the probe (t2197).
--
-- Two columns on `runner_probe`, added beside the tool-surface pair of 0042:
--
--   session_environment_supported  INTEGER NOT NULL DEFAULT 0
--   session_environment            TEXT   (JSON of the supported payload without
--                                          the `supported` key; NULL when unsupported)
--
-- **Why a pair, mirroring `tool_surface_supported` / `tool_surface` (0042).** An
-- adapter that has no `auditEnvironment()`, or whose call failed, is not an
-- engine whose session environment was found closed — and not one found open
-- either. The flag carries "unknown"; the repository never reads the payload
-- when the flag is off, so an absent audit can never be published as a claim.
--
-- **Names only.** The payload holds variable NAMES (`passed`, `declared`) and
-- words (`mechanism`, `not_closed`, `reason`); no variable value is ever sent
-- by the runner nor stored here.
--
-- **Existing rows** keep the default `0` and read as unsupported until their
-- runner reports again. Nothing is rewritten and nothing is dropped.
--
-- **Why no CHECK.** The shape is enforced where it enters, in `readProbeReport`
-- (`src/routes/runners.ts`), as for 0042.
--
-- No migration opens a transaction of its own: src/db/migrate.ts is what transacts.

ALTER TABLE runner_probe ADD COLUMN session_environment_supported INTEGER NOT NULL DEFAULT 0;
ALTER TABLE runner_probe ADD COLUMN session_environment TEXT;
