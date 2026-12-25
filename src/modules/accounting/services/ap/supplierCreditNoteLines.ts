/** The page's supplier credit note lines: checked and priced for POST /api/accounting/supplier-credit-notes. */
import { VatRateDateError } from '@/lib/vat/standardRate';
import { DOCUMENT_LINE_VAT_TYPES, normaliseVatType } from '../shared/vatTypes';
import { lineAmount, vatDocumentTotals, vatLineAmounts, type VatLineAmounts } from '../shared/vatLineAmounts';

export type PricedCreditLines =
  | { error: string }
  | { subtotal: number; vat: number; total: number; taxRate: number };

export interface CreditLineInput { description: string; quantity: number; unitPrice: number; vatType?: unknown }

export function priceSupplierCreditLines(lineItems: CreditLineInput[], creditDate: string): PricedCreditLines {
  // W1 family (P2.1): negative/zero lines invert the CN's GL at approve.
  for (const li of lineItems) {
    if (li === null || typeof li !== 'object') return { error: 'Each line item must be an object' };
    if (!(Number(li.quantity) > 0)) return { error: 'Line quantities must be positive' };
    if (Number(li.unitPrice) < 0) return { error: 'Line unit prices cannot be negative' };
    // NaN passes both tests above, and Infinity the first: either would throw in the pricing below (a 500).
    if (typeof li.quantity !== 'number' || typeof li.unitPrice !== 'number'
        || !Number.isFinite(li.quantity) || !Number.isFinite(li.unitPrice)
        || Math.abs(li.quantity) >= 1e12 || Math.abs(li.unitPrice) >= 1e12) {
      return { error: 'Line quantities and unit prices must be numbers' };
    }
    // credit_notes.subtotal is numeric(15,2): a line that large overflows the INSERT (22003, a 500).
    if (li.quantity * li.unitPrice >= 1e12) return { error: 'A line amount is too large' };
  }
  // VAT per line, by the line's VAT type at the rate of the credit date (shared/vatLineAmounts). A line naming
  // no type is standard, as every line was before the type was read.
  const vatTypes = lineItems.map((li) => (li.vatType == null ? 'standard' : normaliseVatType(li.vatType)));
  // 'no_vat' too: an opening balance bill whose VAT was never claimed.
  const allowed: readonly string[] = [...DOCUMENT_LINE_VAT_TYPES, 'no_vat'];
  const badLine = vatTypes.findIndex((t) => !t || !allowed.includes(t));
  if (badLine >= 0) return { error: `Line ${badLine + 1}: unknown VAT type. Use one of ${allowed.join(', ')}.` };
  let lines: VatLineAmounts[];
  try {
    lines = lineItems.map((li, i) => vatLineAmounts(lineAmount(li.quantity, li.unitPrice), vatTypes[i]!, creditDate));
  } catch (err) {
    if (err instanceof VatRateDateError) return { error: 'creditDate must be a date (YYYY-MM-DD)' };
    throw err;
  }
  const totals = vatDocumentTotals(lines);
  // numeric(15,2): many lines each under the line cap can still overflow the note's own columns.
  if (totals.total >= 1e13) return { error: 'The credit note total is too large' };
  // The header has one rate column: the rate of the note's rated lines, 0 when it has none. On a note mixing
  // rated and unrated lines tax_amount is NOT tax_rate × subtotal, so readers that print the rate beside the
  // VAT label go through vatTotalLabel, and the journal posts tax_amount.
  const taxRate = Math.max(0, ...lines.map((l) => l.ratePct));
  return { subtotal: totals.subtotal, vat: totals.vat, total: totals.total, taxRate };
}
