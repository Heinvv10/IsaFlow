/**
 * A recurring invoice template saved before per-line VAT with a unit price of more than 2 decimals, against real
 * PostgreSQL: one line left as saved beside one changed in cents. The page's own body saves it, and two runs agree on
 * every surface: the edit page's grid, the invoice's rows and header, the PDF's text and the posted journal.
 * A new line, or that line changed, is refused by its number and nothing is written. An untouched line keeps its stored
 * JSON to the byte beside any edit, and its own VAT type; a no-VAT template resent with a header taxRate of 0 is saved.
 *
 * Disposable databases only.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sql } from '@/lib/neon';
import { formTotals } from '@/components/accounting/customer-invoices/formVat';
import { billedTemplateLine, loadedTemplate, templateLinesBody, templateLineNotes } from '@/components/accounting/recurringInvoices/recurringFormVat';
import { generateInvoicePdf } from '@/modules/accounting/services/ar/invoicePdfBuilder';
import { runRecurringInvoice } from '@/modules/accounting/services/ar/recurringInvoiceRun';
import recurringInvoices from '../../pages/api/accounting/recurring-invoices';
import { isDisposableDb } from '../helpers/assertDisposableDb';
import { inTx } from './helpers/l1FifoFixture';
import { journalLegs, L } from './helpers/lineVatFixture';
import {
  URL, create, due, invHead, invLines, lineText, pick, plantLegacy, setupRecurringVat, teardownRecurringVat, tmpl, versioned, type RecurringVatCtx,
} from './helpers/recurringLineVatFixture';
import { callRoute } from './r035-approval.helpers';

vi.mock('@/modules/accounting/services/ar/invoicePdfSnapshotService', () => ({
  snapshotInvoicePdf: vi.fn(async () => ({ documentId: null, wasExisting: false })),
}));

const describeIfDisposable = isDisposableDb() ? describe : describe.skip;
const DATE = '2026-12-01';
let ctx: RecurringVatCtx;

/** The PDF's text, its spacing (a no-break space in an amount too) made plain. */
async function pdfText(invoiceId: string): Promise<string> {
  const { PDFParse } = (await import('pdf-parse')) as unknown as { PDFParse: new (o: { data: Buffer }) => { getText(): Promise<{ text: string }> } };
  const pdf = await generateInvoicePdf(ctx.f.fx.companyId, invoiceId);
  return (await new PDFParse({ data: Buffer.from(pdf) }).getText()).text.replace(/\s+/g, ' ');
}

describeIfDisposable('a recurring template line saved with more than 2 decimals', () => {
  beforeAll(async () => { ctx = await setupRecurringVat(); }, 60_000);
  afterAll(async () => { await teardownRecurringVat(); });

  const units = { description: 'Units', quantity: 1000, unitPrice: 1.004 };
  const fee = { description: 'Fee', quantity: 1, unitPrice: 100 };
  const plant = () => plantLegacy([units, fee], { subtotal: 1104, rate: 15, tax: 165.6, total: 1269.6 });
  const call = (method: string, body?: unknown, query: Record<string, string> = {}) =>
    callRoute(recurringInvoices, ctx.tokens[ctx.user]!, ctx.f.fx.companyId, method, body, URL, query);
  /** The template as the edit page loads it. */
  const load = async (id: string) => {
    const r = await call('GET', undefined, { id });
    expect(r.state.statusCode, JSON.stringify(r.state.body)).toBe(200);
    return loadedTemplate((r.state.body as { data: { items: Record<string, unknown>[] } }).data.items[0]!);
  };
  const typesOf = (lines: Awaited<ReturnType<typeof load>>['lines']) => lines.map((l) => l.vatType ?? null);

  it('left as saved beside a changed line: the page, two invoices, their PDFs and their journals all come to the same', async () => {
    const id = await plant();
    const loaded = await load(id);
    const lines = loaded.lines.map((l, i) => (i === 1 ? { ...l, unitPrice: 200.5 } : l));
    const sent = templateLinesBody(lines, loaded.mode, typesOf(lines), DATE, { loaded });
    if ('problem' in sent) throw new Error(sent.problem);
    const saved = await call('PUT', await versioned({ id, ...sent.body }));
    expect(saved.state.statusCode, JSON.stringify(saved.state.body)).toBe(200);

    for (let run = 0; run < 2; run += 1) {
      const now = await load(id);
      const shown = formTotals(now.lines.map(billedTemplateLine), typesOf(now.lines), now.mode, DATE);
      expect([shown.subtotal, shown.tax, shown.total]).toEqual([1204.5, 180.68, 1385.18]);
      expect(Object.values(templateLineNotes(now.lines, now.mode, typesOf(now.lines), now))).toEqual([expect.stringMatching(/billed as saved/)]);

      await due(id);
      const { invoiceId } = await inTx(ctx.f.fx, () => runRecurringInvoice(ctx.f.fx.companyId, id, ctx.f.fx.userId));
      expect(pick(await invLines(invoiceId))).toEqual([['standard', 1, 1004, 150.6, 15], ['standard', 200.5, 200.5, 30.08, 15]]);
      const head = await invHead(invoiceId);
      expect(head).toMatchObject({ subtotal: 1204.5, tax: 180.68, total: 1385.18 });
      const text = await pdfText(invoiceId);
      for (const amount of [/1[ ,]?004\.00/, /200\.50/, /1[ ,]?204\.50/, /180\.68/, /1[ ,]?385\.18/]) expect(text).toMatch(amount);
      expect(await journalLegs(ctx.f, String(head.gl_journal_entry_id))).toEqual([
        L('1100', 1385.18, 0), L('2120', 0, 180.68, { vat: 'standard' }), L('4000', 0, 1204.5, { vat: 'standard' }),
      ]);
    }
  });

  /** A stored line's JSON text, without the VAT fields a priced edit sets on a line saved before per-line VAT. */
  const element = async (id: string, i: number, plain = false) => String(((await sql.query(
    `SELECT ((line_items -> $2::INT) ${plain ? "- '{vatType,amount,taxAmount,taxRate}'::TEXT[]" : ''})::TEXT AS t FROM recurring_invoices WHERE id = $1::UUID`, [id, i])) as { t: string }[])[0]!.t);
  const save = async (id: string, payload: Record<string, unknown>, companyId = ctx.f.fx.companyId) => {
    const r = await callRoute(recurringInvoices, ctx.tokens[ctx.user]!, companyId, 'PUT', await versioned({ id, ...payload }), URL);
    expect(r.state.statusCode, JSON.stringify(r.state.body)).toBe(200);
  };

  it('beside a changed line it keeps its stored JSON to the byte: a price as the text ".005", a quantity 1000.0, a field no page knows', async () => {
    const id = await plantLegacy([], { subtotal: 105, rate: 15, tax: 15.75, total: 120.75 });
    await sql.query(`UPDATE recurring_invoices SET line_items =
      '[{"note": "kept", "quantity": 1000.0, "unitPrice": ".005", "description": "Units"}, {"quantity": 1, "unitPrice": 100, "description": "Fee"}]'::JSONB WHERE id = $1::UUID`, [id]);
    const before = await element(id, 0);
    expect(before).toContain('1000.0');
    const sent = (price: number, vatType?: string) => [{ description: 'Units', quantity: 1000, unitPrice: 0.005, vatType }, { ...fee, unitPrice: price, vatType }];
    await save(id, { lineItems: sent(200, 'standard') });
    expect(await tmpl(id)).toMatchObject({ subtotal: 205, tax: 30.75, total: 235.75, amounts_are: 'exclusive' });
    expect(await element(id, 0, true)).toBe(before);
    // Typed now: another edit of the other line, and a re-order, leave the whole element as it is.
    const typed = await element(id, 0);
    await save(id, { amountsAre: 'exclusive', lineItems: sent(300, 'standard') });
    expect(await tmpl(id)).toMatchObject({ subtotal: 305, tax: 45.75, total: 350.75 });
    expect(await element(id, 0)).toBe(typed);
    // The untouched line may leave its type out; the changed one names it.
    await save(id, { amountsAre: 'exclusive', lineItems: [{ ...fee, unitPrice: 400, vatType: 'standard' }, sent(400)[0]] });
    expect(await tmpl(id)).toMatchObject({ subtotal: 405, tax: 60.75, total: 465.75 });
    expect(await element(id, 1)).toBe(typed);
    await due(id);
    const { invoiceId } = await inTx(ctx.f.fx, () => runRecurringInvoice(ctx.f.fx.companyId, id, ctx.f.fx.userId));
    expect(await invHead(invoiceId)).toMatchObject({ subtotal: 405, tax: 60.75, total: 465.75 });
  });

  it('two lines of one description and two types: the one sent without its type keeps its own VAT, not the other line\'s', async () => {
    const id = await create(ctx.f.fx.companyId, ctx.f.fx.customerId, { amountsAre: 'exclusive', lineItems: [{ ...units, unitPrice: 1.01, vatType: 'standard' }, { ...units, unitPrice: 1, vatType: 'exempt' }] });
    await sql.query(`UPDATE recurring_invoices SET line_items = jsonb_set(jsonb_set(jsonb_set(line_items, '{0,unitPrice}', '1.004'), '{0,amount}', '1004'), '{0,taxAmount}', '150.6'),
      subtotal = 2004, tax_amount = 150.6, total_amount = 2154.6, version = version + 1 WHERE id = $1::UUID`, [id]);
    const own = await element(id, 0);
    await save(id, { amountsAre: 'exclusive', lineItems: [{ ...units, unitPrice: 2, vatType: 'standard' }, units] });
    expect(await element(id, 1)).toBe(own);
    expect(await tmpl(id)).toMatchObject({ subtotal: 3004, tax: 450.6, total: 3454.6 });
  });

  it('a new, changed or doubled line sent without its type is a 400 naming it, in either order, and nothing is written', async () => {
    const [std, free] = [{ ...fee, vatType: 'standard' }, { ...fee, vatType: 'exempt' }];
    const id = await create(ctx.f.fx.companyId, ctx.f.fx.customerId, { amountsAre: 'exclusive', lineItems: [std, free, { ...fee, description: 'Rent', vatType: 'exempt' }] });
    const before = await lineText(id);
    const rent = { ...fee, description: 'Rent' };
    // The line that needs its type comes first in each body, then last.
    for (const lineItems of [[fee, std, rent], [fee, fee, rent], [{ ...rent, unitPrice: 200 }, std, free], [{ ...fee, description: 'New' }, std, free, rent]]) {
      for (const [sent, n] of [[lineItems, 1], [[...lineItems].reverse(), lineItems[1] === fee ? 2 : lineItems.length]] as const) {
        const r = await call('PUT', await versioned({ id, amountsAre: 'exclusive', lineItems: sent }));
        expect([r.state.statusCode, (r.state.body as { error: { message: string } }).error.message])
          .toEqual([400, `Line ${n}: pick the VAT type (vatType: standard, zero_rated or exempt).`]);
      }
    }
    expect(await lineText(id)).toBe(before);
    await save(id, { amountsAre: 'exclusive', lineItems: [rent, free, std] });
    expect(await tmpl(id)).toMatchObject({ subtotal: 300, tax: 15, total: 315 });
  });

  it('a no-VAT template of a company not registered, resent with taxRate 0 and no noVat, is saved and its lines are left as they were', async () => {
    const { companyId, customerId } = ctx.f.other;
    const id = await create(companyId, customerId, { lineItems: [{ ...units, unitPrice: 1 }] });
    await sql.query(`UPDATE recurring_invoices SET line_items = jsonb_set(line_items, '{0,unitPrice}', '1.004'), subtotal = 1004, total_amount = 1004, version = version + 1 WHERE id = $1::UUID`, [id]);
    const before = await lineText(id);
    await save(id, { templateName: 'Renamed', taxRate: 0, lineItems: [units] }, companyId);
    expect(await lineText(id)).toBe(before);
    expect(await tmpl(id)).toMatchObject({ subtotal: 1004, tax: 0, total: 1004, amounts_are: 'exclusive' });
  });

  it('changed, switched to Including, or sent as a new line, it is a 400 naming the line; nothing is written', async () => {
    const id = await plant();
    const before = await lineText(id);
    const cents = /^Line 1: use a price in cents \(2 decimals\)/;
    const refused = async (method: string, payload: unknown, why: RegExp) => {
      const r = await call(method, payload);
      expect(r.state.statusCode).toBe(400);
      expect((r.state.body as { error: { message: string } }).error.message).toMatch(why);
    };
    await refused('PUT', await versioned({ id, lineItems: [{ ...units, unitPrice: 1.005 }, fee] }), cents);
    await refused('PUT', await versioned({ id, amountsAre: 'inclusive', lineItems: [units, fee] }), cents);
    expect(await lineText(id)).toBe(before);
    const fresh = { templateName: 'Fresh', clientId: ctx.f.fx.customerId, frequency: 'monthly', nextRunDate: DATE };
    await refused('POST', { ...fresh, lineItems: [units] }, cents);
    await refused('POST', { ...fresh, lineItems: [{ ...units, quantity: 0.01, unitPrice: 0.4 }] }, /^Line 1: comes to less than a cent/);
  });
});
