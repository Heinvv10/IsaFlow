-- 1067_validate_journal_status_not_null.sql
-- Wave 7 GV (W32). Migration 999n added CHECK (status IS NOT NULL) on gl_journal_entries as gl_journal_entries_status_not_null,
-- NOT VALID, so the deploy did not scan rows production might have held with a NULL status. The coordinator's read-only
-- production census on 2026-12-22 found 0 NULL-status journals among 95,276 rows, so the constraint is validated here.
--
-- Lock: VALIDATE CONSTRAINT takes SHARE UPDATE EXCLUSIVE (reads and writes continue; DDL, VACUUM, ANALYZE and CREATE INDEX, also CONCURRENTLY, wait).
-- It scans the table once. If a NULL row exists the migration fails and the constraint stays NOT VALID.
-- Old colour: the constraint already refused new NULLs; validating it changes no behaviour for code that never writes NULL.
SET LOCAL lock_timeout = '5s';
ALTER TABLE public.gl_journal_entries VALIDATE CONSTRAINT gl_journal_entries_status_not_null;
