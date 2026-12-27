-- Rollback of scripts/migrations/sql/1069_child_table_parent_join_rls.sql.
--
-- Drops 1069's policies on exactly its 28 tables, then drops its one function and the indexes it built. Row security is
-- disabled and un-forced only on a table that carried one of 1069's tenant policies (tenant_isolation_via_parent, or its
-- _select, _insert, _update or _delete). app_user can again read and write every company's rows in those. That is their
-- state before 1069: the migration refuses a table that had row security or a policy. A table with none of those policies
-- was not secured by 1069, so its row security, FORCE flags and app_service mirrors stay as they are: with row security
-- on and no app_user policy, it goes on denying app_user everything.
--
-- REFUSES, before changing anything, if any of the 28 tables has a policy that is not 1069's own: disabling row security
-- would leave it in the catalog but stop enforcing it. 1069's own are tenant_isolation_via_parent_select, _insert,
-- _update and _delete, the first draft's tenant_isolation_via_parent, the app_service_select, _insert, _update and
-- _delete mirrors, and system_curve_points_read on loan_rate_points, each permissive, for its own command and role.
-- The error names each table and policy: decide what protects the table without 1069, remove the policy, run again.
-- No data is touched, and no application code depends on the policies, so no code rollback is needed.
--
-- LOCKS all 28 tables ACCESS EXCLUSIVE, in name order, before that check, and holds them to the end of the transaction.
-- CREATE POLICY locks its table, so a policy still uncommitted is waited for and then seen. Any table not free within
-- 5 s aborts the rollback with nothing changed: run it again.
--
-- Run as postgres, in one transaction:
--   psql -v ON_ERROR_STOP=1 --single-transaction -f scripts/rollback/1069_child_table_parent_join_rls.sql
-- The schema_migrations row stays, so the next deploy does not re-apply 1069. To re-apply it, delete the row
-- (name = '1069_child_table_parent_join_rls.sql') and run the migrations.

SET LOCAL lock_timeout = '5s';

-- Refuse first (see REFUSES above), then drop. The exception aborts the transaction, or stops psql under ON_ERROR_STOP.
DO $$
DECLARE
  tables text[] := ARRAY[
    'account_reporting_group_members', 'analytics_events', 'analytics_sessions', 'asset_depreciation_schedule',
    'asset_disposals', 'bank_feed_sync_log', 'customer_invoice_items', 'customer_payment_allocations',
    'customer_quote_lines', 'customer_sales_order_items', 'delivery_note_lines', 'document_links',
    'gl_account_balances', 'loan_rate_points', 'loan_schedule_rows', 'pay_package_components', 'payment_allocations',
    'payroll_employee_components', 'payroll_loan_payments', 'payroll_loan_schedule', 'po_items', 'project_expenses',
    'project_tasks', 'supplier_invoice_items', 'supplier_payment_allocations', 'supplier_purchase_order_items',
    'supplier_statement_lines', 'webhook_deliveries'
  ];
  t text;
  p text;
  v text;
  secured boolean;
BEGIN
  -- Lock first (see LOCKS above): the check below cannot see an uncommitted policy.
  FOR t IN SELECT name FROM unnest(tables) AS name ORDER BY name LOOP
    EXECUTE format('LOCK TABLE public.%I IN ACCESS EXCLUSIVE MODE', t);
  END LOOP;

  SELECT string_agg(format('%s on %s', pol.polname, c.relname), ', ' ORDER BY c.relname, pol.polname) INTO v
    FROM pg_catalog.pg_policy pol
    JOIN pg_catalog.pg_class c ON c.oid = pol.polrelid
   WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY (tables)
     AND NOT EXISTS (
       SELECT 1 FROM (VALUES
         ('tenant_isolation_via_parent',        '*', 'app_user'),
         ('tenant_isolation_via_parent_select', 'r', 'app_user'),
         ('tenant_isolation_via_parent_insert', 'a', 'app_user'),
         ('tenant_isolation_via_parent_update', 'w', 'app_user'),
         ('tenant_isolation_via_parent_delete', 'd', 'app_user'),
         ('app_service_select',                 'r', 'app_service'),
         ('app_service_insert',                 'a', 'app_service'),
         ('app_service_update',                 'w', 'app_service'),
         ('app_service_delete',                 'd', 'app_service'),
         ('system_curve_points_read',           'r', 'app_user')
       ) AS own(name, cmd, role_name)
        WHERE pol.polname = own.name AND pol.polcmd = own.cmd::"char" AND pol.polpermissive
          AND pol.polroles = ARRAY[own.role_name::regrole::oid]
          AND (own.name <> 'system_curve_points_read' OR c.relname = 'loan_rate_points'));
  IF v IS NOT NULL THEN
    RAISE EXCEPTION '1069 rollback: policies 1069 did not create: %', v;
  END IF;

  -- 1069 creates this one on loan_rate_points only.
  DROP POLICY IF EXISTS system_curve_points_read ON public.loan_rate_points;

  FOREACH t IN ARRAY tables LOOP
    -- Asked before the drops. Without a tenant policy, 1069 did not turn this table's row security on.
    secured := EXISTS (
      SELECT 1 FROM pg_catalog.pg_policy
       WHERE polrelid = format('public.%I', t)::regclass
         AND polname IN ('tenant_isolation_via_parent', 'tenant_isolation_via_parent_select', 'tenant_isolation_via_parent_insert',
                         'tenant_isolation_via_parent_update', 'tenant_isolation_via_parent_delete'));
    CONTINUE WHEN NOT secured;
    FOREACH p IN ARRAY ARRAY[
      'tenant_isolation_via_parent', 'tenant_isolation_via_parent_select', 'tenant_isolation_via_parent_insert', 'tenant_isolation_via_parent_update',
      'tenant_isolation_via_parent_delete',
      'app_service_select', 'app_service_insert', 'app_service_update', 'app_service_delete'
    ] LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', p, t);
    END LOOP;
    EXECUTE format('ALTER TABLE public.%I NO FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE public.%I DISABLE ROW LEVEL SECURITY', t);
  END LOOP;
END $$;

-- Only the indexes 1069 built, told by the comment it puts on them. One that was there before, under any name, stays.
DO $$
DECLARE
  i text;
BEGIN
  FOREACH i IN ARRAY ARRAY['idx_customer_invoice_items_invoice', 'idx_customer_quote_lines_quote',
                           'idx_customer_sales_order_items_order'] LOOP
    IF obj_description(to_regclass('public.' || i), 'pg_class') = 'built by migration 1069' THEN
      EXECUTE format('DROP INDEX public.%I', i);
    END IF;
  END LOOP;
END $$;

DROP FUNCTION IF EXISTS public.loan_system_rate_curve_ids();
DELETE FROM public.app_definer_reviews WHERE signature = 'loan_system_rate_curve_ids()';
