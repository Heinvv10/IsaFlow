/**
 * Two tenants, with a parent row and child rows in every table migration 1069 puts under row security.
 * Everything is written on one client inside the caller's transaction, which the caller rolls back.
 *
 * Seeding runs with session_replication_role = 'replica' (no triggers, no foreign keys): the policies are what is under
 * test, and they apply in that mode. The columns a row does not need for a policy hold any valid value.
 */
import type { PoolClient } from 'pg';

type Row = Record<string, unknown>;
export interface Tenant { company: string; user: string; parent: Record<string, string> }
export interface Child { table: string; fk: string; parent: string; row: (n: number) => Row }

const id = () => crypto.randomUUID();
const day = (n: number) => `2026-01-${String(n).padStart(2, '0')}`;
const D = '2026-01-01';

/** Every table of 1069, the column its policy reads, and that column's parent. `n` keeps unique keys apart. */
export const CHILDREN: Child[] = [
  { table: 'account_reporting_group_members', fk: 'group_id', parent: 'account_reporting_groups', row: () => ({ gl_account_id: id() }) },
  { table: 'analytics_events', fk: 'website_id', parent: 'analytics_websites', row: () => ({ session_id: id(), url_path: '/' }) },
  { table: 'analytics_sessions', fk: 'website_id', parent: 'analytics_websites', row: () => ({ session_hash: id(), visitor_hash: 'v' }) },
  { table: 'asset_depreciation_schedule', fk: 'asset_id', parent: 'assets',
    row: (n) => ({ period_date: day(n), depreciation_method: 'straight_line', amount: 1, accumulated_total: 1, book_value_after: 1 }) },
  { table: 'asset_disposals', fk: 'asset_id', parent: 'assets',
    row: () => ({ disposal_date: D, disposal_method: 'sale', book_value_at_disposal: 1, gain_loss: 0 }) },
  { table: 'bank_feed_sync_log', fk: 'connection_id', parent: 'bank_feed_connections', row: () => ({}) },
  { table: 'customer_invoice_items', fk: 'invoice_id', parent: 'customer_invoices', row: () => ({ description: 'x', unit_price: 1, amount: 1 }) },
  { table: 'customer_payment_allocations', fk: 'payment_id', parent: 'customer_payments', row: () => ({ invoice_id: id(), amount_allocated: 1 }) },
  { table: 'customer_quote_lines', fk: 'quote_id', parent: 'customer_quotes', row: () => ({ description: 'x', unit_price: 1, amount: 1 }) },
  { table: 'customer_sales_order_items', fk: 'sales_order_id', parent: 'customer_sales_orders', row: () => ({ description: 'x' }) },
  { table: 'delivery_note_lines', fk: 'delivery_note_id', parent: 'delivery_notes', row: () => ({ description: 'x' }) },
  { table: 'document_links', fk: 'document_id', parent: 'procurement_documents', row: () => ({ linked_entity_type: 'purchase_order', linked_entity_id: id() }) },
  { table: 'gl_account_balances', fk: 'gl_account_id', parent: 'gl_accounts', row: () => ({ fiscal_period_id: id() }) },
  { table: 'loan_rate_points', fk: 'curve_id', parent: 'loan_rate_curves', row: (n) => ({ effective_date: day(n), rate: 0.1 }) },
  { table: 'loan_schedule_rows', fk: 'run_id', parent: 'loan_schedule_runs', row: (n) => ({ period: n, date: day(n) }) },
  { table: 'pay_package_components', fk: 'package_id', parent: 'pay_packages', row: () => ({ component_id: id(), amount: 1 }) },
  { table: 'payment_allocations', fk: 'payment_id', parent: 'supplier_payments', row: () => ({ invoice_id: id(), amount_allocated: 1 }) },
  { table: 'payroll_employee_components', fk: 'employee_id', parent: 'payroll_employees',
    row: (n) => ({ component_id: id(), amount: 1, effective_from: day(n) }) },
  { table: 'payroll_loan_payments', fk: 'loan_id', parent: 'payroll_loans',
    row: (n) => ({ period_year: 2026, period_month: n, opening_balance: 1, principal_paid: 1, closing_balance: 0 }) },
  { table: 'payroll_loan_schedule', fk: 'loan_id', parent: 'payroll_loans',
    row: (n) => ({ sequence: n, due_period_year: 2026, due_period_month: n, opening_balance: 1, principal: 1, installment: 1, closing_balance: 0 }) },
  { table: 'po_items', fk: 'purchase_order_id', parent: 'purchase_orders', row: () => ({ description: 'x', quantity: 1, unit_price: 1, line_total: 1 }) },
  { table: 'project_expenses', fk: 'project_id', parent: 'projects', row: () => ({ expense_date: D, description: 'x', amount: 1 }) },
  { table: 'project_tasks', fk: 'project_id', parent: 'projects', row: () => ({ name: 'x' }) },
  { table: 'supplier_invoice_items', fk: 'supplier_invoice_id', parent: 'supplier_invoices', row: () => ({ description: 'x' }) },
  { table: 'supplier_payment_allocations', fk: 'payment_id', parent: 'supplier_payments', row: () => ({ invoice_id: id(), amount_allocated: 1 }) },
  { table: 'supplier_purchase_order_items', fk: 'purchase_order_id', parent: 'supplier_purchase_orders', row: () => ({ description: 'x' }) },
  { table: 'supplier_statement_lines', fk: 'reconciliation_id', parent: 'supplier_statement_reconciliations', row: () => ({}) },
  { table: 'webhook_deliveries', fk: 'webhook_id', parent: 'webhook_endpoints', row: () => ({ event: 'e', payload: '{}' }) },
];

/** In order: a goods received note names its company's purchase order (an ENABLE ALWAYS trigger, so replica mode does not skip it). */
const PARENTS: Record<string, (made: Tenant['parent']) => Row> = {
  account_reporting_groups: () => ({ name: 'G', report_type: 'both' }),
  analytics_websites: () => ({ name: 'W', tracking_id: id(), category: 'app' }),
  assets: () => ({ asset_number: id(), name: 'A', purchase_date: D, purchase_price: 1, useful_life_years: 1 }),
  bank_feed_connections: () => ({ bank_account_id: id() }),
  credit_notes: () => ({ type: 'customer', credit_date: D, created_by: id() }),
  customer_invoices: () => ({ invoice_number: 'I1', customer_id: id(), created_by: id() }),
  customer_payments: () => ({ client_id: id(), payment_date: D, total_amount: 1, created_by: id() }),
  customer_quotes: () => ({ quote_number: 'Q1' }),
  customer_sales_orders: () => ({ order_number: 'S1', customer_id: id() }),
  delivery_notes: () => ({ customer_id: id(), delivery_note_number: 'D1' }),
  gl_accounts: () => ({ account_code: '1000', account_name: 'A', account_type: 'asset', normal_balance: 'debit' }),
  loan_rate_curves: () => ({ name: 'C' }),
  loan_schedule_runs: () => ({ loan_id: id(), engine_version: '1', inputs_hash: 'h' }),
  pay_packages: () => ({ code: 'P1', name: 'P' }),
  payroll_employees: () => ({ employee_number: 'E1', first_name: 'A', last_name: 'B', start_date: D }),
  payroll_loans: () => ({
    employee_id: id(), loan_number: 'L1', description: 'x', principal: 1, term_months: 1, method: 'interest_free', start_date: D,
    first_deduction_period_year: 2026, first_deduction_period_month: 1, outstanding_balance: 1,
  }),
  projects: () => ({ project_number: 'J1', name: 'J' }),
  purchase_orders: () => ({ po_number: id(), supplier_id: id() }),
  goods_received_notes: (made) => ({ grn_number: 'N1', purchase_order_id: made.purchase_orders, received_by: 'x' }),
  supplier_invoices: () => ({ invoice_number: 'B1', supplier_id: id(), invoice_date: D, created_by: id() }),
  supplier_payments: () => ({ supplier_id: id(), payment_date: D, total_amount: 1, created_by: id() }),
  supplier_purchase_orders: () => ({ order_number: 'O1', supplier_id: id() }),
  supplier_statement_reconciliations: () => ({
    supplier_id: id(), source_document_id: id(), statement_date: D, supplier_balance: 1, isaflow_balance: 1, variance: 0,
  }),
  webhook_endpoints: () => ({ name: 'H', url: 'https://example.invalid' }),
};

export const insert = (c: PoolClient, table: string, row: Row) => {
  const cols = Object.keys(row);
  return c.query(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`, Object.values(row));
};
export const childRow = (ch: Child, parentId: string, n: number): Row => ({ [ch.fk]: parentId, ...ch.row(n) });

/** A company, its one member and one row in every parent table. */
export async function seedTenant(c: PoolClient): Promise<Tenant> {
  const t: Tenant = { company: id(), user: id(), parent: {} };
  await insert(c, 'companies', { id: t.company, name: `RLS1069 ${t.company}` });
  await insert(c, 'users', { id: t.user, email: `${t.user}@example.invalid` });
  await insert(c, 'company_users', { company_id: t.company, user_id: t.user, role: 'admin' });
  for (const [table, row] of Object.entries(PARENTS)) {
    t.parent[table] = id();
    await insert(c, table, { id: t.parent[table], company_id: t.company, ...row(t.parent) });
  }
  t.parent.procurement_documents = await seedDocument(c, 'supplier_invoice', t.parent.supplier_invoices!);
  return t;
}

export async function seedDocument(c: PoolClient, entityType: string, entityId: string): Promise<string> {
  const doc = id();
  await insert(c, 'procurement_documents', { id: doc, entity_type: entityType, entity_id: entityId });
  return doc;
}

/**
 * The parents whose company_id may be NULL. A goods received note's may too, but its ENABLE ALWAYS trigger refuses one, and
 * a document has no company_id: it takes the company of what it is filed on, here a company-less purchase order.
 */
export const COMPANYLESS_PARENTS = ['analytics_websites', 'assets', 'bank_feed_connections', 'loan_rate_curves', 'projects', 'purchase_orders'];

/** One row without a company in each of those parents (the curve is a system curve), and a document on the order. */
export async function seedCompanyless(c: PoolClient): Promise<Tenant['parent']> {
  const parent: Tenant['parent'] = {};
  for (const table of COMPANYLESS_PARENTS) {
    parent[table] = id();
    const own = table === 'loan_rate_curves' ? { name: `System ${parent[table]}`, is_system: true } : PARENTS[table]!(parent);
    await insert(c, table, { id: parent[table], company_id: null, ...own });
  }
  parent.procurement_documents = await seedDocument(c, 'purchase_order', parent.purchase_orders!);
  return parent;
}

/** The `table.fk` of each given child with no usable index led by its parent key: valid, not partial, btree, as 1069 judges it. */
export async function withoutParentKeyIndex(c: PoolClient, children: readonly Child[]): Promise<string[]> {
  const r = await c.query(`SELECT i.indrelid::regclass::text || '.' || a.attname AS col FROM pg_index i
    JOIN pg_class ic ON ic.oid = i.indexrelid
    JOIN pg_am am ON am.oid = ic.relam
    JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
    WHERE am.amname = 'btree' AND i.indisvalid AND i.indpred IS NULL`);
  const indexed = r.rows.map((x) => x.col as string);
  return children.map((ch) => `${ch.table}.${ch.fk}`).filter((col) => !indexed.includes(col));
}
