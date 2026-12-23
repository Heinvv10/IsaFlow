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
 *   TYPED (every line typed): the same number of lines, each matching a stored line and naming no other type (a line
 *     described differently must name its type, which is then part of what it matches by), the stored mode, and no
 *     header rate (a header rate re-types every line).
 * A partly typed template is never unchanged. Whatever the company's VAT registration is now: an unchanged template is
 * kept, never re-priced or re-typed.
 *
 * LEFT: a sent line that is a stored line a new one could not be (recurringLineKey.lineProblem: more than 2 decimals,
 * under a cent) and is LEFT AS IT IS, whatever else the edit changes: its figures match, its VAT type (a legacy line's is
 * its template's one rate; a no-VAT line has none, which a header rate of 0 says too) and the mode are the stored ones.
 * It is billed as saved; any other line is held to lineProblem.
 *
 * TYPES: the VAT type a line sent WITHOUT one keeps (undefined: none, the default chain; null: it cannot be told, the
 * save asks for it). A legacy template's line: its template's one rate. A typed template's, in this order: every other
 * line in its own place and this one described as the line in its place: that line's type; the line it matches, unless a
 * free twin of it has another type; the one type of the stored lines of its description, one of them free; else none if
 * the template holds only standard lines. Never the type of a line another sent line matched, unless both are one type.
 *
 * Pure: safe in a client bundle.
 */
import { normaliseVatType } from '../shared/vatTypes';
import { descOf, lineProblem, matchTemplateLines, templateLineKey, type TemplateLineFigures } from './recurringLineKey';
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
  const matches = matchTemplateLines(sent, stored, !untyped);
  /** A stored line's type; null on a no-VAT template. An untyped line of a partly typed one reads as its header rate. */
  const typeOf = (s: TemplateStoredLine): string | null =>
    (untyped && storedMode !== null ? null : untyped || !given(s.vatType) ? ofRate(opts.storedTaxRate) : normaliseVatType(s.vatType));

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

  const free = (j: number): boolean => !matches.includes(j);
  const moved = matches.filter((m, i) => m !== i).length;
  const inPlace = sent.length === stored.length && moved <= 1;
  const types = sent.map((l, i): string | null | undefined => {
    if (given(l.vatType) || (untyped && storedMode !== null)) return undefined;
    if (untyped) return ofRate(opts.storedTaxRate);
    if (inPlace && descOf(l.description) === descOf(stored[i]!.description)) return typeOf(stored[i]!);
    const m = stored[matches[i] ?? -1];
    if (m) return stored.some((s, j) => free(j) && templateLineKey(s) === templateLineKey(m) && typeOf(s) !== typeOf(m)) ? null : typeOf(m);
    const twins = stored.flatMap((s, j) => (descOf(s.description) === descOf(l.description) ? [j] : []));
    const kinds = new Set(twins.map((j) => typeOf(stored[j]!)));
    if (twins.some(free) && kinds.size === 1) return [...kinds][0]!;
    return stored.every((s) => typeOf(s) === 'standard') ? undefined : null;
  });
  return { matches, unchanged, left, types };
}
