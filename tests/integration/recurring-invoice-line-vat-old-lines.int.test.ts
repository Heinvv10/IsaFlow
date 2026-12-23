/**
 * A recurring invoice template saved before per-line VAT with a unit price of more than 2 decimals, against real
 * PostgreSQL: one line left as saved beside one changed in cents. The page's own body saves it, and two runs agree on
 * every surface: the edit page's grid, the invoice's rows and header, the PDF's text and the posted journal.
 * A new line, or that line changed, is refused by its number and nothing is written.
 *
 * Disposable databases only.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { formTotals } from '@/components/accounting/customer-invoices/formVat';
import { billedTemplateLine, loadedTemplate, templateLinesBody, templateLineNotes } from '@/components/accounting/recurringInvoices/recurringFormVat';
import { generateInvoicePdf } from '@/modules/accounting/services/ar/invoicePdfBuilder';
import { runRecurringInvoice } from '@/modules/accounting/services/ar/recurringInvoiceRun';
import recurringInvoices from '../../pages/api/accounting/recurring-invoices';
import { isDisposableDb } from '../helpers/assertDisposableDb';
import { inTx } from './helpers/l1FifoFixture';
import { journalLegs, L } from './helpers/lineVatFixture';
import {
  URL, due, invHead, invLines, lineText, pick, plantLegacy, setupRecurringVat, teardownRecurringVat, versioned, type RecurringVatCtx,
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
