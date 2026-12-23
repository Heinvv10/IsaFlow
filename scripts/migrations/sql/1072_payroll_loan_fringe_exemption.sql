-- Why a payroll loan carries no low-interest fringe benefit (Seventh Schedule para 11(4)), chosen by the user.
-- NULL = none. Additive: code that does not know the column keeps working.
-- Waits at most 5 s for the table, then fails rather than queueing every reader behind it.
SET LOCAL lock_timeout = '5s';
ALTER TABLE payroll_loans ADD COLUMN IF NOT EXISTS fringe_exemption TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'payroll_loans_fringe_exemption_chk' AND conrelid = 'public.payroll_loans'::regclass
  ) THEN
    ALTER TABLE payroll_loans ADD CONSTRAINT payroll_loans_fringe_exemption_chk
      CHECK (fringe_exemption IS NULL OR fringe_exemption IN ('casual_small', 'own_studies'));
  END IF;
END $$;
