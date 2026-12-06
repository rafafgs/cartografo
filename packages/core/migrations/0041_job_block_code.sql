-- 0041_job_block_code — what kind of block a job carries, and its data (t1716).
--
-- Two columns, nullable, with no default, no CHECK and no backfill. `NULL` on a
-- blocked job means the block was raised before codes existed, which is the
-- honest reading of every row written before this migration. On a job that is
-- not blocked, both are `NULL`, like `block_reason`.
--
-- **What they hold.** `block_code` is one word of a closed list; `block_data` is
-- JSON text, an object whose keys depend on the code and may grow. Both are
-- written together with `block_reason` and cleared together with it.
--
-- **Why no CHECK.** The list is enforced where it enters: the `job.blocked` rule
-- in `src/db/event-validation.ts` refuses an unknown code before any row is
-- written, the same arrangement `session.capability` has (migration `0039`).
--
-- English top to bottom (2026-08-18 language mandate).
--
-- No migration opens a transaction of its own: src/db/migrate.ts is what transacts.

ALTER TABLE job ADD COLUMN block_code TEXT;
ALTER TABLE job ADD COLUMN block_data TEXT;
