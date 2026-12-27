-- 1069: row security on 28 tenant child tables that have no company_id of their own.
--
-- Tier 2 audit, 2026-12-23. app_user could read and write every company's rows in these tables: the only barrier was
-- the SQL the application writes. This puts each one under ENABLE + FORCE with app_user policies that take the tenant
-- from the parent row, one per command as 1011 does (tenant_isolation_via_parent_select, _insert, _update, _delete):
--   select  USING                 the parent's company is one the session's user is a member of;
--   insert  WITH CHECK            the parent's company is the ACTIVE company (app.current_company_id());
--   update  USING and WITH CHECK  the same: neither the old parent nor the new one may be another company's;
--   delete  USING                 the same.
-- 497's single FOR ALL policy is not enough for a user of two companies: PostgreSQL judges a DELETE, and the old row of
-- an UPDATE, by USING alone, so with A active they could delete B's rows or move them to A.
-- Every parent is itself under ENABLE + FORCE with an app_user policy (asserted below), and that policy also applies to
-- the subqueries here, so a forged active company alone satisfies no write policy (497's "second barrier").
--
-- COST. A read is one primary-key probe of the parent per row the query reads. That is cheap when the query reaches the
-- child through its fk index, and three live tables have none on dev: this adds it, where missing, to
-- customer_invoice_items (invoice_id), customer_quote_lines (quote_id) and customer_sales_order_items (sales_order_id).
-- Without it even a one-invoice read scans the table, the planner prices a probe for every row, and that turns JIT on
-- (~340 ms at 200,000 lines, against ~0.5 ms with the index). An unfiltered scan of a whole large table still pays the JIT cost.
-- An UPDATE or DELETE with a WHERE must pass the select policy as well as its own, so it makes one more probe per row than
-- under a FOR ALL policy. Its rows are still found through the fk index: changing or deleting one invoice's 10 lines
-- among 200,000 takes about 1 ms, and 200 upserts of gl_account_balances 25-40 ms (23-32 ms under FOR ALL).
-- 1011's `fk IN (SELECT ...)` avoids JIT but hashes every parent of every company the user belongs to on each statement:
-- the ledger trigger reads and updates gl_account_balances once per journal line, and 200 lines took 1,480 ms (20
-- companies, 6,000 accounts) against 34 ms for EXISTS.
--
-- LOCK HOLD. All 28 tables are locked ACCESS EXCLUSIVE, in name order, before anything on them is read or changed, the
-- indexes included, so reads and writes of each wait from then until this file commits. CONCURRENTLY is not available: the runner (applyOne in scripts/lib/migrationFiles.ts) wraps each
-- file in BEGIN/COMMIT, PostgreSQL refuses CREATE INDEX CONCURRENTLY inside a transaction, and the runner has no other mode.
-- Measured on a throwaway PostgreSQL 16 (fsync on, busy machine, file cache warm), five runs per size through applyOne,
-- with other sessions writing and reading in a loop:
--   invoice items / quote lines / order items   invoice_id index   whole file    longest blocked write   longest blocked read
--   13,288 / 2,119 / 202 (dev's counts)         7-19 ms            112-199 ms    200 ms                  149 ms
--   200,000 / 2,119 / 202                       46-127 ms          160-240 ms    242 ms                  123 ms
--   200,000 / 200,000 / 200,000                 52-168 ms          266-448 ms    447 ms                  161 ms
-- Most of the hold at dev's size is the policy DDL, whose ACCESS EXCLUSIVE locks block reads too, so building the indexes
-- elsewhere would not remove it. These figures exclude time spent waiting for a lock another session holds: each wait is
-- capped by the 5 s lock_timeout below, and the locks already taken stay held during it.
-- The figures also predate locking all 28 tables first (and building the indexes under those locks), so reads of each now
-- wait from that point to commit.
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
--   document_links                 procurement_documents, which has no company_id: the select policy reads it through its own
--                                  policy (497, 1021), and the write policies repeat that policy's entity types.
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
-- mirrors are synced on these 28 tables, and no other, in this same transaction. postgres, migration_admin and
-- platform_admin bypass RLS.
--
-- STARTING STATE. A child table must have no row security (neither ENABLE nor FORCE) and no policy for any role, or
-- already carry this migration's own policies (all four, or the first draft's one) and nothing foreign beside them.
-- A policy is 1069's own only if its name, command, permissiveness and role all match: the draft's is FOR ALL, each of
-- the four is for its own command, all permissive and TO app_user. Beside them only the app_service mirrors and, on
-- loan_rate_points, system_curve_points_read (TO app_user; any command, it is replaced below) are expected. Anything else
-- stops the migration: the rollback does not record what was there, so it could not put it back.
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

-- ── the four policies on each table ──────────────────────────────────────────
-- 27 parents carry company_id. document_links' parent does not: its two predicates are written out below.

DO $$
DECLARE
  r        record;
  v_member text;
  v_active text;
  v_policy text;
BEGIN
  -- Pass 1 locks all 28 tables ACCESS EXCLUSIVE in name order, as the rollback does; pass 2 checks and changes them.
  -- Without the lock the STARTING STATE check could miss a policy that another transaction has not committed yet.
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
    ('webhook_deliveries',              'webhook_id',          'webhook_endpoints'),
    ('document_links',                  'document_id',         'procurement_documents')
  ) AS v(child, fk, parent) CROSS JOIN generate_series(1, 2) AS s(pass) ORDER BY s.pass, v.child LOOP
    IF r.pass = 1 THEN
      EXECUTE format('LOCK TABLE public.%I IN ACCESS EXCLUSIVE MODE', r.child);
      CONTINUE;
    END IF;
    IF r.child = 'document_links' THEN
      v_member := 'EXISTS (SELECT 1 FROM public.procurement_documents d WHERE d.id = document_links.document_id)';
      v_active := $predicate$EXISTS (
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
      )$predicate$;
    ELSE
      v_member := format($predicate$EXISTS (
        SELECT 1 FROM public.%3$I p
         WHERE p.id = %1$I.%2$I
           AND p.company_id IN (SELECT company_id FROM public.company_users WHERE user_id = auth.uid())
      )$predicate$, r.child, r.fk, r.parent);
      v_active := format($predicate$EXISTS (
        SELECT 1 FROM public.%3$I p
         WHERE p.id = %1$I.%2$I AND p.company_id = app.current_company_id()
      )$predicate$, r.child, r.fk, r.parent);
    END IF;

    -- See STARTING STATE. Before this table is touched; the exception undoes the whole transaction.
    IF EXISTS (
      SELECT 1
        FROM pg_catalog.pg_class c
       CROSS JOIN LATERAL (
         SELECT count(*) AS total,
                count(*) FILTER (WHERE own.kind = 'draft') AS draft,
                count(*) FILTER (WHERE own.kind = 'current') AS current,
                count(*) FILTER (WHERE own.kind IS NULL AND NOT (
                  c.oid = 'public.loan_rate_points'::regclass AND p.polname = 'system_curve_points_read'
                  AND p.polpermissive AND p.polroles = ARRAY['app_user'::regrole::oid])) AS foreign_policies
           FROM pg_catalog.pg_policy p
           LEFT JOIN (VALUES
             ('tenant_isolation_via_parent',        '*', 'app_user',    'draft'),
             ('tenant_isolation_via_parent_select', 'r', 'app_user',    'current'),
             ('tenant_isolation_via_parent_insert', 'a', 'app_user',    'current'),
             ('tenant_isolation_via_parent_update', 'w', 'app_user',    'current'),
             ('tenant_isolation_via_parent_delete', 'd', 'app_user',    'current'),
             ('app_service_select',                 'r', 'app_service', 'mirror'),
             ('app_service_insert',                 'a', 'app_service', 'mirror'),
             ('app_service_update',                 'w', 'app_service', 'mirror'),
             ('app_service_delete',                 'd', 'app_service', 'mirror')
           ) AS own(name, cmd, role_name, kind)
             ON p.polname = own.name AND p.polcmd = own.cmd::"char" AND p.polpermissive
            AND p.polroles = ARRAY[own.role_name::regrole::oid]
          WHERE p.polrelid = c.oid
       ) s
       WHERE c.oid = format('public.%I', r.child)::regclass
         AND (c.relrowsecurity OR c.relforcerowsecurity OR s.total > 0)
         AND (s.foreign_policies > 0 OR (s.draft = 0 AND s.current < 4))
    ) THEN
      RAISE EXCEPTION '1069: % already has row security or a policy that 1069 did not create', r.child;
    END IF;

    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', r.child);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', r.child);
    -- The unsuffixed name is this migration's first draft (FOR ALL), in case a test database still has it.
    FOREACH v_policy IN ARRAY ARRAY['tenant_isolation_via_parent', 'tenant_isolation_via_parent_select',
      'tenant_isolation_via_parent_insert', 'tenant_isolation_via_parent_update', 'tenant_isolation_via_parent_delete'] LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', v_policy, r.child);
    END LOOP;
    EXECUTE format('CREATE POLICY tenant_isolation_via_parent_select ON public.%I FOR SELECT TO app_user USING (%s)',
                   r.child, v_member);
    EXECUTE format('CREATE POLICY tenant_isolation_via_parent_insert ON public.%I FOR INSERT TO app_user WITH CHECK (%s)',
                   r.child, v_active);
    EXECUTE format('CREATE POLICY tenant_isolation_via_parent_update ON public.%I FOR UPDATE TO app_user USING (%s) WITH CHECK (%s)',
                   r.child, v_active, v_active);
    EXECUTE format('CREATE POLICY tenant_isolation_via_parent_delete ON public.%I FOR DELETE TO app_user USING (%s)',
                   r.child, v_active);
  END LOOP;
END $$;

DROP POLICY IF EXISTS system_curve_points_read ON public.loan_rate_points;
CREATE POLICY system_curve_points_read ON public.loan_rate_points
  FOR SELECT TO app_user
  USING (curve_id IN (SELECT public.loan_system_rate_curve_ids()));

-- ── the missing parent-key indexes (see COST) ────────────────────────────────

-- After the block above on purpose: it holds ACCESS EXCLUSIVE on all three tables, so CREATE INDEX needs no lock
-- upgrade. Before it, CREATE INDEX's SHARE lock was upgraded later, which deadlocks with a request that had read the table
-- and then writes to it.
-- Each is built only where no usable index (valid, not partial, btree) already leads with the parent key. Migration 311
-- has the same three under other names (idx_cii_invoice_id, idx_cql_quote_id, idx_csoi_sales_order_id): isaflow_dev and
-- the CI baseline record 311 as applied but lack them, and another database may still have them. A second run finds the
-- index the first one built. CREATE INDEX has no IF NOT EXISTS on purpose: an unusable index under one of these names
-- must stop the migration, not pass for the index. The rollback drops only an index built here, never one that was there before.

DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('idx_customer_invoice_items_invoice',   'customer_invoice_items',     'invoice_id'),
    ('idx_customer_quote_lines_quote',       'customer_quote_lines',       'quote_id'),
    ('idx_customer_sales_order_items_order', 'customer_sales_order_items', 'sales_order_id')
  ) AS v(index_name, child, fk) LOOP
    IF NOT EXISTS (
      SELECT 1
        FROM pg_index i
        JOIN pg_class ic ON ic.oid = i.indexrelid
        JOIN pg_am am ON am.oid = ic.relam
        JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
       WHERE i.indrelid = format('public.%I', r.child)::regclass
         AND a.attname = r.fk
         AND am.amname = 'btree'
         AND i.indisvalid
         AND i.indpred IS NULL
    ) THEN
      EXECUTE format('CREATE INDEX %I ON public.%I (%I)', r.index_name, r.child, r.fk);
      -- The rollback drops only an index that carries this comment.
      EXECUTE format('COMMENT ON INDEX public.%I IS %L', r.index_name, 'built by migration 1069');
    END IF;
  END LOOP;
END $$;

-- ── the service pool's mirrors, in this transaction ──────────────────────────

-- What app_service_sync_policies() (915) does, restricted to the 28 tables: it would also create or drop mirrors on any
-- other table that had drifted, which this file's rollback could not put back. app_service_policy_drift() compares what
-- is there with app_service_wanted_policies(): a missing mirror replaces any same-named policy, an extra one is dropped.

DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT * FROM public.app_service_policy_drift() WHERE why IN ('missing', 'extra') AND tbl = ANY (ARRAY[
    'public.account_reporting_group_members', 'public.analytics_events', 'public.analytics_sessions',
    'public.asset_depreciation_schedule', 'public.asset_disposals', 'public.bank_feed_sync_log',
    'public.customer_invoice_items', 'public.customer_payment_allocations', 'public.customer_quote_lines',
    'public.customer_sales_order_items', 'public.delivery_note_lines', 'public.document_links',
    'public.gl_account_balances', 'public.loan_rate_points', 'public.loan_schedule_rows',
    'public.pay_package_components', 'public.payment_allocations', 'public.payroll_employee_components',
    'public.payroll_loan_payments', 'public.payroll_loan_schedule', 'public.po_items', 'public.project_expenses',
    'public.project_tasks', 'public.supplier_invoice_items', 'public.supplier_payment_allocations',
    'public.supplier_purchase_order_items', 'public.supplier_statement_lines', 'public.webhook_deliveries'
  ]::regclass[]) LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON %s', 'app_service_' || r.what, r.tbl);
    CONTINUE WHEN r.why = 'extra';
    EXECUTE format('CREATE POLICY %I ON %s FOR %s TO app_service %s', 'app_service_' || r.what, r.tbl, r.what,
      CASE r.what WHEN 'insert' THEN 'WITH CHECK (true)' WHEN 'update' THEN 'USING (true) WITH CHECK (true)'
                  ELSE 'USING (true)' END);
  END LOOP;
END $$;

-- ── the halt ─────────────────────────────────────────────────────────────────
-- A policy is only as strong as its parent's row security, and a stray permissive policy beside it would OR it away.
-- pg_depend names every table a policy sits on or reads. Each table read must have a permissive app_user SELECT policy
-- with a USING clause (one without it shows no rows), and none that is plainly USING (true). That does not prove what a condition enforces. system_curve_points_read is allowed only on loan_rate_points,
-- for SELECT: under that name anywhere else it stops the migration, for a person to judge, rather than being dropped.
-- A policy applies to app_user when it names PUBLIC, app_user or a role whose privileges app_user inherits ('USAGE', the
-- test row security itself makes; 'MEMBER' would also count a grant WITH INHERIT FALSE, whose policies do not apply).

DO $$
DECLARE
  v text;
BEGIN
  WITH mine AS (
    SELECT pol.oid, pol.polrelid FROM pg_catalog.pg_policy pol
     WHERE (pol.polname, pol.polcmd) IN (('tenant_isolation_via_parent_select', 'r'), ('tenant_isolation_via_parent_insert', 'a'),
                                         ('tenant_isolation_via_parent_update', 'w'), ('tenant_isolation_via_parent_delete', 'd'))
       AND pol.polrelid = ANY (ARRAY[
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
    SELECT format('%s policies, expected 112 (28 tables, 4 commands)', count(*)) AS problem FROM mine HAVING count(*) <> 112
    UNION
    SELECT format('%s is not under ENABLE + FORCE row security', c.relname)
      FROM mine
      JOIN pg_catalog.pg_depend d ON d.classid = 'pg_policy'::regclass AND d.objid = mine.oid
                                 AND d.refclassid = 'pg_class'::regclass
      JOIN pg_catalog.pg_class c ON c.oid = d.refobjid AND c.relkind = 'r'
     WHERE NOT (c.relrowsecurity AND c.relforcerowsecurity)
    UNION
    SELECT format('%s needs app_user SELECT policies with a condition', c.relname)
      FROM mine
      JOIN pg_catalog.pg_depend d ON d.classid = 'pg_policy'::regclass AND d.objid = mine.oid
                                 AND d.refclassid = 'pg_class'::regclass
      JOIN pg_catalog.pg_class c ON c.oid = d.refobjid AND c.relkind = 'r'
     CROSS JOIN LATERAL (
       SELECT count(*) AS n, bool_or(pg_get_expr(p.polqual, p.polrelid) = 'true') AS open
         FROM pg_catalog.pg_policy p
        WHERE p.polrelid = c.oid AND p.polpermissive AND p.polcmd IN ('r', '*') AND p.polqual IS NOT NULL
          AND EXISTS (SELECT 1 FROM unnest(p.polroles) AS ro(role_oid)
                       WHERE ro.role_oid = 0::oid OR pg_has_role('app_user', ro.role_oid, 'USAGE'))
     ) s
     WHERE c.oid NOT IN (SELECT polrelid FROM mine) AND (s.n = 0 OR s.open)
    UNION
    SELECT format('unexpected policy %s on %s', p.polname, p.polrelid::regclass)
      FROM mine JOIN pg_catalog.pg_policy p ON p.polrelid = mine.polrelid
     WHERE p.polname NOT IN ('tenant_isolation_via_parent_select', 'tenant_isolation_via_parent_insert',
                             'tenant_isolation_via_parent_update', 'tenant_isolation_via_parent_delete')
       AND NOT (p.polname = 'system_curve_points_read' AND p.polcmd = 'r'
                AND p.polrelid = 'public.loan_rate_points'::regclass)
       AND EXISTS (SELECT 1 FROM unnest(p.polroles) AS ro(role_oid)
                       WHERE ro.role_oid = 0::oid OR pg_has_role('app_user', ro.role_oid, 'USAGE'))
  ) x;
  IF v IS NOT NULL THEN
    RAISE EXCEPTION '1069: %', v;
  END IF;
END $$;
