/**
 * The per-line VAT holds a quote's and a sales order's form share (customer-quotes/quoteFormVat,
 * customer-sales-orders/salesOrderFormVat): the invoice form's model (customer-invoices/formVat), so the figures a modal
 * shows are the figures the server stores. Each document maps the kept lines to its own request shape.
 *
 * Holds, in order: a document date (with a VAT rate, for a VAT vendor: the server prices on it), no priced line without
 * a description (it would be dropped), no line pricing to under a cent, a described line, every line a type
 * (vatTypeProblem) and no standard line whose VAT rounds to nothing (vatRoundsToNothingProblem). A company not
 * registered for VAT ('none') is held to none of the VAT rules. A document that multiplies its price as entered (a
 * recurring template) passes `priced`, each line as it is priced: its holds are then judged on that amount.
 *
 * Pure: safe in a client bundle.
 */
import { numberLines } from '@/lib/lineNumbers';
import { isRatedDate } from '@/lib/vat/standardRate';
import { amountsAreFor, vatRoundsToNothingProblem, vatTypeProblem, type LineVatTypeOrNone } from '@/components/accounting/customer-invoices/formVat';
import { pricesToNothing, pricesToNothingMessage, type TaxMode } from '@/components/accounting/customer-invoices/taxMode';
import type { AmountsAre } from '@/modules/accounting/services/ar/invoiceLineVatPricing';

export interface VatFormLine {
  key: string;
  description: string;
  quantity: number;
  unitPrice: number;
  /** The line's own type: absent = the customer's default chain; null = none yet (the line asks for one). */
  vatType?: string | null;
}

/** A line with a description (spaces alone are none): only such a line is sent, and every hold reads it the same way. */
export const described = (l: VatFormLine): boolean => l.description.trim() !== '';

/** The lines that would be sent with their type and form number, and the mode they are priced in; or why none can be. */
export function heldVatLines<L extends VatFormLine>(lines: readonly L[], mode: TaxMode, types: readonly LineVatTypeOrNone[], date: string, doc: string,
  priced?: (l: L) => L):
  { amountsAre: AmountsAre; kept: { l: L; type: LineVatTypeOrNone; lineNo: number }[] } | { problem: string } {
  if (!date) return { problem: `Enter the ${doc} date` };
  if (mode !== 'none' && !isRatedDate(date)) return { problem: `The ${doc} date is before VAT began: enter a later date` };
  const undescribed = lines.findIndex((l) => !described(l) && l.unitPrice !== 0);
  if (undescribed >= 0) return { problem: `Line ${undescribed + 1} needs a description` };
  const nothing = (l: L) => (priced ? l.quantity > 0 && l.unitPrice > 0 && priced(l).unitPrice === 0 : pricesToNothing(l.unitPrice));
  const tooSmall = lines.find((l) => described(l) && nothing(l));
  if (tooSmall) return { problem: pricesToNothingMessage(tooSmall.description) };
  const kept = numberLines(lines.map((l, i) => ({ l, type: types[i] ?? null })), ({ l }) => described(l));
  if (kept.length === 0) return { problem: 'Add at least one line item' };
  if (mode !== 'none') {
    const shown = kept.map(({ l }) => l);
    const shownTypes = kept.map(({ type }) => type);
    const problem = vatTypeProblem(shown, shownTypes) ?? vatRoundsToNothingProblem(priced ? shown.map(priced) : shown, shownTypes, mode, date);
    if (problem) return { problem };
  }
  return { amountsAre: amountsAreFor(mode), kept };
}
