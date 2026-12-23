/**
 * Per-line VAT on recurring invoice templates (migration 1068) against real PostgreSQL: creating and RUNNING templates
 * (the edits are recurring-invoice-line-vat-edits.int.test.ts; the fixture is helpers/recurringLineVatFixture):
 * - the migration: a legacy-shaped row (no amounts_are, whatever its JSON) is stored as before; a typed line without its
 *   VAT, or with a type the ledger does not know, is refused;
 * - a TYPED template created through the route mints a typed invoice (each line's type, VAT and NET, amounts_are) that
 *   posts DR AR total / CR revenue net per type / CR VAT output = the lines' VAT (exempt and zero-rated carry none);
 *   Including 3 x R10 = R30.00;
 * - a LEGACY template (amounts_are NULL, one header rate) mints exactly what the run wrote before 1068: untyped lines at
 *   the header rate, amount = quantity x price per line, the header from them, NULL amounts_are, the legacy journal;
 * - the old POST shape (header taxRate 15) still creates a template, typed standard; taxRate 14 is a 400 with its code;
 * - VAT registration changed since saving: a typed standard template of a company no longer registered, and a no-VAT
 *   template of a company now registered, are refused by the run (named, nothing written, schedule not advanced);
 * - the single 'generate' action answers a refusal with its own message and code, not "Action failed";
 * - another company cannot run the template.
 *
 * Disposable databases only.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import { sql } from '@/lib/neon';
import { runRecurringInvoice } from '@/modules/accounting/services/ar/recurringInvoiceRun';
import recurringInvoices from '../../pages/api/accounting/recurring-invoices';
import recurringAction from '../../pages/api/accounting/recurring-invoices-action';
import { isDisposableDb } from '../helpers/assertDisposableDb';
import { inTx } from './helpers/l1FifoFixture';
import type { LineRevenueFixture } from './helpers/lineRevenueFixture';
import { journalLegs, L } from './helpers/lineVatFixture';
import { callRoute } from './r035-approval.helpers';
import {
  URL, body, create, due, invHead, invLines, invoiceCount, pick, plantHistoricalLegacy, plantLegacy, runRoute, setupRecurringVat, teardownRecurringVat, tmpl,
} from './helpers/recurringLineVatFixture';

vi.mock('@/modules/accounting/services/ar/invoicePdfSnapshotService', () => ({
  snapshotInvoicePdf: vi.fn(async () => ({ documentId: null, wasExisting: false })),
}));

const describeIfDisposable = isDisposableDb() ? describe : describe.skip;
let f: LineRevenueFixture;
let pool: Pool;
let tokens: Record<string, string> = {};
let user = '';
let editor = '';

describeIfDisposable('per-line VAT on recurring invoices', () => {
  beforeAll(async () => {
    ({ f, pool, tokens, user, editor } = await setupRecurringVat());
  }, 60_000);
  afterAll(async () => { await teardownRecurringVat(); });

  it('migration 1068: a legacy-shaped row is stored as sent; a typed line without its VAT or of an unknown type is refused', async () => {
    const legacy = await plantLegacy([{ description: 'Old caller', quantity: 1, unitPrice: 10, note: 'kept' }], { subtotal: 10, rate: 15, tax: 1.5, total: 11.5 });
    expect((await tmpl(legacy)).amounts_are).toBeNull();
    // Lines carrying a vatType are only stored with amounts_are set (an older build would store them as legacy).
    await expect(plantLegacy([{ description: 'Old caller', quantity: 1, unitPrice: 10, vatType: 'whatever' }], { subtotal: 10, rate: 15, tax: 1.5, total: 11.5 }))
      .rejects.toMatchObject({ code: '23514' });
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

  it('a line REMOVED by an edit is no longer billed: A R100 + B R200, B removed -> the template and its run are R115', async () => {
    const std = (description: string, unitPrice: number) => ({ description, quantity: 1, unitPrice, vatType: 'standard' });
    const id = await create(f.fx.companyId, f.fx.customerId, { amountsAre: 'exclusive', lineItems: [std('A', 100), std('B', 200)] });
    expect(await tmpl(id)).toMatchObject({ subtotal: 300, tax: 45, total: 345 });
    const version = Number(((await sql`SELECT version FROM recurring_invoices WHERE id = ${id}::UUID`) as { version: number }[])[0]!.version);
    const r = await callRoute(recurringInvoices, tokens[user]!, f.fx.companyId, 'PUT', { id, version, amountsAre: 'exclusive', lineItems: [std('A', 100)] }, URL);
    expect(r.state.statusCode, JSON.stringify(r.state.body)).toBe(200);
    expect(await tmpl(id)).toMatchObject({ subtotal: 100, tax: 15, total: 115 });
    expect(((await tmpl(id)).line_items as Record<string, unknown>[]).map((l) => l.description)).toEqual(['A']);
    await due(id);
    const run = await inTx(f.fx, () => runRecurringInvoice(f.fx.companyId, id, f.fx.userId));
    expect(pick(await invLines(run.invoiceId))).toEqual([['standard', 100, 100, 15, 15]]);
    expect(await invHead(run.invoiceId)).toMatchObject({ subtotal: 100, tax: 15, total: 115 });
  });

  it('a legacy 1 000 x R1.005 template + a R100 fee runs at R1 105.00 net, renamed and described differently too; its fee doubled, at R1 205.00', async () => {
    const units = { description: 'Units', quantity: 1000, unitPrice: 1.005 };
    const id = await plantLegacy([units, { description: 'Fee', quantity: 1, unitPrice: 100 }], { subtotal: 1105, rate: 15, tax: 165.75, total: 1270.75 });
    const put = async (version: number, lineItems: unknown[], extra: Record<string, unknown> = {}) => {
      const r = await callRoute(recurringInvoices, tokens[user]!, f.fx.companyId, 'PUT', { id, version, lineItems, ...extra }, URL);
      expect(r.state.statusCode, JSON.stringify(r.state.body)).toBe(200);
    };
    await put(1, [{ ...units, description: 'Usage' }, { description: 'Fee', quantity: 1, unitPrice: 100 }], { templateName: 'Renamed' });
    expect(await tmpl(id)).toMatchObject({ subtotal: 1105, tax: 165.75, total: 1270.75, amounts_are: null });
    const kept = await inTx(f.fx, () => runRecurringInvoice(f.fx.companyId, id, f.fx.userId));
    // The item's price column holds 2 decimals; its amount is the line's.
    expect(pick(await invLines(kept.invoiceId))).toEqual([[null, 100, 100, null, 15], [null, 1.01, 1005, null, 15]]);
    expect(await invHead(kept.invoiceId)).toMatchObject({ subtotal: 1105, tax: 165.75, total: 1270.75, amounts_are: null });
    const version = Number(((await sql`SELECT version FROM recurring_invoices WHERE id = ${id}::UUID`) as { version: number }[])[0]!.version);
    await put(version, [{ ...units, description: 'Usage' }, { description: 'Fee', quantity: 1, unitPrice: 200, vatType: 'standard' }]);
    expect(await tmpl(id)).toMatchObject({ subtotal: 1205, tax: 180.75, total: 1385.75, amounts_are: 'exclusive' });
    await due(id);
    const run = await inTx(f.fx, () => runRecurringInvoice(f.fx.companyId, id, f.fx.userId));
    expect(pick(await invLines(run.invoiceId))).toEqual([['standard', 1.01, 1005, 150.75, 15], ['standard', 200, 200, 30, 15]]);
    expect(await invHead(run.invoiceId)).toMatchObject({ subtotal: 1205, tax: 180.75, total: 1385.75 });
  });

  it('a template CREATED with 1 000 x 1.005 stores that price and bills R1 005.00 net, its journal with it', async () => {
    const id = await create(f.fx.companyId, f.fx.customerId, { amountsAre: 'exclusive', lineItems: [{ description: 'Units', quantity: 1000, unitPrice: 1.005, vatType: 'standard' }] });
    const t = await tmpl(id);
    expect(t).toMatchObject({ subtotal: 1005, tax: 150.75, total: 1155.75 });
    expect((t.line_items as Record<string, unknown>[])[0]).toMatchObject({ quantity: 1000, unitPrice: 1.005, amount: 1005, taxAmount: 150.75 });
    await due(id);
    const run = await inTx(f.fx, () => runRecurringInvoice(f.fx.companyId, id, f.fx.userId));
    expect(pick(await invLines(run.invoiceId))).toEqual([['standard', 1.01, 1005, 150.75, 15]]);
    const head = await invHead(run.invoiceId);
    expect(head).toMatchObject({ subtotal: 1005, tax: 150.75, total: 1155.75 });
    expect(await journalLegs(f, String(head.gl_journal_entry_id))).toEqual([L('1100', 1155.75, 0), L('2120', 0, 150.75, { vat: 'standard' }), L('4000', 0, 1005, { vat: 'standard' })]);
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
    // 3 x 33.333 = 99.999 -> 100.00 per line (the legacy float round), at the header's 14%; a stray vatType key (a row
    // from before 1068) is ignored.
    const id = await plantHistoricalLegacy([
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

  it('the generate action answers a refusal with its message and code, writing nothing', async () => {
    const id = await create(f.fx.companyId, f.fx.customerId, { lineItems: [{ description: 'Std', quantity: 1, unitPrice: 100, vatType: 'standard' }] });
    await due(id);
    // Figures forged apart from the lines (a version-bumping writer, so the 1068 trigger lets it through).
    await sql`UPDATE recurring_invoices SET tax_amount = 16, total_amount = 116, version = version + 1 WHERE id = ${id}::UUID`;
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
