/**
 * Which stored line of a recurring invoice template a sent line is: the template's OWN rule (quotes, sales orders and the
 * draft edits keep theirs, quoteEditLines / items/itemEditLines). The quantity and the unit price are compared BY VALUE,
 * with no rounding, as the run reads them: 1.5, "1.50" and "1.5" are one number, ".005" is 0.005, and 1 000 x R1.005
 * changed to R1.01 is a change (a template holds what its caller sent). A value that is no number (null, '', true, NaN)
 * matches no number. The description (trimmed, case-blind) only picks between lines of the same figures: it changes no
 * amount, so a line that is described differently is still that stored line.
 *
 * Pure: safe in a client bundle (the edit page asks the same rule, recurringTemplateUnchanged).
 */
import { normaliseVatType } from '../shared/vatTypes';

const PLAIN = /^[+-]?(\d+(\.\d*)?|\.\d+)$/;

/**
 * Whether a SENT figure is a plain decimal: a finite number that prints as digits with an optional sign and point, or
 * such a string (spaces around it allowed). Hex ('0x10'), an exponent ('1e3', 1e21), '12abc' and a blank are not.
 */
export const isPlainDecimal = (v: unknown): boolean =>
  PLAIN.test(typeof v === 'number' ? String(v) : typeof v === 'string' ? v.trim() : '');

export interface TemplateLineFigures { description?: unknown; quantity?: unknown; unitPrice?: unknown; vatType?: unknown }

const descOf = (d: unknown): string => (typeof d === 'string' ? d.trim().toLowerCase() : '');

/** A stored or sent figure's value as text; 'NaN' for one that is no number. */
const valueOf = (v: unknown): string =>
  String(typeof v === 'number' || (typeof v === 'string' && v.trim() !== '') ? Number(v) : Number.NaN);

export const templateLineKey = (l: TemplateLineFigures): string => JSON.stringify([descOf(l.description), valueOf(l.quantity), valueOf(l.unitPrice)]);

/** The figures alone. On a TYPED template the VAT type is one of them: a line sent with none is known by its description only. */
function figuresKey(l: TemplateLineFigures, typed: boolean): string | null {
  const type = typed ? normaliseVatType(l.vatType) : null;
  return typed && type === null ? null : JSON.stringify([valueOf(l.quantity), valueOf(l.unitPrice), type]);
}

/**
 * Each sent line's stored line (its index), or null; each stored line is taken once. First the lines of the same
 * description and figures, then those of the same figures only (a line described differently); in each round the stored
 * line in its own place first, then the first free one (so a re-order matches every line).
 */
export function matchTemplateLines(sent: readonly TemplateLineFigures[], stored: readonly TemplateLineFigures[], typed: boolean): (number | null)[] {
  const used = new Set<number>();
  const out: (number | null)[] = sent.map(() => null);
  for (const keyOf of [templateLineKey, (l: TemplateLineFigures) => figuresKey(l, typed)]) {
    const [a, b] = [sent.map(keyOf), stored.map(keyOf)];
    const take = (i: number, j: number) => { if (j >= 0) { used.add(j); out[i] = j; } };
    const free = (i: number, j: number) => a[i] !== null && b[j] === a[i] && !used.has(j);
    out.forEach((m, i) => { if (m === null && free(i, i)) take(i, i); });
    out.forEach((m, i) => { if (m === null) take(i, b.findIndex((_, j) => free(i, j))); });
  }
  return out;
}
