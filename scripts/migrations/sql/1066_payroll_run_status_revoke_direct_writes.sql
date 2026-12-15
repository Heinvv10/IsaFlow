-- 1066: wave 7 AD2 (W6 part 2; F14). The runtime role can no longer write a pay run's status or approval_history, or
-- delete a pay run header, itself: those writes go only through 1063's reviewed SECURITY DEFINER functions.
--
-- WHAT
--   REVOKE UPDATE, DELETE ON payroll_run_headers FROM app_user, then GRANT UPDATE on every other column back.
--   A column-level REVOKE alone (REVOKE UPDATE (status) ...) would change nothing: app_user held UPDATE on the whole
--   table (348), and a table-level grant covers every column (F14). Revoking the table-level privilege also drops any
--   column-level UPDATE of the same grantor, so the column GRANT comes after it.
--   app_user keeps SELECT and INSERT. SELECT ... FOR UPDATE keeps working: it needs UPDATE on at least one column.
--   The runtime pools reach the table only through app_user (app_service and isaflow_app are members of it; neither,
--   nor isaflow_service nor PUBLIC, holds a privilege on it directly); the closing check fails the migration if any of
--   them can still update status or approval_history, or delete a header, by any path.
--
-- THE COLUMN LIST IS EXPLICIT, WITH A HALT. Every column of payroll_run_headers is either in v_allowed (app_user may
--   update it) or in v_withheld (status, approval_history); a column in neither fails the migration, naming it.
--   Why not list them from information_schema at run time: a column that exists on one database and not on the
--   others (dev carries paid_at and cancelled_at from the never-merged 385, production does not; 999f) would then be
--   granted wherever it happens to exist, unreviewed. Listed here, a reviewer sees exactly what app_user can write, and
--   a surprise column stops the deploy before the colour switch instead of being granted or silently withheld.
--   A listed column a database lacks (paid_at, cancelled_at on production) is skipped and named in a NOTICE.
--   A column added later gets no UPDATE for app_user until its own migration grants it
--   (src/modules/accounting/services/payroll/.claude.md says so).
--
-- WHO STILL WRITES status / approval_history / DELETEs a header
--   the eight 1063 definers, owned by migration_admin, which holds SELECT, UPDATE, DELETE on the table directly (1063);
--   the table owner and migration_admin members (migrations, scripts such as the Demo reseed); referential actions
--   (companies ON DELETE CASCADE, gl_journal_entries ON DELETE SET NULL / NO ACTION), which run as the table owner;
--   platform_admin, which holds arwd from 352 and runs outside app_user (withPlatformAdmin): left to OWN (ruling,
--   2026-12-14), not changed here.
--
-- OLD COLOUR. Both colours on production run AD1 (1063) or later, whose six remaining direct header UPDATEs set only
--   approved_taxed_employees, approval_plan_hash, journal_entry_id and updated_at (census in the PR), all in v_allowed.
--   Release before AD1 would fail its status writes with 42501: never roll the code back past AD1 without the
--   rollback below.
--
-- LOCKS. GRANT/REVOKE take a brief lock on payroll_run_headers (a small table), bounded by lock_timeout.
--
-- ROLLBACK (by hand; only needed to run code older than AD1):
--   GRANT UPDATE, DELETE ON public.payroll_run_headers TO app_user;
--   (the column grants this leaves are covered by the table-level one; REVOKE UPDATE (<v_allowed>) ... FROM app_user
--   removes them if wanted)

SET LOCAL lock_timeout = '5s';

REVOKE UPDATE, DELETE ON public.payroll_run_headers FROM app_user;

DO $$
DECLARE
  v_allowed pg_catalog.text[] := ARRAY[
    'id', 'company_id', 'period_month', 'period_year', 'run_date',
    'total_gross', 'total_taxable', 'total_paye', 'total_uif', 'total_sdl', 'total_eti', 'total_net', 'employee_count',
    'notes', 'created_by', 'created_at', 'updated_at',
    'approved_by', 'approved_at', 'paid_at', 'cancelled_by', 'cancelled_at',
    'posted_journal_entry_id', 'journal_entry_id', 'lines_confirmed_at', 'reopened_at',
    'approved_taxed_employees', 'prepared_by', 'approval_plan_hash', 'approved_plan_hash', 'approval_grandfathered_at',
    'approval_revision', 'calculated_at', 'calculation_version',
    'pay_frequency', 'run_kind', 'off_cycle_reason', 'period_start', 'period_end', 'off_cycle_paid_gross',
    'off_cycle_payday_at', 'paid_by', 'paid_reference', 'paid_on', 'approval_evidence_at'];
  v_withheld pg_catalog.text[] := ARRAY['status', 'approval_history'];
  v_columns pg_catalog.text[];
  v_unknown pg_catalog.text[];
  v_grant pg_catalog.text[];
  v_role pg_catalog.text;
  v_col pg_catalog.text;
BEGIN
  SELECT pg_catalog.array_agg(a.attname::pg_catalog.text ORDER BY a.attnum) INTO v_columns
    FROM pg_catalog.pg_attribute a
   WHERE a.attrelid = 'public.payroll_run_headers'::pg_catalog.regclass AND a.attnum > 0 AND NOT a.attisdropped;

  v_unknown := ARRAY(SELECT c FROM pg_catalog.unnest(v_columns) c WHERE c <> ALL (v_allowed || v_withheld));
  IF pg_catalog.cardinality(v_unknown) > 0 THEN
    RAISE EXCEPTION '1066: payroll_run_headers has column(s) % that the AD2 list does not account for: decide whether app_user may update each, and add it to v_allowed or v_withheld',
      v_unknown;
  END IF;
  IF NOT v_withheld <@ v_columns THEN
    RAISE EXCEPTION '1066: payroll_run_headers lacks a withheld column (%): this migration was written for a table that has them', v_withheld;
  END IF;

  v_grant := ARRAY(SELECT c FROM pg_catalog.unnest(v_allowed) c WHERE c = ANY (v_columns));
  IF pg_catalog.cardinality(v_grant) < pg_catalog.cardinality(v_allowed) THEN
    RAISE NOTICE '1066: listed column(s) absent here, not granted: %',
      ARRAY(SELECT c FROM pg_catalog.unnest(v_allowed) c WHERE c <> ALL (v_columns));
  END IF;
  EXECUTE pg_catalog.format('GRANT UPDATE (%s) ON public.payroll_run_headers TO app_user',
    (SELECT pg_catalog.string_agg(pg_catalog.quote_ident(c), ', ') FROM pg_catalog.unnest(v_grant) c));

  -- Fail closed: a REVOKE by a role that is not the grantor is only a warning, and a privilege can also come from
  -- PUBLIC or another membership. has_*_privilege sees every path.
  FOREACH v_role IN ARRAY ARRAY['app_user', 'app_service', 'isaflow_app', 'isaflow_service'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = v_role);
    IF pg_catalog.has_table_privilege(v_role, 'public.payroll_run_headers', 'UPDATE')
       OR pg_catalog.has_table_privilege(v_role, 'public.payroll_run_headers', 'DELETE') THEN
      RAISE EXCEPTION '1066: % can still UPDATE or DELETE payroll_run_headers as a whole', v_role;
    END IF;
    FOREACH v_col IN ARRAY v_withheld LOOP
      IF pg_catalog.has_column_privilege(v_role, 'public.payroll_run_headers', v_col, 'UPDATE') THEN
        RAISE EXCEPTION '1066: % can still UPDATE payroll_run_headers.%', v_role, v_col;
      END IF;
    END LOOP;
  END LOOP;
  FOREACH v_col IN ARRAY v_grant LOOP
    IF NOT pg_catalog.has_column_privilege('app_user', 'public.payroll_run_headers', v_col, 'UPDATE') THEN
      RAISE EXCEPTION '1066: app_user lacks UPDATE on payroll_run_headers.% (is the migration role its owner?)', v_col;
    END IF;
  END LOOP;
  IF NOT pg_catalog.has_table_privilege('app_user', 'public.payroll_run_headers', 'SELECT')
     OR NOT pg_catalog.has_table_privilege('app_user', 'public.payroll_run_headers', 'INSERT') THEN
    RAISE EXCEPTION '1066: app_user lost SELECT or INSERT on payroll_run_headers';
  END IF;
  -- The definers write as migration_admin, which must keep its own grant (1063).
  IF NOT pg_catalog.has_table_privilege('migration_admin', 'public.payroll_run_headers', 'UPDATE')
     OR NOT pg_catalog.has_table_privilege('migration_admin', 'public.payroll_run_headers', 'DELETE') THEN
    RAISE EXCEPTION '1066: migration_admin (owner of the 1063 definers) lacks UPDATE or DELETE on payroll_run_headers';
  END IF;
END $$;
