-- 1069: row security on 28 tenant child tables that have no company_id of their own.
--
-- Tier 2 audit, 2026-12-23. app_user could read and write every company's rows in these tables: the only barrier was
-- the SQL the application writes. This puts each one under ENABLE + FORCE with one app_user policy that takes the
-- tenant from the parent row, as 497 does (tenant_isolation_via_parent, FOR ALL):
--   USING       the parent's company is one the session's user is a member of;
--   WITH CHECK  the parent's company is the active company (app.current_company_id()).
-- Every parent is itself under ENABLE + FORCE with an app_user policy (asserted below), and that policy also applies to
-- the subqueries here, so a forged active company alone satisfies no WITH CHECK (497's "second barrier").
--
-- COST. The policy is one primary-key probe of the parent per row the query reads. That is cheap when the query reaches
-- the child through its fk index, and three live tables had none: this adds it to customer_invoice_items (invoice_id),
-- customer_quote_lines (quote_id) and customer_sales_order_items (sales_order_id). Without it even a one-invoice read
-- scans the table, the planner prices a probe for every row, and that turns JIT on (~340 ms at 200,000 lines, against
-- ~0.5 ms with the index). An unfiltered scan of a whole large table still pays the JIT cost.
-- 1011's `fk IN (SELECT ...)` avoids JIT but hashes every parent of every company the user belongs to on each statement:
-- the ledger trigger reads and updates gl_account_balances once per journal line, and 200 lines took 1,480 ms (20
-- companies, 6,000 accounts) against 34 ms for EXISTS.
--
-- PARENTS THAT WERE A CHOICE
--   gl_account_balances            gl_accounts (the trigger that writes the row works per account), not fiscal_periods.
--   *_payment_allocations,         the payment, whose FK cascades to the row, not the invoice.
--   payment_allocations
--   payroll_loan_payments          payroll_loans: loan_id is NOT NULL; run_id and schedule_row_id are nullable.
--   project_expenses               projects: project_id is NOT NULL; task_id is nullable.
--   analytics_events               analytics_websites, like analytics_sessions: website_id is NOT NULL on both. A website
--                                  with no company (IsaFlow's own) is now hidden from app_user; its readers are the admin
--                                  pages (platform_admin) and its writers the public tracker (app_service).
--   document_links                 procurement_documents, which has no company_id: USING reads it through its own policy
--                                  (497, 1021), and WITH CHECK repeats that policy's seven entity types.
--   loan_rate_points               loan_rate_curves. The points of a SYSTEM curve (is_system, no company) stay readable
--                                  through a second, SELECT-only policy. loan_rate_curves' own policy hides system curves
--                                  from app_user, so that policy asks the definer loan_system_rate_curve_ids(). app_user
--                                  can no longer write a system curve's points.
--
-- LEFT OUT: leave_balances. employee_id pointed at `employees`, which 384 dropped (CASCADE took the FK with it). No live
--   table owns the ids: none of dev's 120 rows matches payroll_employees. leave_applications carries the same ids with a
--   company_id, but it has no FK either, so a company could claim another's balances by writing an application for the
--   same id. No application code reads or writes the table.
--
-- Who is affected: only sessions in role app_user. The service pool (app_service) does NOT bypass RLS, so its USING (true)
-- mirrors are created by app_service_sync_policies() in this same transaction. postgres, migration_admin and
-- platform_admin bypass RLS.
--
-- Idempotent. Runs as the non-superuser owner, postgres. Rollback: scripts/rollback/1069_child_table_parent_join_rls.sql.

-- ALTER TABLE takes ACCESS EXCLUSIVE on 28 live tables: give up rather than queue the application behind it.
SET LOCAL lock_timeout = '5s';

-- ── system rate curves ───────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.loan_system_rate_curve_ids()
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT c.id FROM public.loan_rate_curves c WHERE c.is_system AND c.company_id IS NULL
$$;
ALTER FUNCTION public.loan_system_rate_curve_ids() OWNER TO migration_admin;
REVOKE ALL ON FUNCTION public.loan_system_rate_curve_ids() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.loan_system_rate_curve_ids() TO app_user;

INSERT INTO public.app_definer_reviews (signature, writes, body_md5)
VALUES ('loan_system_rate_curve_ids()',
        'nothing; returns the ids of the shared system rate curves (is_system, no company), for the loan_rate_points read policy',
        public.app_definer_hash('public.loan_system_rate_curve_ids()'::regprocedure))
ON CONFLICT (signature) DO UPDATE SET writes = EXCLUDED.writes, body_md5 = EXCLUDED.body_md5;

-- ── the missing parent-key indexes (see COST) ────────────────────────────────

CREATE INDEX IF NOT EXISTS idx_customer_invoice_items_invoice ON public.customer_invoice_items (invoice_id);
CREATE INDEX IF NOT EXISTS idx_customer_quote_lines_quote ON public.customer_quote_lines (quote_id);
CREATE INDEX IF NOT EXISTS idx_customer_sales_order_items_order ON public.customer_sales_order_items (sales_order_id);

-- ── the 27 tables whose parent carries company_id ────────────────────────────

DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('account_reporting_group_members', 'group_id',            'account_reporting_groups'),
    ('analytics_events',                'website_id',          'analytics_websites'),
    ('analytics_sessions',              'website_id',          'analytics_websites'),
    ('asset_depreciation_schedule',     'asset_id',            'assets'),
    ('asset_disposals',                 'asset_id',            'assets'),
    ('bank_feed_sync_log',              'connection_id',       'bank_feed_connections'),
    ('customer_invoice_items',          'invoice_id',          'customer_invoices'),
    ('customer_payment_allocations',    'payment_id',          'customer_payments'),
    ('customer_quote_lines',            'quote_id',            'customer_quotes'),
    ('customer_sales_order_items',      'sales_order_id',      'customer_sales_orders'),
    ('delivery_note_lines',             'delivery_note_id',    'delivery_notes'),
    ('gl_account_balances',             'gl_account_id',       'gl_accounts'),
    ('loan_rate_points',                'curve_id',            'loan_rate_curves'),
    ('loan_schedule_rows',              'run_id',              'loan_schedule_runs'),
    ('pay_package_components',          'package_id',          'pay_packages'),
    ('payment_allocations',             'payment_id',          'supplier_payments'),
    ('payroll_employee_components',     'employee_id',         'payroll_employees'),
    ('payroll_loan_payments',           'loan_id',             'payroll_loans'),
    ('payroll_loan_schedule',           'loan_id',             'payroll_loans'),
    ('po_items',                        'purchase_order_id',   'purchase_orders'),
    ('project_expenses',                'project_id',          'projects'),
    ('project_tasks',                   'project_id',          'projects'),
    ('supplier_invoice_items',          'supplier_invoice_id', 'supplier_invoices'),
    ('supplier_payment_allocations',    'payment_id',          'supplier_payments'),
    ('supplier_purchase_order_items',   'purchase_order_id',   'supplier_purchase_orders'),
    ('supplier_statement_lines',        'reconciliation_id',   'supplier_statement_reconciliations'),
    ('webhook_deliveries',              'webhook_id',          'webhook_endpoints')
  ) AS v(child, fk, parent) LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', r.child);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', r.child);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation_via_parent ON public.%I', r.child);
    EXECUTE format($policy$
      CREATE POLICY tenant_isolation_via_parent ON public.%1$I
        FOR ALL TO app_user
        USING (EXISTS (
          SELECT 1 FROM public.%3$I p
           WHERE p.id = %1$I.%2$I
             AND p.company_id IN (SELECT company_id FROM public.company_users WHERE user_id = auth.uid())
        ))
        WITH CHECK (EXISTS (
          SELECT 1 FROM public.%3$I p
           WHERE p.id = %1$I.%2$I AND p.company_id = app.current_company_id()
        ))
    $policy$, r.child, r.fk, r.parent);
  END LOOP;
END $$;

DROP POLICY IF EXISTS system_curve_points_read ON public.loan_rate_points;
CREATE POLICY system_curve_points_read ON public.loan_rate_points
  FOR SELECT TO app_user
  USING (curve_id IN (SELECT public.loan_system_rate_curve_ids()));

-- ── document_links ───────────────────────────────────────────────────────────

ALTER TABLE public.document_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.document_links FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_via_parent ON public.document_links;
CREATE POLICY tenant_isolation_via_parent ON public.document_links
  FOR ALL TO app_user
  USING (EXISTS (SELECT 1 FROM public.procurement_documents d WHERE d.id = document_links.document_id))
  WITH CHECK (EXISTS (
    SELECT 1 FROM public.procurement_documents d
     WHERE d.id = document_links.document_id
       AND CASE
         WHEN d.entity_type = 'supplier_invoice' THEN EXISTS (
           SELECT 1 FROM public.supplier_invoices p WHERE p.id = d.entity_id AND p.company_id = app.current_company_id())
         WHEN d.entity_type = 'customer_invoice' THEN EXISTS (
           SELECT 1 FROM public.customer_invoices p WHERE p.id = d.entity_id AND p.company_id = app.current_company_id())
         WHEN d.entity_type = 'supplier_payment' THEN EXISTS (
           SELECT 1 FROM public.supplier_payments p WHERE p.id = d.entity_id AND p.company_id = app.current_company_id())
         WHEN d.entity_type = 'customer_payment' THEN EXISTS (
           SELECT 1 FROM public.customer_payments p WHERE p.id = d.entity_id AND p.company_id = app.current_company_id())
         WHEN d.entity_type = 'credit_note' THEN EXISTS (
           SELECT 1 FROM public.credit_notes p WHERE p.id = d.entity_id AND p.company_id = app.current_company_id())
         WHEN d.entity_type = 'purchase_order' THEN EXISTS (
           SELECT 1 FROM public.purchase_orders p WHERE p.id = d.entity_id AND p.company_id = app.current_company_id())
         WHEN d.entity_type IN ('goods_received', 'goods_receipt_note') THEN EXISTS (
           SELECT 1 FROM public.goods_received_notes p WHERE p.id = d.entity_id AND p.company_id = app.current_company_id())
         ELSE false
       END
  ));

-- ── the service pool's mirrors, in this transaction ──────────────────────────

SELECT public.app_service_sync_policies();

-- ── the halt ─────────────────────────────────────────────────────────────────
-- A policy is only as strong as its parent's row security, and a stray permissive policy beside it would OR it away.
-- pg_depend names every table a policy sits on or reads.

DO $$
DECLARE
  v text;
BEGIN
  WITH mine AS (
    SELECT pol.oid, pol.polrelid FROM pg_catalog.pg_policy pol
     WHERE pol.polname = 'tenant_isolation_via_parent' AND pol.polrelid = ANY (ARRAY[
      'public.account_reporting_group_members', 'public.analytics_events', 'public.analytics_sessions',
      'public.asset_depreciation_schedule', 'public.asset_disposals', 'public.bank_feed_sync_log',
      'public.customer_invoice_items', 'public.customer_payment_allocations', 'public.customer_quote_lines',
      'public.customer_sales_order_items', 'public.delivery_note_lines', 'public.document_links',
      'public.gl_account_balances', 'public.loan_rate_points', 'public.loan_schedule_rows',
      'public.pay_package_components', 'public.payment_allocations', 'public.payroll_employee_components',
      'public.payroll_loan_payments', 'public.payroll_loan_schedule', 'public.po_items', 'public.project_expenses',
      'public.project_tasks', 'public.supplier_invoice_items', 'public.supplier_payment_allocations',
      'public.supplier_purchase_order_items', 'public.supplier_statement_lines', 'public.webhook_deliveries'
     ]::regclass[])
  )
  SELECT string_agg(x.problem, '; ') INTO v FROM (
    SELECT format('%s policies, expected 28', count(*)) AS problem FROM mine HAVING count(*) <> 28
    UNION
    SELECT format('%s is not under ENABLE + FORCE row security', c.relname)
      FROM mine
      JOIN pg_catalog.pg_depend d ON d.classid = 'pg_policy'::regclass AND d.objid = mine.oid
                                 AND d.refclassid = 'pg_class'::regclass
      JOIN pg_catalog.pg_class c ON c.oid = d.refobjid AND c.relkind = 'r'
     WHERE NOT (c.relrowsecurity AND c.relforcerowsecurity)
    UNION
    SELECT format('unexpected policy %s on %s', p.polname, p.polrelid::regclass)
      FROM mine JOIN pg_catalog.pg_policy p ON p.polrelid = mine.polrelid
     WHERE p.polname NOT IN ('tenant_isolation_via_parent', 'system_curve_points_read')
       AND p.polroles && ARRAY[0::oid, 'app_user'::regrole::oid]
  ) x;
  IF v IS NOT NULL THEN
    RAISE EXCEPTION '1069: %', v;
  END IF;
END $$;
