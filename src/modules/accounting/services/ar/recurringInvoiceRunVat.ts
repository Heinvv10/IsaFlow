/**
 * What a recurring invoice RUN mints from a template written since migration 1068 (amounts_are set), decided before the
 * run writes anything. A LEGACY template (amounts_are NULL) is `{ kind: 'legacy' }`: recurringInvoiceRun mints it
 * exactly as before 1068 (one header rate over its lines), whatever keys its JSON carries.
 *
 *   TYPED (every line has vatType + taxAmount): each line keeps its stored type and unit price and the template's mode,
 *     priced at the INVOICE date by the invoice's own pricing (invoiceLineVatPricing.priceInvoiceVat; a line saved with
 *     more than 2 decimals at its amount, recurringLineKey.billedLine) and held to the poster's check (assertPricedPostable), as a typed sales order converts (quoteInvoiceVat.sourceInvoiceVat). On the
 *     rate the template was saved at that is its stored figures exactly; across a change of the statutory rate the
 *     invoice charges the rate on its own date (an exclusive line keeps its net, an inclusive one its gross), logged.
 *     A company no longer registered for VAT cannot invoice a standard line (INVOICE_VAT_NOT_REGISTERED); its
 *     zero-rated / exempt lines mint untyped, as its invoices are written.
 *   NO VAT (no line typed: written for a company not registered for VAT): untyped at rate 0. Refused once the company IS
 *     registered (INVOICE_LINE_VAT_REFUSED): a VAT vendor's invoice with no VAT types would bill its standard-rated
 *     supplies VAT-free every period. The template must be edited and saved with its types.
 *   Partly typed: refused (neither shape can carry it).
 *
 * The stored aggregate check (the legacy arm's assertAggregateAgrees, for these shapes): the stored header must foot to
 * the stored lines exactly, each stored line's price-side figure (exclusive: its net; inclusive: its gross) must be what
 * its quantity and unit price come to, and where the line's rate has not moved its stored VAT must be the VAT it prices
 * to. So a template whose figures were edited without its lines (or the reverse) is refused (RECURRING_INVOICE_TEMPLATE_
 * INVALID: re-save it), while a rate change alone is not. A NO-VAT template's stored header must be its lines at 0.
 */
import { log } from '@/lib/logger';
import type { DbRow } from '@/lib/neon';
import { assertPricedPostable, invoiceVatParties, resolveInvoiceVat } from './invoiceLineVatDefaults';
import { priceInvoiceVat, type AmountsAre, type VatPricedHeader, type VatPricedLine } from './invoiceLineVatPricing';
import { InvoiceLineVatRefusal, InvoiceVatNotRegisteredRefusal, storedLineVatType, type DocumentLineVatType } from './invoiceLineVatTypes';
import { lineVatShape } from './invoiceVatLegs';
import { assertAggregateAgrees, parseLineItems, RecurringInvoiceTemplateError } from './recurringInvoiceTemplate';
import { exactCents } from '../shared/vatLineAmounts';
import { storedLineItems } from './recurringInvoiceLineVat';
import { billedLine } from './recurringLineKey';

export type RecurringRunVat =
  | { kind: 'legacy' }
  | { kind: 'priced'; header: VatPricedHeader; lines: (VatPricedLine & { description: string })[] };

interface TypedFigures { vatType: DocumentLineVatType; amount: number; taxAmount: number; taxRate: number }

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** Each stored line's VAT fields: null for an untyped line; refused when a typed line's are not readable. */
function storedFigures(id: string, raw: unknown): (TypedFigures | null)[] {
  return storedLineItems(raw).map((l, i) => {
    if (l.vatType === undefined && l.taxAmount === undefined) return null;
    const type = typeof l.vatType === 'string' ? storedLineVatType(l.vatType, l.taxRate) : null;
    if (!type || !finite(l.amount) || !finite(l.taxAmount) || !finite(l.taxRate)) {
      throw new RecurringInvoiceTemplateError(`Recurring invoice ${id} line ${i + 1}: its VAT type and figures cannot be read. `
        + 'Re-save the template before running it.');
    }
    return { vatType: type, amount: l.amount, taxAmount: l.taxAmount, taxRate: l.taxRate };
  });
}

const disagree = (id: string, what: string): RecurringInvoiceTemplateError => new RecurringInvoiceTemplateError(
  `Recurring invoice ${id} totals disagree with its lines: ${what}. Re-save the template before running it.`);

/** See the header: the stored figures foot, each line's price-side figure is its own, its VAT too where the rate held. */
function assertTypedAgrees(id: string, ri: DbRow, stored: readonly TypedFigures[], priced: readonly VatPricedLine[], mode: AmountsAre): void {
  const sum = (f: (s: TypedFigures) => number) => stored.reduce((t, s) => t + exactCents(f(s)), 0);
  const [net, vat] = [sum((s) => s.amount), sum((s) => s.taxAmount)];
  if (net !== exactCents(Number(ri.subtotal))) throw disagree(id, `its lines' net comes to ${(net / 100).toFixed(2)}, the template's subtotal is ${Number(ri.subtotal).toFixed(2)}`);
  if (vat !== exactCents(Number(ri.tax_amount))) throw disagree(id, `its lines' VAT comes to ${(vat / 100).toFixed(2)}, the template's VAT is ${Number(ri.tax_amount).toFixed(2)}`);
  if (net + vat !== exactCents(Number(ri.total_amount))) throw disagree(id, `its subtotal and VAT come to ${((net + vat) / 100).toFixed(2)}, the template's total is ${Number(ri.total_amount).toFixed(2)}`);
  stored.forEach((s, i) => {
    const p = priced[i]!;
    const pVat = exactCents(p.taxAmount ?? 0);
    const side = mode === 'inclusive'
      ? [exactCents(s.amount) + exactCents(s.taxAmount), exactCents(p.amount) + pVat] : [exactCents(s.amount), exactCents(p.amount)];
    if (side[0] !== side[1]) throw disagree(id, `line ${i + 1}'s stored amount is not its quantity times its unit price`);
    if (p.taxRate === s.taxRate && pVat !== exactCents(s.taxAmount)) throw disagree(id, `line ${i + 1}'s stored VAT is not the VAT it charges`);
  });
}

/** What a run of the template mints (see the header). Throws before any write. `invoiceDate` = the date the run writes. */
export async function recurringRunVat(companyId: string, id: string, ri: DbRow, invoiceDate: string): Promise<RecurringRunVat> {
  if (ri.amounts_are == null) return { kind: 'legacy' };
  const mode: AmountsAre = ri.amounts_are === 'inclusive' ? 'inclusive' : 'exclusive';
  const base = parseLineItems(id, ri.line_items);
  const figures = storedFigures(id, ri.line_items);
  const shape = lineVatShape(figures.map((f) => ({ vatType: f?.vatType ?? null, taxAmount: f?.taxAmount ?? null })));
  if (shape === 'partial') {
    throw new RecurringInvoiceTemplateError(`Recurring invoice ${id}: some of its lines carry a VAT type and some do not. `
      + 'Edit the template and save it again so every line is priced by its VAT type.');
  }
  const qtyPrice = base.map(billedLine);
  const clientId = ri.client_id ? String(ri.client_id) : null;
  const withDescriptions = (p: { lines: VatPricedLine[]; header: VatPricedHeader }): RecurringRunVat =>
    ({ kind: 'priced', header: p.header, lines: p.lines.map((l, i) => ({ ...l, qty: base[i]!.quantity, price: base[i]!.unitPrice, description: base[i]!.description })) });

  if (shape === 'legacy') {
    if ((await invoiceVatParties(companyId, clientId)).registered) {
      throw new InvoiceLineVatRefusal(`Recurring invoice ${id} was saved without VAT, when this company was not registered for VAT, `
        + 'but it is now registered for VAT: edit the template and give each line its VAT type before it runs again.');
    }
    const p = priceInvoiceVat(qtyPrice, { typed: false }, invoiceDate, 'exclusive');
    assertAggregateAgrees(id, { subtotal: p.header.subtotal, taxAmount: p.header.tax, totalAmount: p.header.total }, ri, base.length);
    return withDescriptions(p);
  }

  const typed = figures as TypedFigures[];
  const vat = await resolveInvoiceVat(companyId, clientId, {
    invoiceDate, headerTaxRate: undefined, lines: typed.map((f) => ({ vatType: f.vatType })), label: (i) => `line ${i + 1}`, document: 'recurring invoice',
  }).catch((err: unknown) => {
    if (!(err instanceof InvoiceVatNotRegisteredRefusal)) throw err;
    throw new InvoiceVatNotRegisteredRefusal(`Recurring invoice ${id} charges VAT, but this company is no longer registered for VAT, `
      + 'so its invoices carry none: the template cannot be invoiced as priced. Edit the template and save it again without VAT.');
  });
  const p = priceInvoiceVat(qtyPrice, vat, invoiceDate, mode);
  assertPricedPostable(p, invoiceDate);
  assertTypedAgrees(id, ri, typed, p.lines, mode);
  if (exactCents(p.header.total) !== exactCents(Number(ri.total_amount)) || exactCents(p.header.tax) !== exactCents(Number(ri.tax_amount))) {
    log.warn('Recurring invoice minted at the VAT on the invoice date, not the template\'s stored figures', {
      recurringId: id, invoiceDate, templateTotal: Number(ri.total_amount), invoiced: p.header.total,
    }, 'recurringInvoiceRunVat');
  }
  return withDescriptions(p);
}
