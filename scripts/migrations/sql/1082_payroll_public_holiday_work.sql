-- 1082_payroll_public_holiday_work.sql
-- Work on a public holiday by an employee on a fixed salary, one row a holiday date on the pay run (BCEA 75 of 1997 s18(2)(b),
-- s18(3)). The salary already pays an ordinary day, so only what is owed on top is paid: quantity = those hours at 1x, on the
-- overtime (3607) earning. The row keeps what it was worked out from: the date, the hours worked, the length of an ordinary
-- day and whether it was one the employee ordinarily works.
--   - rate_multiplier gains 1.0, which only a holiday row may carry (1.5 and 2.0 stay as 1017 set them).
--   - four nullable columns, all set or all null; one live row an employee and date.
-- Expand-only: new nullable columns and a widened CHECK, added NOT VALID and then VALIDATEd (no existing row has a
-- multiplier of 1.0 or a holiday date, so none can fail).
--
-- OLD COLOUR: the previous release never writes the new columns or a 1.0 multiplier, so its writes pass both CHECKs. It
-- reads a holiday row as an overtime row of the stored amount, which is what is owed. Its grid offers no 1.0 column.
--
-- ROLLBACK (code only). Nothing is deleted: the rows, the four columns, the constraints and the index all stay. The previous
-- release reads a holiday row as an ordinary overtime row and knows none of the rules on it, so until this release is back:
-- NO RUN WITH A HOLIDAY ROW IS RECALCULATED OR APPROVED, and the rows are not edited on the employee page. This read-only
-- query lists those runs:
-- ROLLBACK QUERY BEGIN
-- SELECT DISTINCT h.company_id, h.id AS run_id, h.period_year, h.period_month, h.pay_frequency, h.status
--   FROM payroll_run_headers h
--   JOIN payroll_employees e ON e.company_id = h.company_id
--   JOIN payroll_employee_components pec ON pec.employee_id = e.id AND pec.superseded_at IS NULL
--    AND pec.holiday_date IS NOT NULL AND (pec.effective_to IS NULL OR pec.effective_to >= pec.effective_from)
--    AND pec.effective_from >= make_date(h.period_year, h.period_month, 1)
--    AND pec.effective_from < make_date(h.period_year, h.period_month, 1) + INTERVAL '1 month'
--  WHERE h.pay_frequency = e.pay_frequency
--     OR EXISTS (SELECT 1 FROM payroll_run_lines l WHERE l.run_id = h.id AND l.employee_id = e.id)
--  ORDER BY h.company_id, h.period_year, h.period_month
-- ROLLBACK QUERY END

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE public.payroll_employee_components
  ADD COLUMN IF NOT EXISTS holiday_date pg_catalog.date,
  ADD COLUMN IF NOT EXISTS holiday_hours_worked pg_catalog.numeric(4,2),
  ADD COLUMN IF NOT EXISTS holiday_day_hours pg_catalog.numeric(4,2),
  ADD COLUMN IF NOT EXISTS holiday_ordinary_day pg_catalog.bool;

ALTER TABLE public.payroll_employee_components DROP CONSTRAINT IF EXISTS payroll_employee_components_rate_multiplier_hours;
ALTER TABLE public.payroll_employee_components ADD CONSTRAINT payroll_employee_components_rate_multiplier_hours
  CHECK (rate_multiplier IS NULL OR (rate_multiplier IN (1.0, 1.5, 2.0) AND quantity_unit = 'hour')) NOT VALID;
ALTER TABLE public.payroll_employee_components VALIDATE CONSTRAINT payroll_employee_components_rate_multiplier_hours;

ALTER TABLE public.payroll_employee_components DROP CONSTRAINT IF EXISTS payroll_employee_components_holiday_work;
ALTER TABLE public.payroll_employee_components ADD CONSTRAINT payroll_employee_components_holiday_work CHECK (
  (holiday_date IS NULL AND holiday_hours_worked IS NULL AND holiday_day_hours IS NULL AND holiday_ordinary_day IS NULL
    AND rate_multiplier IS DISTINCT FROM 1.0)
  OR (holiday_date IS NOT NULL
    AND holiday_hours_worked IS NOT NULL AND holiday_hours_worked > 0 AND holiday_hours_worked <= 24
    AND holiday_day_hours IS NOT NULL AND holiday_day_hours > 0 AND holiday_day_hours <= 24
    AND holiday_ordinary_day IS NOT NULL
    AND rate_multiplier IS NOT NULL AND rate_multiplier = 1.0
    AND quantity IS NOT NULL AND quantity_unit IS NOT DISTINCT FROM 'hour' AND is_recurring = FALSE)
) NOT VALID;
ALTER TABLE public.payroll_employee_components VALIDATE CONSTRAINT payroll_employee_components_holiday_work;

CREATE UNIQUE INDEX IF NOT EXISTS uq_payroll_component_holiday_date
  ON public.payroll_employee_components (employee_id, holiday_date)
  WHERE holiday_date IS NOT NULL AND superseded_at IS NULL;

COMMENT ON COLUMN public.payroll_employee_components.rate_multiplier IS
  'Overtime multiplier on an hours row (1.5 BCEA s10(2); 2.0 s16(1)/s18(2)), or 1.0 on a public holiday row (s18(2)(b), s18(3)). amount = quantity x hourly rate x multiplier.';
COMMENT ON COLUMN public.payroll_employee_components.holiday_date IS
  'The public holiday a salaried employee worked; with holiday_hours_worked, holiday_day_hours and holiday_ordinary_day it says how quantity was worked out.';
