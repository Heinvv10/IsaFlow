-- 1086_payroll_overtime_split.sql
-- Overtime in a pay period whose basic salary starts, ends or changes is entered for each stretch of the period and priced at
-- that stretch's rate. The row keeps what it was priced from: [{"from","to","basic","hours"}]. NULL on every other row.
-- Expand-only: one nullable column, no default, no existing row rewritten.
--
-- OLD COLOUR: the previous release never names the column, so its writes leave it NULL or as it was.
--
-- ROLLBACK (code only). The column and its values stay. The previous release reads such a row as an ordinary overtime row of
-- the stored amount.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE public.payroll_employee_components
  ADD COLUMN IF NOT EXISTS overtime_split pg_catalog.jsonb;

COMMENT ON COLUMN public.payroll_employee_components.overtime_split IS
  'Overtime hours by stretch of the pay period, where the basic salary starts, ends or changes in it: [{from,to,basic,hours}].';
