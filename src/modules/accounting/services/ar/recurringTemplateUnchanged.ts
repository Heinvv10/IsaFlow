/**
 * The ONE "this edit leaves the template as stored" rule of a recurring invoice template, used by the save
 * (recurringInvoiceLineVat) and the edit page (recurringInvoices/recurringFormVat.untouched), so the page never shows
 * figures the save does not write:
 *   UNTYPED stored template (no line carries a type: legacy, amounts_are NULL; or no-VAT, amounts_are set): the lines
 *     resent with no type, each identical to its match (quoteEditLines.legacyLinesUnchanged), never as Including;
 *   TYPED: the lines resent with their types and the stored mode (quoteEditLines.typedLinesUnchanged).
 * "Identical" is quoteEditLines' (trimmed, case-blind description, quantity, 2dp price), matched by matchQuoteLines.
 * Whatever the company's VAT registration is now: an unchanged template is kept, never re-priced or re-typed.
 *
 * Pure: safe in a client bundle.
 */
import { legacyLinesUnchanged, typedLinesUnchanged, type LineMatch, type SentQuoteLine, type StoredQuoteVatLine } from './quoteEditLines';
import type { AmountsAre } from './invoiceLineVatPricing';

export function templateLinesUnchanged(
  sent: readonly SentQuoteLine[], stored: readonly StoredQuoteVatLine[], matches: readonly (LineMatch | null)[],
  amountsAre: AmountsAre, storedMode: AmountsAre | null,
): boolean {
  if (stored.length > 0 && stored.every((s) => s.vatType == null)) return legacyLinesUnchanged(sent, stored, matches, amountsAre);
  return storedMode !== null && typedLinesUnchanged(sent, stored, matches, amountsAre, storedMode);
}
