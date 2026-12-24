/**
 * The shared fixture of the recurring invoice per-line VAT suites (migration 1068; recurring-invoice-line-vat.int.test.ts
 * and recurring-invoice-line-vat-edits.int.test.ts): lineRevenueFixture's two companies (the second NOT registered for
 * VAT, with a revenue account of its own), two users (the template's creator and another editor) members of both, and
 * the reads and writes the suites share. Disposable databases only (the suites skip unless isDisposableDb()).
 */
import { expect } from 'vitest';
import { Pool } from 'pg';
import { sql } from '@/lib/neon';
import { log } from '@/lib/logger';
import recurringInvoices from '../../../pages/api/accounting/recurring-invoices';
import recurringRun from '../../../pages/api/accounting/recurring-invoices-run';
import { dropLineRevenue, seedLineRevenue, type LineRevenueFixture } from './lineRevenueFixture';
import { callRoute, createUser } from '../r035-approval.helpers';

export interface RecurringVatCtx { f: LineRevenueFixture; pool: Pool; tokens: Record<string, string>; user: string; editor: string }
let ctx: RecurringVatCtx | null = null;
const c = (): RecurringVatCtx => { if (!ctx) throw new Error('setupRecurringVat first'); return ctx; };

export const URL = '/api/accounting/recurring-invoices';

/**
 * Seeds the fixture. Each part is recorded the moment it exists (ctx), so a setup that fails partway is cleaned up by
 * teardownRecurringVat as far as it got (no leaked companies, users or Pool), and the SETUP error is what is thrown: a
 * teardown failure on top of it is logged, not substituted. The Pool is ended once (teardown's finally).
 */
export async function setupRecurringVat(): Promise<RecurringVatCtx> {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const tokens: Record<string, string> = {};
  const partial: Partial<RecurringVatCtx> & { pool: Pool; tokens: Record<string, string> } = { pool, tokens };
  ctx = partial as RecurringVatCtx;
  try {
    const f = await seedLineRevenue(process.env.DATABASE_URL!);
    partial.f = f;
    partial.user = await createUser(pool, tokens);
    partial.editor = await createUser(pool, tokens);
    for (const u of [partial.user, partial.editor]) {
      for (const co of [f.fx.companyId, f.other.companyId]) await pool.query('INSERT INTO company_users(company_id, user_id, role) VALUES($1, $2, $3)', [co, u, 'owner']);
    }
    await pool.query("UPDATE companies SET vat_system_type = 'none', vat_period = 'none' WHERE id = $1", [f.other.companyId]);
    // The other company's no-VAT invoice posts its revenue too.
    await pool.query(`INSERT INTO gl_accounts (company_id, account_code, account_name, account_type, account_subtype, normal_balance, is_active, is_system_account)
                      VALUES ($1, '4000', $2, 'revenue', 'default_revenue', 'credit', true, true)`, [f.other.companyId, `Sales ${f.other.tag}`]);
    return partial as RecurringVatCtx;
  } catch (err) {
    // The setup error is the one thrown; a teardown failure on top of it is logged, never put in its place.
    await teardownRecurringVat().catch((teardownErr: unknown) => {
      log.error('recurringLineVatFixture: teardown after a failed setup failed too', { error: teardownErr }, 'test-fixture');
    });
    throw err;
  }
}

/** Removes whatever setupRecurringVat got as far as creating; safe to call twice. */
export async function teardownRecurringVat(): Promise<void> {
  if (!ctx) return;
  const { f, pool, user, editor } = ctx;
  ctx = null;
  try {
    if (f) for (const co of [f.fx.companyId, f.other.companyId]) await sql`DELETE FROM recurring_invoices WHERE company_id = ${co}::UUID`;
    for (const u of [user, editor]) if (u) await pool.query('DELETE FROM company_users WHERE user_id = $1', [u]);
    if (f) await dropLineRevenue(f);
  } finally {
    await pool.end();
  }
}

const fig = 'unit_price::FLOAT8 AS price, amount::FLOAT8 AS amount, tax_amount::FLOAT8 AS tax, tax_rate::FLOAT8 AS rate, vat_type, line_position';
export const invLines = async (id: string) => (await sql.query(
  `SELECT ${fig} FROM customer_invoice_items WHERE invoice_id = $1::UUID ORDER BY line_position NULLS LAST, description`, [id])) as Record<string, unknown>[];
export const invHead = async (id: string) => ((await sql`
  SELECT subtotal::FLOAT8 AS subtotal, tax_amount::FLOAT8 AS tax, total_amount::FLOAT8 AS total, tax_rate::FLOAT8 AS rate,
         amounts_are, status, gl_journal_entry_id
  FROM customer_invoices WHERE id = ${id}::UUID`) as Record<string, unknown>[])[0]!;
export const tmpl = async (id: string) => ((await sql`
  SELECT subtotal::FLOAT8 AS subtotal, tax_amount::FLOAT8 AS tax, total_amount::FLOAT8 AS total, tax_rate::FLOAT8 AS rate,
         amounts_are, line_items, run_count, next_run_date::TEXT AS next_run
  FROM recurring_invoices WHERE id = ${id}::UUID`) as Record<string, unknown>[])[0]!;
/**
 * A LEGACY row as one from before 1068 can hold it: a stray key a caller sent (vatType) in its line JSON. The 1068
 * trigger refuses a NEW such row, so it is planted with that trigger disabled inside this one transaction only (it is
 * re-enabled before COMMIT; nothing outside this transaction sees it disabled). The migration is not changed.
 */
export async function plantHistoricalLegacy(lines: unknown[], head: { subtotal: number; rate: number; tax: number; total: number }): Promise<string> {
  const { f, pool } = c();
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query('ALTER TABLE recurring_invoices DISABLE TRIGGER trg_recurring_invoices_line_edit_version');
    const { rows } = await db.query(`INSERT INTO recurring_invoices (company_id, template_name, client_id, frequency, next_run_date,
        line_items, subtotal, tax_rate, tax_amount, total_amount, created_by)
      VALUES ($1, 'Legacy', $2, 'monthly', CURRENT_DATE - 1, $3::JSONB, $4, $5, $6, $7, $8) RETURNING id`,
      [f.fx.companyId, f.fx.customerId, JSON.stringify(lines), head.subtotal, head.rate, head.tax, head.total, f.fx.userId]);
    await db.query('ALTER TABLE recurring_invoices ENABLE ALWAYS TRIGGER trg_recurring_invoices_line_edit_version');
    await db.query('COMMIT');
    return String((rows[0] as { id: string }).id);
  } catch (err) {
    await db.query('ROLLBACK');
    throw err;
  } finally {
    db.release();
  }
}

/** A PUT body as the current edit page sends it: with the template's version (recurringInvoiceEditBasis), unless it names one. */
export async function versioned(b: unknown): Promise<unknown> {
  if (typeof b !== 'object' || b === null || 'version' in b) return b;
  const rows = (await sql`SELECT version FROM recurring_invoices WHERE id::TEXT = ${String((b as { id?: unknown }).id ?? '')}`) as { version: number }[];
  return { ...b, version: rows[0] ? Number(rows[0].version) : 1 };
}
export const lineText = async (id: string) => String(((await sql`SELECT line_items::TEXT AS t FROM recurring_invoices WHERE id = ${id}::UUID`) as { t: string }[])[0]!.t);
export const authors = async (id: string) => ((await sql`SELECT content_authors::TEXT[] AS a FROM recurring_invoices WHERE id = ${id}::UUID`) as { a: string[] }[])[0]!.a;
export const pick = (rows: Record<string, unknown>[]) => rows.map((r) => [r.vat_type, r.price, r.amount, r.tax, r.rate]);
export const due = (id: string) => sql`UPDATE recurring_invoices SET next_run_date = CURRENT_DATE - 1 WHERE id = ${id}::UUID`;
export const invoiceCount = async (co: string) => Number(((await sql`SELECT COUNT(*) AS n FROM customer_invoices WHERE company_id = ${co}::UUID`) as { n: string }[])[0]!.n);
export const body = (r: { state: { body: unknown } }) => r.state.body as { data?: { id?: string; generated?: number; errors?: string[] }; error?: { details?: { code?: string } } };

/** A template created through POST as the creator; the route must answer 200. */
export async function create(companyId: string, customerId: string, payload: Record<string, unknown>): Promise<string> {
  const r = await callRoute(recurringInvoices, c().tokens[c().user]!, companyId, 'POST', {
    templateName: `VAT ${crypto.randomUUID().slice(0, 6)}`, clientId: customerId, frequency: 'monthly', nextRunDate: '2026-12-01', ...payload,
  }, URL);
  expect(r.state.statusCode, JSON.stringify(r.state.body)).toBe(200);
  return String(body(r).data!.id);
}
export const runRoute = (companyId: string, id: string) =>
  callRoute(recurringRun, c().tokens[c().user]!, companyId, 'POST', { recurring_invoice_id: id }, '/api/accounting/recurring-invoices-run');
/** A LEGACY template (amounts_are NULL), due, planted as the pre-1068 code wrote it. */
export async function plantLegacy(lines: unknown[], head: { subtotal: number; rate: number; tax: number; total: number }): Promise<string> {
  const { f } = c();
  return ((await sql`
    INSERT INTO recurring_invoices (company_id, template_name, client_id, frequency, next_run_date,
                                    line_items, subtotal, tax_rate, tax_amount, total_amount, created_by)
    VALUES (${f.fx.companyId}::UUID, 'Legacy', ${f.fx.customerId}::UUID, 'monthly', CURRENT_DATE - 1,
            ${JSON.stringify(lines)}::JSONB, ${head.subtotal}, ${head.rate}, ${head.tax}, ${head.total}, ${f.fx.userId})
    RETURNING id`) as { id: string }[])[0]!.id;
}
