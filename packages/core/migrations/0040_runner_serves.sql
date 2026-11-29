-- 0040_runner_serves — what a runner declares it serves (t1534).
--
-- One column, nullable, with no default and no backfill. `NULL` means the runner
-- never declared it, which is the honest reading of every row written before
-- this column existed and of every runner that does not send it.
--
-- **What it holds.** JSON text, `{all, project_ids, skipped_project_ids}`, as
-- `POST /v1/runners` accepted it. It is a declaration by the runner about
-- itself, replaced whole and never queried by SQL, which is why it is one text
-- column and not a child table. The shape is validated where it enters
-- (`src/routes/runners.ts`).
--
-- English top to bottom (2026-08-18 language mandate).
--
-- No migration opens a transaction of its own: src/db/migrate.ts is what transacts.

ALTER TABLE runner ADD COLUMN serves TEXT;
