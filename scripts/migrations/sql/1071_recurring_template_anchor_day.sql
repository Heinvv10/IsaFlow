-- 1071_recurring_template_anchor_day.sql
-- The day of the month a recurring TRANSACTION template is meant to run on (#2031). next_run_date alone cannot hold it:
-- a template on the 30th reads 28 February after January, and from then on looks like a template on the 28th.
--
-- WHAT. recurring_transaction_templates.anchor_day SMALLINT NULL, 1 to 31. Written when a template is created, when an
-- edit changes its next run date, and after each run of a monthly, quarterly or annual template. Read only while it
-- agrees with next_run_date (gl/recurringSchedule anchorDayFor); otherwise the date's own day is used.
--
-- NO BACKFILL. A NULL reads as the day of next_run_date, which is stored at the row's next run. KNOWN GAP: a row an
-- earlier February already clamped (a 31st template now on the 28th) stays on the 28th.
--
-- Backwards compatible: nullable, no default. The colour still serving old code, and code rolled back to, writes
-- next_run_date without it; a date that no longer agrees with anchor_day wins.
-- Locks: ADD COLUMN takes ACCESS EXCLUSIVE for a catalogue change; the CHECK scans the table once (every row NULL).
--
-- Rollback (code first): ALTER TABLE public.recurring_transaction_templates DROP COLUMN anchor_day;
--
-- ROLLED BACK AND KEEPING THE COLUMN: before deploying this code again, run
--   UPDATE public.recurring_transaction_templates SET anchor_day = NULL WHERE anchor_day IS NOT NULL;
-- The old code edits next_run_date without anchor_day, so a date it wrote (31 March changed to 30 April) can read as a
-- month end clamped from the old day. With NULL every row takes the day of its date; a row then showing a clamped date
-- (28 February for a 31st template) stays on that day until the user sets the day again.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

ALTER TABLE public.recurring_transaction_templates
  ADD COLUMN IF NOT EXISTS anchor_day SMALLINT NULL CHECK (anchor_day BETWEEN 1 AND 31);

COMMENT ON COLUMN public.recurring_transaction_templates.anchor_day IS
  'Day of the month the schedule is meant to run on; used while next_run_date is that day or the month end it was clamped to (migration 1071).';
