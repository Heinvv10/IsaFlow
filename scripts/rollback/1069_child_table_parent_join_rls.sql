-- Rollback of scripts/migrations/sql/1069_child_table_parent_join_rls.sql.
--
-- Drops 1069's policies on exactly its 28 tables, then its one function and the indexes it built. A table left with no
-- policy gets row security disabled and un-forced: app_user can again read and write every company's rows in it. A table
-- with a policy that predates 1069 (1069 accepts one that does not apply to app_user) keeps both row security flags as
-- they are, so that policy stays enforced; FORCE stays on there even if 1069 was what set it. A table that had row
-- security and no policy at all before 1069 cannot be told apart, and is disabled. No data is touched, and no
-- application code depends on the policies, so no code rollback is needed.
--
-- Run as postgres, in one transaction:
--   psql -v ON_ERROR_STOP=1 --single-transaction -f scripts/rollback/1069_child_table_parent_join_rls.sql
-- The schema_migrations row stays, so the next deploy does not re-apply 1069. To re-apply it, delete the row
-- (name = '1069_child_table_parent_join_rls.sql') and run the migrations.

SET LOCAL lock_timeout = '5s';

-- 1069 creates this one on loan_rate_points only. Dropped first: the loop below looks for policies that remain.
DROP POLICY IF EXISTS system_curve_points_read ON public.loan_rate_points;

DO $$
DECLARE
  t text;
  p text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'account_reporting_group_members', 'analytics_events', 'analytics_sessions', 'asset_depreciation_schedule',
    'asset_disposals', 'bank_feed_sync_log', 'customer_invoice_items', 'customer_payment_allocations',
    'customer_quote_lines', 'customer_sales_order_items', 'delivery_note_lines', 'document_links',
    'gl_account_balances', 'loan_rate_points', 'loan_schedule_rows', 'pay_package_components', 'payment_allocations',
    'payroll_employee_components', 'payroll_loan_payments', 'payroll_loan_schedule', 'po_items', 'project_expenses',
    'project_tasks', 'supplier_invoice_items', 'supplier_payment_allocations', 'supplier_purchase_order_items',
    'supplier_statement_lines', 'webhook_deliveries'
  ] LOOP
    FOREACH p IN ARRAY ARRAY[
      'tenant_isolation_via_parent_select', 'tenant_isolation_via_parent_insert', 'tenant_isolation_via_parent_update',
      'tenant_isolation_via_parent_delete',
      'app_service_select', 'app_service_insert', 'app_service_update', 'app_service_delete'
    ] LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', p, t);
    END LOOP;
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid = format('public.%I', t)::regclass) THEN
      EXECUTE format('ALTER TABLE public.%I NO FORCE ROW LEVEL SECURITY', t);
      EXECUTE format('ALTER TABLE public.%I DISABLE ROW LEVEL SECURITY', t);
    END IF;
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
