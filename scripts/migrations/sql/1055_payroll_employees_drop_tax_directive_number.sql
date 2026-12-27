-- 1055: drop payroll_employees.tax_directive_number (wave 7 MH, W21). CONTRACT STEP.
--
-- The column has been dead since it was created in 380: nothing reads or writes it (the HYa census; 999b marked it
-- deprecated). Directives live in payroll_tax_directives. Its last name in code was the change-log masking list, removed
-- in the commit before this one. Queue this only after that release is LIVE: the previous colour then never names it.
--
-- OLD-COLOUR TEST. The previous release never selects it by name (it does SELECT * and maps known keys; the mapper
-- ignores a missing one) and never inserts into it, so it runs unchanged against the schema without it. The one place
-- that still listed it, entityChangeMasking, only masks keys a change-history snapshot contains: an absent key is
-- skipped.
--
-- Three guards run before the DROP, in the runner's transaction, with the table locked (ACCESS EXCLUSIVE, lock_timeout
-- 5s, statement_timeout 30s) so no write lands between the check and the drop:
--   1. any row with a non-null value (an empty string included: no code path treats '' as no directive) aborts, so the
--      record can be reconciled into payroll_tax_directives first;
--      The count runs with row_security off: a role subject to RLS (FORCE RLS, or no BYPASSRLS) then errors instead of
--      silently counting 0 over rows it cannot see;
--   2. any object depending on the column (index, constraint, view rule, trigger, policy, statistics; only the column's
--      own default is expected) aborts, naming it. PostgreSQL drops indexes and same-table constraints on the column
--      silently even without CASCADE, so the DROP itself is not a check;
--   3. any function or procedure whose source names the column aborts, naming it. pg_depend does not track plpgsql or
--      old-style SQL bodies, so a trigger function reading NEW.tax_directive_number would pass check 2 and then fail
--      every write to the table once the column is gone.
-- With the column already gone the file is a no-op.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
SET LOCAL row_security = off;

DO $$
DECLARE
  att  smallint;
  held bigint;
  deps text;
BEGIN
  SELECT attnum INTO att FROM pg_attribute
   WHERE attrelid = 'public.payroll_employees'::regclass AND attname = 'tax_directive_number' AND NOT attisdropped;
  IF att IS NULL THEN
    RETURN;
  END IF;

  LOCK TABLE public.payroll_employees IN ACCESS EXCLUSIVE MODE;

  EXECUTE 'SELECT count(*) FROM public.payroll_employees WHERE tax_directive_number IS NOT NULL' INTO held;
  IF held > 0 THEN
    RAISE EXCEPTION '1055: % payroll_employees row(s) still hold a tax_directive_number; reconcile them into payroll_tax_directives before dropping the column', held;
  END IF;

  SELECT string_agg(o.descr, '; ' ORDER BY o.descr) INTO deps
    FROM (SELECT pg_describe_object(d.classid, d.objid, d.objsubid) AS descr
            FROM pg_depend d
           WHERE d.refclassid = 'pg_class'::regclass AND d.refobjid = 'public.payroll_employees'::regclass
             AND d.refobjsubid = att
             AND NOT (d.classid = 'pg_attrdef'::regclass AND d.objid IN
                      (SELECT a.oid FROM pg_attrdef a WHERE a.adrelid = d.refobjid AND a.adnum = att))) o;
  IF deps IS NOT NULL THEN
    RAISE EXCEPTION '1055: objects depend on payroll_employees.tax_directive_number: %', deps;
  END IF;

  SELECT string_agg(f.descr, '; ' ORDER BY f.descr) INTO deps
    FROM (SELECT p.oid::regprocedure::text AS descr
            FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
             AND p.prosrc ~ '\mtax_directive_number\M') f;
  IF deps IS NOT NULL THEN
    RAISE EXCEPTION '1055: function(s) reference payroll_employees.tax_directive_number: %', deps;
  END IF;
END $$;

ALTER TABLE public.payroll_employees DROP COLUMN IF EXISTS tax_directive_number;
