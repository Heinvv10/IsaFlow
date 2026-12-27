-- 1084: a once-off cancelled because it was not clear whether a run had paid it.
--
-- WHAT. payroll_employee_components.cancelled_after / cancelled_by / cancelled_at: all NULL, or all filled
-- (CHECK). A cancelled row is read for dates up to cancelled_after, as before, and for none after. The code reads
-- it through one rule (payrollCancelledOnceOff). cancelled_by is TEXT like every actor column on the payroll
-- tables (999w refuses a uuid one). Additive: nullable columns without a default, so no row is
-- rewritten; the constraint check scans the table once. Safe to re-run.
--
-- ROLLBACK. Code from before this migration does not know the columns and would pay a cancelled row again. Before
-- any code rollback, list such rows and settle each with the company (read-only):
--
--   SELECT e.company_id, e.employee_number, pc.name, pec.id, pec.effective_from, pec.effective_to,
--          pec.cancelled_after, pec.cancelled_at
--     FROM payroll_employee_components pec
--     JOIN payroll_employees e ON e.id = pec.employee_id
--     JOIN payroll_components pc ON pc.id = pec.component_id
--    WHERE pec.cancelled_after IS NOT NULL
--    ORDER BY e.company_id, e.employee_number, pec.effective_from;

SET LOCAL lock_timeout = '5s';

ALTER TABLE payroll_employee_components
  ADD COLUMN IF NOT EXISTS cancelled_after DATE NULL,
  ADD COLUMN IF NOT EXISTS cancelled_by TEXT NULL,
  ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'payroll_employee_components_cancelled_all_or_none'
                    AND conrelid = 'public.payroll_employee_components'::regclass) THEN
    ALTER TABLE payroll_employee_components
      ADD CONSTRAINT payroll_employee_components_cancelled_all_or_none
      CHECK (num_nulls(cancelled_after, cancelled_by, cancelled_at) IN (0, 3));
  END IF;
END $$;

COMMENT ON COLUMN payroll_employee_components.cancelled_after IS
  'A cancelled once-off is read for dates up to this one and for none after (migration 1084). NULL: not cancelled.';
