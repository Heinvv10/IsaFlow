/**
 * Which stored line of a recurring invoice template a sent line is, and the figures a template's line may hold: the
 * template's OWN rule (quotes, sales orders and the draft edits keep theirs, quoteEditLines / items/itemEditLines).
 *
 * MATCH. The quantity and the unit price are compared BY VALUE, with no rounding, as the run reads them: 1.5, "1.50" and
 * "1.5" are one number, ".005" is 0.005, and 1 000 x R1.005 changed to R1.01 is a change. A value that is no number (null,
 * '', true, NaN) matches no number. The description (trimmed, case-blind) only picks between lines of the same figures: it changes no
 * amount, so a line that is described differently is still that stored line.
 *
 * FIGURES. An invoice's item holds a quantity and a unit price of 2 decimals, so a new or changed line does too
 * (lineProblem). A line saved before that rule may hold more (isWide): left as it is, it is billed as it always was, its
 * quantity x price rounded once (billedLine), until it is changed.
 *
 * Pure: safe in a client bundle (the edit page asks the same rule, recurringTemplateUnchanged).
 */
import { normaliseVatType } from '../shared/vatTypes';
import { previewLineAmount } from './invoiceLineAmount';

const PLAIN = /^[+-]?(\d+(\.\d*)?|\.\d+)$/;

/**
 * Whether a SENT figure is a plain decimal: a finite number, or text of digits with an optional sign and point (spaces
 * around it allowed). Text in hex ('0x10') or with an exponent ('1e3'), '12abc' and a blank are not.
 */
export const isPlainDecimal = (v: unknown): boolean => (typeof v === 'string' ? PLAIN.test(v.trim()) : Number.isFinite(v));

export interface TemplateLineFigures { description?: unknown; quantity?: unknown; unitPrice?: unknown; vatType?: unknown }

const descOf = (d: unknown): string => (typeof d === 'string' ? d.trim().toLowerCase() : '');

/** A stored or sent figure's value as text; 'NaN' for one that is no number. */
const valueOf = (v: unknown): string =>
  String(typeof v === 'number' || (typeof v === 'string' && v.trim() !== '') ? Number(v) : Number.NaN);

export const templateLineKey = (l: TemplateLineFigures): string => JSON.stringify([descOf(l.description), valueOf(l.quantity), valueOf(l.unitPrice)]);

/** The figures alone. On a TYPED template the VAT type is one of them: a line sent with none is known by its description only. */
const figuresKey = (l: TemplateLineFigures, typed: boolean): string =>
  JSON.stringify([valueOf(l.quantity), valueOf(l.unitPrice), typed ? normaliseVatType(l.vatType) : null]);

/**
 * Each sent line's stored line (its index), or null; each stored line is taken once. First the lines that are the same in
 * all of it (on a TYPED template the VAT type too, so the order sent never decides which is kept), then those of the same
 * description and figures (another type), then those of the same figures only (a line described differently); in each
 * round the stored line in its own place first, then the first free one. It gives no line a type: compareTemplate does.
 */
export function matchTemplateLines(sent: readonly TemplateLineFigures[], stored: readonly TemplateLineFigures[], typed: boolean): (number | null)[] {
  const used = new Set<number>();
  const out: (number | null)[] = sent.map(() => null);
  const figures = (l: TemplateLineFigures) => figuresKey(l, typed);
  const whole = (l: TemplateLineFigures) => templateLineKey(l) + figures(l);
  for (const keyOf of [whole, templateLineKey, figures]) {
    const [a, b] = [sent.map(keyOf), stored.map(keyOf)];
    const take = (i: number, j: number) => { if (j >= 0) { used.add(j); out[i] = j; } };
    const free = (i: number, j: number) => b[j] === a[i] && !used.has(j);
    out.forEach((m, i) => { if (m === null && free(i, i)) take(i, i); });
    out.forEach((m, i) => { if (m === null) take(i, b.findIndex((_, j) => free(i, j))); });
  }
  return out;
}

interface Figures { quantity: number; unitPrice: number }
const wide = (n: number): boolean => Number.isFinite(n) && Number(n.toFixed(2)) !== n;

/** Whether the line's quantity or unit price holds more than 2 decimals. */
export const isWide = (l: Figures): boolean => wide(l.quantity) || wide(l.unitPrice);

/** The line as the invoice pricing takes it: a wide one as ONE unit at its amount, which that pricing cannot round again. */
export const billedLine = ({ quantity, unitPrice }: Figures): Figures =>
  (isWide({ quantity, unitPrice }) ? { quantity: 1, unitPrice: Math.round(quantity * unitPrice * 100) / 100 } : { quantity, unitPrice });

/** Why a new or changed line cannot be saved (after "Line N: "), or null. A price of 0 is a line at no charge. */
export function lineProblem(l: Figures): string | null {
  if (wide(l.unitPrice)) return 'use a price in cents (2 decimals), or a larger quantity unit, for example 4 x R1.00 instead of 1000 x R0.004.';
  if (wide(l.quantity)) return 'use a quantity with at most 2 decimals.';
  if (l.quantity > 0 && l.unitPrice > 0 && previewLineAmount(l.quantity, l.unitPrice, 0) === 0) return 'comes to less than a cent. Enter a higher quantity or price.';
  return null;
}
