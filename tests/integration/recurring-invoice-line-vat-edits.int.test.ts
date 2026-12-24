/**
 * Per-line VAT on recurring invoice templates (migration 1068) against real PostgreSQL: EDITING templates (the creating
 * and running half is recurring-invoice-line-vat.int.test.ts; the fixture is helpers/recurringLineVatFixture):
 * - an unchanged PUT keeps a template's 14% figures; its run charges the invoice date's 15% (exclusive keeps the net);
 * - an edit that only retypes a description (case, spaces) or reorders lines keeps the figures (at a date where a re-price
 *   would differ) and writes the text and order, adding no author; a real text change re-prices and adds the editor;
 * - an untouched legacy save leaves line_items byte for byte; a case-only edit changes only that description's text;
 * - an untouched save of a no-VAT template writes nothing, registered or not; a three-line reorder keeps the exact order;
 * - a no-VAT template of a company now registered is TYPED by a save naming each line's type, and then runs.
 *
 * Disposable databases only.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import { sql } from '@/lib/neon';
import { runRecurringInvoice } from '@/modules/accounting/services/ar/recurringInvoiceRun';
import { rearrangeTemplateLines } from '@/modules/accounting/services/ar/recurringInvoiceLineVat';
import recurringInvoices from '../../pages/api/accounting/recurring-invoices';
import { isDisposableDb } from '../helpers/assertDisposableDb';
import { inTx } from './helpers/l1FifoFixture';
import type { LineRevenueFixture } from './helpers/lineRevenueFixture';
import { callRoute as route } from './r035-approval.helpers';
import { versioned } from './helpers/recurringLineVatFixture';
import {
  URL, authors, create, due, invHead, lineText, plantLegacy, setupRecurringVat, teardownRecurringVat, tmpl,
} from './helpers/recurringLineVatFixture';

// The current edit page always sends the template's version (recurringInvoiceEditBasis): every PUT here does too.
const callRoute: typeof route = async (handler, token, companyId, method, b, url, ...rest) =>
  route(handler, token, companyId, method, method === 'PUT' ? await versioned(b) : b, url, ...rest);

vi.mock('@/modules/accounting/services/ar/invoicePdfSnapshotService', () => ({
  snapshotInvoicePdf: vi.fn(async () => ({ documentId: null, wasExisting: false })),
}));

const describeIfDisposable = isDisposableDb() ? describe : describe.skip;
let f: LineRevenueFixture;
let pool: Pool;
let tokens: Record<string, string> = {};
let user = '';
let editor = '';

describeIfDisposable('per-line VAT on recurring invoices: edits', () => {
  beforeAll(async () => {
    ({ f, pool, tokens, user, editor } = await setupRecurringVat());
  }, 60_000);
  afterAll(async () => { await teardownRecurringVat(); });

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

  it('an edit that only retypes descriptions or reorders keeps the 14% figures at a 15% date, writes text and order; only another description adds an author', async () => {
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
    // Another description changes no amount either (the figures stay), but the invoices say something else: the editor
    // becomes an author. A changed price is re-priced at the date.
    const put2 = (lineItems: unknown[]) => callRoute(recurringInvoices, tokens[editor]!, f.fx.companyId, 'PUT', { id, lineItems }, URL);
    const [hosting, fee] = [{ description: 'Hosting monthly', quantity: 1, unitPrice: 50, vatType: 'standard' }, { description: 'Retainer Fee', quantity: 1, unitPrice: 100, vatType: 'standard' }];
    expect((await put2([hosting, fee])).state.statusCode).toBe(200);
    expect(await tmpl(id)).toMatchObject({ subtotal: 150, tax: 21, total: 171, rate: 14 });
    expect(((await tmpl(id)).line_items as Record<string, unknown>[]).map((l) => l.description)).toEqual(['Hosting monthly', 'Retainer Fee']);
    expect(await authors(id)).toEqual([user, editor]);
    expect((await put2([{ ...hosting, unitPrice: 60 }, fee])).state.statusCode).toBe(200);
    expect(await tmpl(id)).toMatchObject({ subtotal: 160, tax: 24, total: 184, rate: 15 });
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
    await sql.query(`UPDATE recurring_invoices SET line_items = '[{"description": "Fee", "quantity": 3, "unitPrice": 10.00}]'::JSONB,
      version = version + 1 WHERE id = $1`, [id]);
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

  it('a no-VAT template of a company now registered is TYPED by a save naming each line zero-rated, and then runs', async () => {
    const id = await create(f.other.companyId, f.other.customerId, { lineItems: [{ description: 'Export', quantity: 3, unitPrice: 10 }] });
    await pool.query('UPDATE companies SET vat_system_type = NULL, vat_period = NULL WHERE id = $1', [f.other.companyId]);
    try {
      const put = await callRoute(recurringInvoices, tokens[editor]!, f.other.companyId, 'PUT',
        { id, amountsAre: 'exclusive', lineItems: [{ description: 'Export', quantity: 3, unitPrice: 10, vatType: 'zero_rated' }] }, URL);
      expect(put.state.statusCode, JSON.stringify(put.state.body)).toBe(200);
      expect(await tmpl(id)).toMatchObject({ subtotal: 30, tax: 0, total: 30, rate: 0, amounts_are: 'exclusive' });
      expect(((await tmpl(id)).line_items as Record<string, unknown>[])[0]).toMatchObject({ vatType: 'zero_rated', taxAmount: 0, amount: 30 });
      await due(id);
      const run = await inTx(f.other, () => runRecurringInvoice(f.other.companyId, id, f.other.userId));
      const items = (await sql.query('SELECT vat_type, amount::FLOAT8 AS amount, tax_amount::FLOAT8 AS tax FROM customer_invoice_items WHERE invoice_id = $1::UUID', [run.invoiceId])) as Record<string, unknown>[];
      expect(items).toEqual([{ vat_type: 'zero_rated', amount: 30, tax: 0 }]);
      expect(await invHead(run.invoiceId)).toMatchObject({ total: 30, amounts_are: 'exclusive', status: 'approved' });
    } finally {
      await pool.query("UPDATE companies SET vat_system_type = 'none', vat_period = 'none' WHERE id = $1", [f.other.companyId]);
    }
  });

  it('the kept-edit rewrite takes the order from each entry\'s place `o`, never from the order the plan is serialised in', async () => {
    const id = await create(f.fx.companyId, f.fx.customerId, { lineItems: ['A', 'B', 'C'].map((d, i) => ({ description: d, quantity: 1, unitPrice: 10 * (i + 1), vatType: 'standard' })) });
    // Serialised B-first, A, C; the places say C (stored 2) first, then A (0), then B (1).
    await inTx(f.fx, () => rearrangeTemplateLines(f.fx.companyId, id, [{ o: 2, i: 1, d: 'b' }, { o: 1, i: 0, d: 'a' }, { o: 0, i: 2, d: 'c' }], null));
    expect(((await tmpl(id)).line_items as Record<string, unknown>[]).map((l) => [l.description, l.unitPrice])).toEqual([['c', 30], ['a', 10], ['b', 20]]);
  });
});
