/**
 * Per-line VAT on recurring invoice templates (migration 1068) against real PostgreSQL:
 * - the migration: a legacy-shaped row (no amounts_are, whatever its JSON) is stored as before; a typed line without its
 *   VAT, or with a type the ledger does not know, is refused;
 * - a TYPED template created through the route mints a typed invoice (each line's type, VAT and NET, amounts_are) that
 *   posts DR AR total / CR revenue net per type / CR VAT output = the lines' VAT (exempt and zero-rated carry none);
 *   Including 3 x R10 = R30.00;
 * - a LEGACY template (amounts_are NULL, one header rate) mints exactly what the run wrote before 1068: untyped lines at
 *   the header rate, amount = quantity x price per line, the header from them, NULL amounts_are, the legacy journal;
 * - the old POST shape (header taxRate 15) still creates a template, typed standard; taxRate 14 is a 400 with its code;
 * - an unchanged PUT keeps a template's 14% figures; its run charges the invoice date's 15% (exclusive keeps the net);
 * - VAT registration changed since saving: a typed standard template of a company no longer registered, and a no-VAT
 *   template of a company now registered, are refused by the run (named, nothing written, schedule not advanced);
 * - an edit that only retypes a description (case, spaces) or reorders lines keeps the figures (at a date where a re-price
 *   would differ) and writes the text and order, adding no author; a real text change re-prices and adds the editor;
 * - an untouched legacy save leaves line_items byte for byte; a case-only edit changes only that description's text;
 * - the single 'generate' action answers a refusal with its own message and code, not "Action failed";
 * - another company cannot run the template.
 *
 * Disposable databases only.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { sql } from '@/lib/neon';
import { runRecurringInvoice } from '@/modules/accounting/services/ar/recurringInvoiceRun';
import recurringInvoices from '../../pages/api/accounting/recurring-invoices';
import recurringRun from '../../pages/api/accounting/recurring-invoices-run';
import recurringAction from '../../pages/api/accounting/recurring-invoices-action';
import { isDisposableDb } from '../helpers/assertDisposableDb';
import { inTx } from './helpers/l1FifoFixture';
import { dropLineRevenue, seedLineRevenue, type LineRevenueFixture } from './helpers/lineRevenueFixture';
import { journalLegs, L } from './helpers/lineVatFixture';
import { callRoute, createUser } from './r035-approval.helpers';

vi.mock('@/modules/accounting/services/ar/invoicePdfSnapshotService', () => ({
  snapshotInvoicePdf: vi.fn(async () => ({ documentId: null, wasExisting: false })),
}));

const describeIfDisposable = isDisposableDb() ? describe : describe.skip;
let f: LineRevenueFixture;
let pool: Pool;
const tokens: Record<string, string> = {};
let user = '';
let editor = '';
const URL = '/api/accounting/recurring-invoices';

const fig = 'unit_price::FLOAT8 AS price, amount::FLOAT8 AS amount, tax_amount::FLOAT8 AS tax, tax_rate::FLOAT8 AS rate, vat_type, line_position';
const invLines = async (id: string) => (await sql.query(
  `SELECT ${fig} FROM customer_invoice_items WHERE invoice_id = $1::UUID ORDER BY line_position NULLS LAST, description`, [id])) as Record<string, unknown>[];
const invHead = async (id: string) => ((await sql`
  SELECT subtotal::FLOAT8 AS subtotal, tax_amount::FLOAT8 AS tax, total_amount::FLOAT8 AS total, tax_rate::FLOAT8 AS rate,
         amounts_are, status, gl_journal_entry_id
  FROM customer_invoices WHERE id = ${id}::UUID`) as Record<string, unknown>[])[0]!;
const tmpl = async (id: string) => ((await sql`
  SELECT subtotal::FLOAT8 AS subtotal, tax_amount::FLOAT8 AS tax, total_amount::FLOAT8 AS total, tax_rate::FLOAT8 AS rate,
         amounts_are, line_items, run_count, next_run_date::TEXT AS next_run
  FROM recurring_invoices WHERE id = ${id}::UUID`) as Record<string, unknown>[])[0]!;
const lineText = async (id: string) => String(((await sql`SELECT line_items::TEXT AS t FROM recurring_invoices WHERE id = ${id}::UUID`) as { t: string }[])[0]!.t);
const authors = async (id: string) => ((await sql`SELECT content_authors::TEXT[] AS a FROM recurring_invoices WHERE id = ${id}::UUID`) as { a: string[] }[])[0]!.a;
const pick = (rows: Record<string, unknown>[]) => rows.map((r) => [r.vat_type, r.price, r.amount, r.tax, r.rate]);
const due = (id: string) => sql`UPDATE recurring_invoices SET next_run_date = CURRENT_DATE - 1 WHERE id = ${id}::UUID`;
const invoiceCount = async (c: string) => Number(((await sql`SELECT COUNT(*) AS n FROM customer_invoices WHERE company_id = ${c}::UUID`) as { n: string }[])[0]!.n);
const body = (r: { state: { body: unknown } }) => r.state.body as { data?: { id?: string; generated?: number; errors?: string[] }; error?: { details?: { code?: string } } };

async function create(companyId: string, customerId: string, payload: Record<string, unknown>): Promise<string> {
  const r = await callRoute(recurringInvoices, tokens[user]!, companyId, 'POST', {
    templateName: `VAT ${crypto.randomUUID().slice(0, 6)}`, clientId: customerId, frequency: 'monthly', nextRunDate: '2026-12-01', ...payload,
  }, URL);
  expect(r.state.statusCode, JSON.stringify(r.state.body)).toBe(200);
  return String(body(r).data!.id);
}
const runRoute = (companyId: string, id: string) =>
  callRoute(recurringRun, tokens[user]!, companyId, 'POST', { recurring_invoice_id: id }, '/api/accounting/recurring-invoices-run');
async function plantLegacy(lines: unknown[], head: { subtotal: number; rate: number; tax: number; total: number }): Promise<string> {
  return ((await sql`
    INSERT INTO recurring_invoices (company_id, template_name, client_id, frequency, next_run_date,
                                    line_items, subtotal, tax_rate, tax_amount, total_amount, created_by)
    VALUES (${f.fx.companyId}::UUID, 'Legacy', ${f.fx.customerId}::UUID, 'monthly', CURRENT_DATE - 1,
            ${JSON.stringify(lines)}::JSONB, ${head.subtotal}, ${head.rate}, ${head.tax}, ${head.total}, ${f.fx.userId})
    RETURNING id`) as { id: string }[])[0]!.id;
}

describeIfDisposable('per-line VAT on recurring invoices', () => {
  beforeAll(async () => {
    f = await seedLineRevenue(process.env.DATABASE_URL!);
    pool = new Pool({ connectionString: process.env.DATABASE_URL });
    user = await createUser(pool, tokens);
    editor = await createUser(pool, tokens);
    for (const c of [f.fx.companyId, f.other.companyId]) await pool.query('INSERT INTO company_users(company_id, user_id, role) VALUES($1, $2, $3)', [c, user, 'owner']);
    for (const c of [f.fx.companyId, f.other.companyId]) await pool.query('INSERT INTO company_users(company_id, user_id, role) VALUES($1, $2, $3)', [c, editor, 'owner']);
    await pool.query("UPDATE companies SET vat_system_type = 'none', vat_period = 'none' WHERE id = $1", [f.other.companyId]);
    // The other company's no-VAT invoice posts its revenue too.
    await pool.query(`INSERT INTO gl_accounts (company_id, account_code, account_name, account_type, account_subtype, normal_balance, is_active, is_system_account)
                      VALUES ($1, '4000', $2, 'revenue', 'default_revenue', 'credit', true, true)`, [f.other.companyId, `Sales ${f.other.tag}`]);
  }, 60_000);
  afterAll(async () => {
    if (!f) return;
    for (const c of [f.fx.companyId, f.other.companyId]) await sql`DELETE FROM recurring_invoices WHERE company_id = ${c}::UUID`;
    for (const u of [user, editor]) await pool?.query('DELETE FROM company_users WHERE user_id = $1', [u]);
    await pool?.end();
    await dropLineRevenue(f);
  });

  it('migration 1068: a legacy-shaped row is stored as sent; a typed line without its VAT or of an unknown type is refused', async () => {
    const legacy = await plantLegacy([{ description: 'Old caller', quantity: 1, unitPrice: 10, vatType: 'whatever' }], { subtotal: 10, rate: 15, tax: 1.5, total: 11.5 });
    expect((await tmpl(legacy)).amounts_are).toBeNull();
    const typed = (line: Record<string, unknown>) => pool.query(
      `INSERT INTO recurring_invoices (company_id, template_name, client_id, frequency, next_run_date, line_items, amounts_are, created_by)
       VALUES ($1, 'Forged', $2, 'monthly', CURRENT_DATE, $3::JSONB, 'exclusive', $4)`, [f.fx.companyId, f.fx.customerId, JSON.stringify([line]), f.fx.userId]);
    await expect(typed({ description: 'a', quantity: 1, unitPrice: 1, vatType: 'standard' })).rejects.toMatchObject({ code: '23514' });
    await expect(typed({ description: 'a', quantity: 1, unitPrice: 1, taxAmount: 0 })).rejects.toMatchObject({ code: '23514' });
    await expect(typed({ description: 'a', quantity: 1, unitPrice: 1, vatType: 'bogus', taxAmount: 0 })).rejects.toMatchObject({ code: '23514' });
    await expect(pool.query("UPDATE recurring_invoices SET amounts_are = 'gross' WHERE id = $1", [legacy])).rejects.toMatchObject({ code: '23514' });
  });

  it('a TYPED Excluding template mints a typed invoice whose journal posts one revenue leg per type and the lines\' VAT', async () => {
    const id = await create(f.fx.companyId, f.fx.customerId, { amountsAre: 'exclusive', lineItems: [
      { description: 'Shoot', quantity: 2, unitPrice: 100, vatType: 'standard' },
      { description: 'Export', quantity: 1, unitPrice: 50, vatType: 'zero_rated' },
      { description: 'Rent', quantity: 1, unitPrice: 30, vatType: 'exempt' },
    ] });
    expect(await tmpl(id)).toMatchObject({ subtotal: 280, tax: 30, total: 310, rate: 15, amounts_are: 'exclusive' });
    await due(id);
    const run = await inTx(f.fx, () => runRecurringInvoice(f.fx.companyId, id, f.fx.userId));
    expect(pick(await invLines(run.invoiceId))).toEqual([['standard', 100, 200, 30, 15], ['zero_rated', 50, 50, 0, 0], ['exempt', 30, 30, 0, 0]]);
    expect((await invLines(run.invoiceId)).map((l) => l.line_position)).toEqual([0, 1, 2]);
    const head = await invHead(run.invoiceId);
    expect(head).toMatchObject({ subtotal: 280, tax: 30, total: 310, rate: 15, amounts_are: 'exclusive', status: 'approved' });
    expect(await journalLegs(f, String(head.gl_journal_entry_id))).toEqual([
      L('1100', 310, 0), L('2120', 0, 30, { vat: 'standard' }),
      L('4000', 0, 30, { vat: 'exempt' }), L('4000', 0, 50, { vat: 'zero_rated' }), L('4000', 0, 200, { vat: 'standard' }),
    ]);
    expect(await tmpl(id)).toMatchObject({ run_count: 1 });
  });

  it('a TYPED Including template keeps the gross price and backs the VAT out per line (3 x R10 = R30.00)', async () => {
    const id = await create(f.fx.companyId, f.fx.customerId, { amountsAre: 'inclusive', lineItems: [{ description: 'Day rate', quantity: 3, unitPrice: 10, vatType: 'standard' }] });
    expect(await tmpl(id)).toMatchObject({ subtotal: 26.09, tax: 3.91, total: 30, amounts_are: 'inclusive' });
    await due(id);
    const run = await inTx(f.fx, () => runRecurringInvoice(f.fx.companyId, id, f.fx.userId));
    expect(pick(await invLines(run.invoiceId))).toEqual([['standard', 10, 26.09, 3.91, 15]]);
    const head = await invHead(run.invoiceId);
    expect(head).toMatchObject({ subtotal: 26.09, tax: 3.91, total: 30, amounts_are: 'inclusive' });
    expect(await journalLegs(f, String(head.gl_journal_entry_id))).toEqual([L('1100', 30, 0), L('2120', 0, 3.91, { vat: 'standard' }), L('4000', 0, 26.09, { vat: 'standard' })]);
  });

  it('a LEGACY template mints what the run wrote before 1068: untyped lines at its one rate, NULL amounts_are, the legacy journal', async () => {
    // 3 x 33.333 = 99.999 -> 100.00 per line (the legacy float round), at the header's 14%; a stray vatType key is ignored.
    const id = await plantLegacy([
      { description: 'Hours', quantity: 3, unitPrice: 33.333, vatType: 'exempt' }, { description: 'Retainer', quantity: 1, unitPrice: 800 },
    ], { subtotal: 900, rate: 14, tax: 126, total: 1026 });
    const run = await inTx(f.fx, () => runRecurringInvoice(f.fx.companyId, id, f.fx.userId));
    expect(pick(await invLines(run.invoiceId))).toEqual([[null, 33.33, 100, null, 14], [null, 800, 800, null, 14]]);
    expect((await invLines(run.invoiceId)).map((l) => l.line_position)).toEqual([null, null]);
    const head = await invHead(run.invoiceId);
    expect(head).toMatchObject({ subtotal: 900, tax: 126, total: 1026, rate: 14, amounts_are: null, status: 'approved' });
    expect(await journalLegs(f, String(head.gl_journal_entry_id))).toEqual([L('1100', 1026, 0), L('2120', 0, 126, { vat: 'standard' }), L('4000', 0, 900)]);
    expect(await tmpl(id)).toMatchObject({ amounts_are: null, rate: 14, run_count: 1 });
  });

  it('the old POST shape (header taxRate 15) still creates, typed standard; taxRate 14 is a 400 with its code, nothing written', async () => {
    const id = await create(f.fx.companyId, f.fx.customerId, { taxRate: 15, lineItems: [{ description: 'Retainer', quantity: 1, unitPrice: 1000 }] });
    expect(await tmpl(id)).toMatchObject({ subtotal: 1000, tax: 150, total: 1150, rate: 15, amounts_are: 'exclusive' });
    expect((await tmpl(id)).line_items).toEqual([{ description: 'Retainer', quantity: 1, unitPrice: 1000, vatType: 'standard', amount: 1000, taxAmount: 150, taxRate: 15 }]);
    const before = Number((await pool.query('SELECT count(*) AS n FROM recurring_invoices WHERE company_id = $1', [f.fx.companyId])).rows[0].n);
    const r = await callRoute(recurringInvoices, tokens[user]!, f.fx.companyId, 'POST', {
      templateName: 'Fourteen', clientId: f.fx.customerId, frequency: 'monthly', nextRunDate: '2026-12-01', taxRate: 14,
      lineItems: [{ description: 'Retainer', quantity: 1, unitPrice: 1000 }],
    }, URL);
    expect(r.state.statusCode).toBe(400);
    expect(body(r).error?.details?.code).toBe('INVOICE_LINE_VAT_REFUSED');
    expect(Number((await pool.query('SELECT count(*) AS n FROM recurring_invoices WHERE company_id = $1', [f.fx.companyId])).rows[0].n)).toBe(before);
  });

  it('an unchanged PUT keeps a template\'s 14% figures; its run charges the invoice date\'s 15% on the same net', async () => {
    const id = await create(f.fx.companyId, f.fx.customerId, { nextRunDate: '2018-03-01', lineItems: [{ description: 'Old rate', quantity: 1, unitPrice: 100, vatType: 'standard' }] });
    expect(await tmpl(id)).toMatchObject({ subtotal: 100, tax: 14, total: 114, rate: 14 });
    const put = await callRoute(recurringInvoices, tokens[user]!, f.fx.companyId, 'PUT', {
      id, nextRunDate: '2026-12-01', description: 'renamed', lineItems: [{ description: 'Old rate', quantity: 1, unitPrice: 100, vatType: 'standard' }],
    }, URL);
    expect(put.state.statusCode, JSON.stringify(put.state.body)).toBe(200);
    expect(await tmpl(id)).toMatchObject({ subtotal: 100, tax: 14, total: 114, rate: 14, amounts_are: 'exclusive' });
    await due(id);
    const run = await inTx(f.fx, () => runRecurringInvoice(f.fx.companyId, id, f.fx.userId));
    expect(await invHead(run.invoiceId)).toMatchObject({ subtotal: 100, tax: 15, total: 115, rate: 15 });
  });

  it('a no-VAT template mints untyped at 0; once the company is registered the run refuses it, writing nothing', async () => {
    const id = await create(f.other.companyId, f.other.customerId, { lineItems: [{ description: 'Fee', quantity: 3, unitPrice: 10 }] });
    expect(await tmpl(id)).toMatchObject({ subtotal: 30, tax: 0, total: 30, rate: 0, amounts_are: 'exclusive' });
    expect((await tmpl(id)).line_items).toEqual([{ description: 'Fee', quantity: 3, unitPrice: 10 }]);
    await due(id);
    const first = await inTx(f.other, () => runRecurringInvoice(f.other.companyId, id, f.other.userId));
    expect(pick(await invLines(first.invoiceId))).toEqual([[null, 10, 30, null, 0]]);
    expect(await invHead(first.invoiceId)).toMatchObject({ subtotal: 30, tax: 0, total: 30, rate: 0, amounts_are: 'exclusive' });
    await due(id);
    await pool.query('UPDATE companies SET vat_system_type = NULL, vat_period = NULL WHERE id = $1', [f.other.companyId]);
    try {
      const count = await invoiceCount(f.other.companyId);
      const r = await runRoute(f.other.companyId, id);
      expect(body(r).data?.generated).toBe(0);
      expect(body(r).data?.errors?.[0]).toMatch(/saved without VAT.*now registered for VAT/);
      expect(await invoiceCount(f.other.companyId)).toBe(count);
      expect(await tmpl(id)).toMatchObject({ run_count: 1 });
    } finally {
      await pool.query("UPDATE companies SET vat_system_type = 'none', vat_period = 'none' WHERE id = $1", [f.other.companyId]);
    }
  });

  it('a typed standard template of a company no longer registered is refused by the run, writing nothing', async () => {
    const id = await create(f.fx.companyId, f.fx.customerId, { lineItems: [{ description: 'Std', quantity: 1, unitPrice: 100, vatType: 'standard' }] });
    await due(id);
    const row = (await pool.query('SELECT vat_system_type, vat_period FROM companies WHERE id = $1', [f.fx.companyId])).rows[0];
    await pool.query("UPDATE companies SET vat_system_type = 'none', vat_period = 'none' WHERE id = $1", [f.fx.companyId]);
    try {
      const count = await invoiceCount(f.fx.companyId);
      const r = await runRoute(f.fx.companyId, id);
      expect(body(r).data?.generated).toBe(0);
      expect(body(r).data?.errors?.[0]).toMatch(/charges VAT, but this company is no longer registered for VAT/);
      expect(await invoiceCount(f.fx.companyId)).toBe(count);
      expect(await tmpl(id)).toMatchObject({ run_count: 0 });
    } finally {
      await pool.query('UPDATE companies SET vat_system_type = $2, vat_period = $3 WHERE id = $1', [f.fx.companyId, row.vat_system_type, row.vat_period]);
    }
  });

  it('an edit that only retypes descriptions or reorders keeps the 14% figures at a 15% date, writes text and order, adds no author', async () => {
    const id = await create(f.fx.companyId, f.fx.customerId, { nextRunDate: '2018-03-01', lineItems: [
      { description: 'retainer fee', quantity: 1, unitPrice: 100, vatType: 'standard' }, { description: 'Hosting', quantity: 1, unitPrice: 50, vatType: 'standard' },
    ] });
    expect(await tmpl(id)).toMatchObject({ subtotal: 150, tax: 21, total: 171, rate: 14 });
    // Moved to a 15% date: a re-price would charge 22.50, the kept figures stay 21.00.
    const put = await callRoute(recurringInvoices, tokens[editor]!, f.fx.companyId, 'PUT', { id, nextRunDate: '2026-12-01', lineItems: [
      { description: 'Hosting', quantity: 1, unitPrice: 50, vatType: 'standard' }, { description: 'Retainer Fee', quantity: 1, unitPrice: 100, vatType: 'standard' },
    ] }, URL);
    expect(put.state.statusCode, JSON.stringify(put.state.body)).toBe(200);
    const t = await tmpl(id);
    expect(t).toMatchObject({ subtotal: 150, tax: 21, total: 171, rate: 14 });
    expect((t.line_items as Record<string, unknown>[]).map((l) => [l.description, l.taxAmount, l.taxRate])).toEqual([['Hosting', 7, 14], ['Retainer Fee', 14, 14]]);
    expect(await authors(id)).toEqual([user]);
    // A real change of the text is a change: re-priced at the date, and the editor becomes an author.
    const changed = await callRoute(recurringInvoices, tokens[editor]!, f.fx.companyId, 'PUT', { id, lineItems: [
      { description: 'Hosting monthly', quantity: 1, unitPrice: 50, vatType: 'standard' }, { description: 'Retainer Fee', quantity: 1, unitPrice: 100, vatType: 'standard' },
    ] }, URL);
    expect(changed.state.statusCode).toBe(200);
    expect(await tmpl(id)).toMatchObject({ subtotal: 150, tax: 22.5, total: 172.5, rate: 15 });
    expect(await authors(id)).toEqual([user, editor]);
  });

  it('an untouched LEGACY save writes its line_items byte for byte; a case-only edit keeps it legacy at 14% and every other stored field', async () => {
    const id = await plantLegacy([], { subtotal: 1000, rate: 14, tax: 140, total: 1140 });
    await sql.query(`UPDATE recurring_invoices SET line_items = '[{"description": "Retainer", "quantity": 1, "unitPrice": 1000.00, "extra": "keep"}]'::JSONB WHERE id = $1`, [id]);
    const before = await lineText(id);
    const put = (lineItems: unknown[], extra: Record<string, unknown> = {}) =>
      callRoute(recurringInvoices, tokens[editor]!, f.fx.companyId, 'PUT', { id, lineItems, ...extra }, URL);
    expect((await put([{ description: 'Retainer', quantity: 1, unitPrice: 1000 }], { templateName: 'Renamed' })).state.statusCode).toBe(200);
    expect(await lineText(id)).toBe(before);
    expect((await put([{ description: 'RETAINER ', quantity: 1, unitPrice: 1000 }], { nextRunDate: '2027-01-01' })).state.statusCode).toBe(200);
    expect(await tmpl(id)).toMatchObject({ subtotal: 1000, tax: 140, total: 1140, rate: 14, amounts_are: null });
    expect(await lineText(id)).toBe(before.replace('"Retainer"', '"RETAINER "'));
    expect(await authors(id)).toEqual([]);
  });

  it('an untouched save of a NO-VAT template writes nothing, types nothing and adds no author, registered or not', async () => {
    const id = await create(f.other.companyId, f.other.customerId, { lineItems: [{ description: 'Fee', quantity: 3, unitPrice: 10 }] });
    // Stored number text a rewrite through JS would change (10.00 -> 10), so "writes nothing" is visible.
    await sql.query(`UPDATE recurring_invoices SET line_items = '[{"description": "Fee", "quantity": 3, "unitPrice": 10.00}]'::JSONB WHERE id = $1`, [id]);
    const before = { text: await lineText(id), row: await tmpl(id) };
    const put = () => callRoute(recurringInvoices, tokens[editor]!, f.other.companyId, 'PUT',
      { id, amountsAre: 'exclusive', lineItems: [{ description: 'Fee', quantity: 3, unitPrice: 10 }] }, URL);
    expect((await put()).state.statusCode).toBe(200);
    expect(await lineText(id)).toBe(before.text);
    expect(await authors(id)).toEqual([user]);
    await pool.query('UPDATE companies SET vat_system_type = NULL, vat_period = NULL WHERE id = $1', [f.other.companyId]);
    try {
      const r = await put();
      expect(r.state.statusCode, JSON.stringify(r.state.body)).toBe(200);
      expect(await lineText(id)).toBe(before.text);
      expect(await tmpl(id)).toMatchObject({ subtotal: 30, tax: 0, total: 30, rate: 0, amounts_are: 'exclusive' });
      expect(await authors(id)).toEqual([user]);
    } finally {
      await pool.query("UPDATE companies SET vat_system_type = 'none', vat_period = 'none' WHERE id = $1", [f.other.companyId]);
    }
  });

  it('a reorder of three lines is stored in exactly the order sent', async () => {
    const id = await create(f.fx.companyId, f.fx.customerId, { lineItems: ['A', 'B', 'C'].map((d, i) => ({ description: d, quantity: 1, unitPrice: 10 * (i + 1), vatType: 'standard' })) });
    const order = [['C', 30], ['A', 10], ['B', 20]] as const;
    const r = await callRoute(recurringInvoices, tokens[user]!, f.fx.companyId, 'PUT',
      { id, lineItems: order.map(([d, p]) => ({ description: d.toLowerCase(), quantity: 1, unitPrice: p, vatType: 'standard' })) }, URL);
    expect(r.state.statusCode).toBe(200);
    expect(((await tmpl(id)).line_items as Record<string, unknown>[]).map((l) => [l.description, l.unitPrice])).toEqual(order.map(([d, p]) => [d.toLowerCase(), p]));
  });

  it('the generate action answers a refusal with its message and code, writing nothing', async () => {
    const id = await create(f.fx.companyId, f.fx.customerId, { lineItems: [{ description: 'Std', quantity: 1, unitPrice: 100, vatType: 'standard' }] });
    await due(id);
    await sql`UPDATE recurring_invoices SET tax_amount = 16, total_amount = 116 WHERE id = ${id}::UUID`;
    const r = await callRoute(recurringAction, tokens[user]!, f.fx.companyId, 'POST', { action: 'generate', id }, '/api/accounting/recurring-invoices-action');
    expect(r.state.statusCode).toBe(400);
    expect(JSON.stringify(r.state.body)).toMatch(/totals disagree with its lines/);
    expect(body(r).error?.details?.code).toBe('RECURRING_INVOICE_TEMPLATE_INVALID');
    expect(await tmpl(id)).toMatchObject({ run_count: 0 });
  });

  it('another company cannot run the template', async () => {
    const id = await create(f.fx.companyId, f.fx.customerId, { lineItems: [{ description: 'Mine', quantity: 1, unitPrice: 10, vatType: 'standard' }] });
    await due(id);
    await expect(inTx(f.other, () => runRecurringInvoice(f.other.companyId, id, f.other.userId))).rejects.toThrow('Recurring invoice not found');
    expect(await tmpl(id)).toMatchObject({ run_count: 0 });
  });
});
