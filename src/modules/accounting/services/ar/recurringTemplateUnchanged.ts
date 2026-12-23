/**
 * The ONE "this edit leaves the template as stored" rule of a recurring invoice template, used by the save
 * (recurringInvoiceLineVat) and the edit page (recurringInvoices/recurringFormVat.untouched), so the page never shows
 * figures the save does not write. "As stored" is every AMOUNT as stored: a line is the same by its quantity and unit price
 * (recurringLineKey: by value, no rounding), whatever its description, so an edit that changes no amount bills what the
 * template billed before, to the cent:
 *   UNTYPED stored template (LEGACY: no stored mode, amounts_are NULL, whatever its line JSON holds, a stray vatType
 *     key included; or no-VAT: amounts_are set and no line carries a type): the same
 *     number of lines, each resent with no type and matching a stored line, not as Including, and no header rate other
 *     than the stored one;
 *   TYPED (every line typed): the same number of lines, each matching a stored line and naming no other type (a line
 *     described differently must name its type, which is then part of what it matches by), the stored mode, and no
 *     header rate (a header rate re-types every line).
 * A partly typed template is never unchanged. Whatever the company's VAT registration is now: an unchanged template is
 * kept, never re-priced or re-typed. Answers the stored line of each sent line (its index), or null for a change.
 *
 * Pure: safe in a client bundle.
 */
import { normaliseVatType } from '../shared/vatTypes';
import { lineProblem, matchTemplateLines, type TemplateLineFigures } from './recurringLineKey';
import type { AmountsAre } from './invoiceLineVatPricing';

export type TemplateSentLine = TemplateLineFigures;
export interface TemplateStoredLine extends TemplateLineFigures { taxAmount?: unknown }

const given = (v: unknown): boolean => v !== undefined && v !== null;

interface EditBasis { amountsAre: AmountsAre; storedMode: AmountsAre | null; taxRate?: number; storedTaxRate: number }

/** A legacy template (no stored mode) is untyped whatever keys its lines carry. */
const isUntyped = (stored: readonly TemplateStoredLine[], opts: EditBasis): boolean =>
  opts.storedMode === null || stored.every((s) => !given(s.vatType));

const ofRate = (rate: number): string => (rate > 0 ? 'standard' : 'zero_rated');

/**
 * Each sent line that is a stored line a new one could not be (recurringLineKey.lineProblem: more than 2 decimals, under a
 * cent) LEFT AS IT IS, whatever else the edit changes: its figures match, its VAT type (a legacy line's is its template's
 * one rate) and the mode are the stored ones. Such a line is billed as saved; any other is held to lineProblem.
 */
export function oldLinesLeft(sent: readonly TemplateSentLine[], stored: readonly TemplateStoredLine[], opts: EditBasis): boolean[] {
  const untyped = isUntyped(stored, opts);
  const matches = matchTemplateLines(sent, stored, !untyped);
  return sent.map((l, i) => {
    const s = stored[matches[i] ?? -1];
    if (!s || !lineProblem({ quantity: Number(s.quantity), unitPrice: Number(s.unitPrice) }) || opts.amountsAre !== (opts.storedMode ?? 'exclusive')) return false;
    const type = given(l.vatType) ? normaliseVatType(l.vatType) : opts.taxRate === undefined ? null : ofRate(opts.taxRate);
    return type === null || type === (untyped ? (opts.storedMode === null ? ofRate(opts.storedTaxRate) : null) : normaliseVatType(s.vatType));
  });
}

export function templateLinesUnchanged(
  sent: readonly TemplateSentLine[], stored: readonly TemplateStoredLine[], opts: EditBasis,
): number[] | null {
  if (stored.length === 0 || sent.length !== stored.length) return null;
  const untyped = isUntyped(stored, opts);
  if (untyped) {
    if (opts.amountsAre === 'inclusive' || sent.some((l) => given(l.vatType))) return null;
    if (opts.taxRate !== undefined && opts.taxRate !== opts.storedTaxRate) return null;
  } else {
    if (!stored.every((s) => given(s.vatType) && given(s.taxAmount))) return null;
    if (opts.storedMode === null || opts.amountsAre !== opts.storedMode || opts.taxRate !== undefined) return null;
  }
  const matches = matchTemplateLines(sent, stored, !untyped);
  const same = sent.every((l, i) => {
    const j = matches[i];
    if (j === null || j === undefined) return false;
    return untyped || !given(l.vatType) || normaliseVatType(l.vatType) === normaliseVatType(stored[j]!.vatType);
  });
  return same ? matches as number[] : null;
}
