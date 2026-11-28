/**
 * The New Quote modal's per-line VAT and request body: the invoice form's model (customer-invoices/formVat), so the
 * figures the modal shows are the figures the server stores (quoteLineTax prices with the same invoiceLineVatPricing,
 * VAT rounded on each line).
 *
 *   - each line carries its OWN VAT type (standard, zero_rated, exempt), picked in the VAT column, or none of its own
 *     (`vatType` absent): the customer's default chain at render (formVat.lineVatType), so it follows the customer;
 *   - prices are sent AS ENTERED with `amountsAre` (inclusive: VAT-inclusive; the server backs each line's VAT out);
 *   - every line sent names its `vatType` and no legacy `taxRate`, so the server never reads a type off a rate (the
 *     modal only creates: quotes have no edit screen, so no line carries a stored id);
 *   - a company not registered for VAT ('none') sends untyped lines, 'exclusive' and an explicit taxRate 0 on each line:
 *     the invoice form's rule (it sends header taxRate 0 and untyped items), the quote API having no header rate. The
 *     server stores no VAT for such a company; for one it reads as registered the lines are zero-rated, never its default
 *     chain, so what is stored is what was shown (no VAT). Only this mode sends a taxRate; a VAT mode never does.
 * The holds are the invoice form's: a customer, a quote date (with a VAT rate, for a VAT vendor: the server prices on
 * that date, and on today's when none is sent), a described line and no priced line without a description (it would be
 * dropped), no line pricing to under a cent, every priced line a type (vatTypeProblem), and no standard lines whose
 * VAT rounds to nothing (vatRoundsToNothingProblem).
 *
 * Pure: safe in a client bundle.
 */
import { numberLines } from '@/lib/lineNumbers';
import { isRatedDate } from '@/lib/vat/standardRate';
import { amountsAreFor, vatRoundsToNothingProblem, vatTypeProblem, type LineVatType, type LineVatTypeOrNone } from '@/components/accounting/customer-invoices/formVat';
import { pricesToNothing, pricesToNothingMessage, type TaxMode } from '@/components/accounting/customer-invoices/taxMode';
import type { AmountsAre } from '@/modules/accounting/services/ar/invoiceLineVatPricing';

export interface QuoteFormLine {
  key: string;
  description: string;
  quantity: number;
  unitPrice: number;
  /** The line's own type: absent = the customer's default chain; null = none yet (the line asks for one). */
  vatType?: string | null;
}

export interface QuoteFormHeader { clientId: string; customerName: string; quoteDate: string; expiryDate: string; notes: string }

export interface QuoteLinePayload { description: string; quantity: number; unitPrice: number; lineNo: number; vatType?: LineVatType; taxRate?: 0 }

export type QuoteBody = QuoteFormHeader & { amountsAre: AmountsAre; lines: QuoteLinePayload[] };

/** A line with a description (spaces alone are none): only such a line is sent, and every hold reads it the same way. */
const described = (l: QuoteFormLine): boolean => l.description.trim() !== '';

/**
 * Said before Create when a line that would be sent (described) is exempt, its own type or the customer's default:
 * the server refuses such a quote's sales order (assertOrderableVat: an order line has a rate only, so the line would
 * be invoiced zero-rated). Line numbers are the modal's rows. Only a VAT mode types lines, so 'none' never warns.
 */
export function exemptOrderNotice(lines: readonly QuoteFormLine[], mode: TaxMode, types: readonly LineVatTypeOrNone[]): string | undefined {
  if (mode === 'none') return undefined;
  const rows = lines.flatMap((l, i) => (described(l) && types[i] === 'exempt' ? [i + 1] : []));
  if (rows.length === 0) return undefined;
  const which = rows.length === 1 ? `Line ${rows[0]} is` : `Lines ${rows.join(', ')} are`;
  return `${which} exempt from VAT, so this quote converts to an invoice, not a sales order: a sales order cannot carry an exempt line yet.`;
}

/** The body Create sends, or the sentence saying why there is none yet (the modal shows it; nothing is sent). */
export function quoteBody(form: QuoteFormHeader, lines: readonly QuoteFormLine[], mode: TaxMode, types: readonly LineVatTypeOrNone[]):
  { body: QuoteBody } | { problem: string } {
  if (!form.clientId) return { problem: 'Select a customer' };
  if (!form.quoteDate) return { problem: 'Enter the quote date' };
  if (mode !== 'none' && !isRatedDate(form.quoteDate)) return { problem: 'The quote date is before VAT began: enter a later date' };
  const undescribed = lines.findIndex((l) => !described(l) && l.unitPrice !== 0);
  if (undescribed >= 0) return { problem: `Line ${undescribed + 1} needs a description` };
  const tooSmall = lines.find((l) => described(l) && pricesToNothing(l.unitPrice));
  if (tooSmall) return { problem: pricesToNothingMessage(tooSmall.description) };
  const kept = numberLines(lines.map((l, i) => ({ l, type: types[i] ?? null })), ({ l }) => described(l));
  if (kept.length === 0) return { problem: 'Add at least one line item' };
  if (mode !== 'none') {
    const shown = kept.map(({ l }) => l);
    const shownTypes = kept.map(({ type }) => type);
    const problem = vatTypeProblem(shown, shownTypes) ?? vatRoundsToNothingProblem(shown, shownTypes, mode, form.quoteDate);
    if (problem) return { problem };
  }
  return {
    body: {
      ...form, amountsAre: amountsAreFor(mode),
      lines: kept.map(({ l, type, lineNo }) => ({
        description: l.description, quantity: l.quantity, unitPrice: l.unitPrice, lineNo,
        ...(mode === 'none' ? { taxRate: 0 as const } : type ? { vatType: type } : {}),
      })),
    },
  };
}
