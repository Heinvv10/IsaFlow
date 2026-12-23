/**
 * What a recurring invoice template's line comes to: the quantity times the unit price AS ENTERED (every decimal the
 * template holds: 1 000 x R1.005 is R1 005.00), rounded ONCE to the cent, then the VAT on that amount, per line, in the
 * template's mode. The one rule of the save (recurringInvoiceLineVat), the run (recurringInvoiceRunVat) and the edit page
 * (recurringInvoices/recurringFormVat), so the figure shown is the figure stored and billed.
 *
 * Templates only. An invoice, a quote and a sales order round the quantity and the price to their 2-decimal columns
 * first (invoiceLineVatPricing). That pricing is reused here unchanged: a template line is handed to it as ONE unit at
 * its rounded amount (oneUnit), which it cannot round again.
 *
 * Pure: safe in a client bundle.
 */
import { lineAmount } from '../shared/vatLineAmounts';
import { priceInvoiceVat, type AmountsAre, type VatPricedHeader, type VatPricedLine } from './invoiceLineVatPricing';
import type { ResolvedLineVat } from './invoiceLineVatTypes';

interface TemplateFigures { quantity: number; unitPrice: number }

/** The line as the shared per-line pricing takes it. Throws NotADecimalError on a figure that is not finite. */
export const oneUnit = (l: TemplateFigures): TemplateFigures => ({ quantity: 1, unitPrice: lineAmount(l.quantity, l.unitPrice) });

/** priceInvoiceVat by the template's rule (see the header); each line answers its quantity and price as entered. */
export function priceRecurringVat(
  lines: readonly TemplateFigures[], vat: ResolvedLineVat, date: string, amountsAre: AmountsAre,
): { lines: VatPricedLine[]; header: VatPricedHeader } {
  const p = priceInvoiceVat(lines.map(oneUnit), vat, date, amountsAre);
  return { header: p.header, lines: p.lines.map((l, i) => ({ ...l, qty: lines[i]!.quantity, price: lines[i]!.unitPrice })) };
}
