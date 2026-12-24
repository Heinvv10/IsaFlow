/**
 * What an edit does to a recurring invoice template's lines, from ONE match of the sent lines to the stored ones
 * (recurringLineKey.matchTemplateLines), used by the save (recurringInvoiceLineVat) and the edit page
 * (recurringInvoices/recurringFormVat), so the page never shows figures the save does not write.
 *
 * UNCHANGED: the edit leaves every AMOUNT as stored: a line is the same by its quantity and unit price (recurringLineKey:
 * by value, no rounding), whatever its description, so such an edit bills what the template billed before, to the cent:
 *   UNTYPED stored template (LEGACY: no stored mode, amounts_are NULL, whatever its line JSON holds, a stray vatType
 *     key included; or no-VAT: amounts_are set and no line carries a type): the same
 *     number of lines, each resent with no type and matching a stored line, not as Including, and no header rate other
 *     than the stored one;
 *   TYPED (every line typed): the same number of lines, each matching a stored line of its type (a line described
 *     differently must name its type, which is then part of what it matches by), the stored mode, and no header rate (a
 *     header rate re-types every line).
 * A partly typed template is never unchanged. Whatever the company's VAT registration is now: an unchanged template is
 * kept, never re-priced or re-typed.
 *
 * LEFT: a sent line that is a stored line a new one could not be (recurringLineKey.lineProblem: more than 2 decimals,
 * under a cent) and is LEFT AS IT IS, whatever else the edit changes: its figures match, its VAT type (a legacy line's is
 * its template's one rate; a no-VAT line has none, which a header rate of 0 says too) and the mode are the stored ones.
 * It is billed as saved; any other line is held to lineProblem.
 *
 * TYPES: the VAT type a line sent WITHOUT one takes. A header rate's, where one is sent. Else a legacy template's: its
 * one rate; a no-VAT template's: undefined, none. A TYPED template's: the type of the stored line it is, and only where
 * EXACTLY ONE stored line and no other sent line have its description, quantity and price (templateLineKey). Else null: a
 * new or changed line, or one of several alike, has no type to keep, and the save asks for it, whatever order it is sent in.
 *
 * Pure: safe in a client bundle.
 */
import { normaliseVatType } from '../shared/vatTypes';
import { lineProblem, matchTemplateLines, templateLineKey, type TemplateLineFigures } from './recurringLineKey';
import type { AmountsAre } from './invoiceLineVatPricing';

export type TemplateSentLine = TemplateLineFigures;
export interface TemplateStoredLine extends TemplateLineFigures { taxAmount?: unknown }

const given = (v: unknown): boolean => v !== undefined && v !== null;

interface EditBasis { amountsAre: AmountsAre; storedMode: AmountsAre | null; taxRate?: number; storedTaxRate: number }

export interface TemplateEdit {
  /** Each sent line's stored line (its index), or null for a new or changed one. */
  matches: (number | null)[];
  unchanged: boolean;
  left: boolean[];
  types: (string | null | undefined)[];
}

const ofRate = (rate: number): string => (rate > 0 ? 'standard' : 'zero_rated');

export function compareTemplate(sent: readonly TemplateSentLine[], stored: readonly TemplateStoredLine[], opts: EditBasis): TemplateEdit {
  const { storedMode, taxRate } = opts;
  // A legacy template (no stored mode) is untyped whatever keys its lines carry.
  const untyped = storedMode === null || stored.every((s) => !given(s.vatType));
  /** A stored line's type; null on a no-VAT template. An untyped line of a partly typed one reads as its header rate. */
  const typeOf = (s: TemplateStoredLine): string | null =>
    (untyped && storedMode !== null ? null : untyped || !given(s.vatType) ? ofRate(opts.storedTaxRate) : normaliseVatType(s.vatType));

  const [sentKeys, storedKeys] = [sent.map(templateLineKey), stored.map(templateLineKey)];
  const once = (keys: readonly string[], key: string): boolean => keys.includes(key) && keys.indexOf(key) === keys.lastIndexOf(key);
  const types = sent.map((l, i): string | null | undefined => {
    if (given(l.vatType) || (untyped && storedMode !== null)) return undefined;
    if (taxRate !== undefined || untyped) return ofRate(taxRate ?? opts.storedTaxRate);
    const key = sentKeys[i]!;
    return once(sentKeys, key) && once(storedKeys, key) ? typeOf(stored[storedKeys.indexOf(key)]!) : null;
  });
  const matches = matchTemplateLines(sent.map((l, i) => (given(l.vatType) ? l : { ...l, vatType: types[i] })), stored, !untyped);

  const sameType = (l: TemplateSentLine, s: TemplateStoredLine): boolean => {
    const own = typeOf(s);
    if (given(l.vatType)) return normaliseVatType(l.vatType) === own;
    return taxRate === undefined || (own === null ? taxRate === 0 : ofRate(taxRate) === own);
  };
  const left = sent.map((l, i) => {
    const s = stored[matches[i] ?? -1];
    return !!s && lineProblem({ quantity: Number(s.quantity), unitPrice: Number(s.unitPrice) }) !== null
      && opts.amountsAre === (storedMode ?? 'exclusive') && sameType(l, s);
  });

  const unchanged = stored.length > 0 && sent.length === stored.length && matches.every((m) => m !== null) && (untyped
    ? opts.amountsAre !== 'inclusive' && !sent.some((l) => given(l.vatType)) && (taxRate === undefined || taxRate === opts.storedTaxRate)
    : stored.every((s) => given(s.vatType) && given(s.taxAmount)) && opts.amountsAre === storedMode && taxRate === undefined
      && sent.every((l, i) => sameType(l, stored[matches[i]!]!)));
  return { matches, unchanged, left, types };
}
