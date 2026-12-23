/**
 * What makes a recurring invoice template's sent line the same as a stored one: the template's OWN rule (quotes, sales
 * orders and the draft edits keep theirs, quoteEditLines / items/itemEditLines). Compared: the description trimmed and
 * case-blind, the quantity and the unit price as EXACT decimals at every place the template's JSON holds, with no
 * rounding (a legacy template holds what its caller sent: 1 000 x R1.005 changed to R1.01 is a change). 1.5 and "1.50"
 * are the same number. A value that is not a finite number (null, '', true, NaN) keys as such and matches no number.
 *
 * Pure: safe in a client bundle (the edit page asks the same rule, recurringTemplateUnchanged).
 */
import { formatMoney } from '@/lib/money/formatMoney';
import { parseDecimal } from '../shared/functionalAmounts';

const PLAIN = /^[+-]?\d+(\.\d+)?$/;

/**
 * The number as an exact decimal text (trailing zeros dropped), or null when it is not a PLAIN decimal: a finite number
 * that prints as digits with an optional sign and point, or such a string (spaces around it allowed). Anything else (hex
 * such as '0x10', an exponent such as '1e3' or 1e21, '12abc', blank) is not a template figure.
 */
export function exactDecimal(v: unknown): string | null {
  const text = typeof v === 'number' ? (Number.isFinite(v) ? String(v) : '') : typeof v === 'string' ? v.trim() : '';
  if (!PLAIN.test(text)) return null;
  let { digits, scale } = parseDecimal(text.replace(/^\+/, ''));
  while (scale > 0 && digits % 10n === 0n) { digits /= 10n; scale -= 1; }
  return `${digits}e-${scale}`;
}

export interface TemplateLineFigures { description?: unknown; quantity?: unknown; unitPrice?: unknown }

const descOf = (d: unknown): string => (typeof d === 'string' ? d.trim().toLowerCase() : '');

export const templateLineKey = (l: TemplateLineFigures): string =>
  JSON.stringify([descOf(l.description), exactDecimal(l.quantity) ?? 'NaN', exactDecimal(l.unitPrice) ?? 'NaN']);

/**
 * Each sent line's stored line (its index) with the same key, or null: the stored line in its own place first, then the
 * first free one (so a re-order matches every line); each stored line is taken once.
 */
export function matchTemplateLines(sent: readonly TemplateLineFigures[], stored: readonly TemplateLineFigures[]): (number | null)[] {
  const keys = stored.map(templateLineKey);
  const used = new Set<number>();
  const out = sent.map((l, i) => {
    if (i < keys.length && keys[i] === templateLineKey(l)) { used.add(i); return i; }
    return null;
  });
  return out.map((m, i) => {
    if (m !== null) return m;
    const k = templateLineKey(sent[i]!);
    const j = keys.findIndex((s, x) => !used.has(x) && s === k);
    if (j < 0) return null;
    used.add(j);
    return j;
  });
}

/** The places a plain decimal holds (exactDecimal, trailing zeros dropped): 1.005 -> 3, 1.50 -> 1; 0 for anything else. */
function placesOf(v: unknown): number {
  const text = exactDecimal(v);
  return text === null ? 0 : Number(text.slice(text.indexOf('e-') + 2));
}

/**
 * A CHANGED edit of a LEGACY template re-prices every line in whole cents (the typed pricing, the run and the invoice
 * columns hold 2 places). A line the edit leaves as stored (it matches a stored line, matchTemplateLines) whose quantity or
 * unit price holds more than 2 decimals would then bill another amount than it does now without anyone changing it, so
 * the edit is refused at that line, in these words (the save, recurringInvoiceLineVat, and the edit page, which shows
 * it at the line). `lineNumber` = the number the form shows for sent line i. The amount it bills now is the legacy
 * run's: quantity x price rounded to the cent.
 */
export function subCentUntouchedLine(
  sent: readonly TemplateLineFigures[], stored: readonly TemplateLineFigures[], lineNumber: (i: number) => number,
): { index: number; message: string } | null {
  const matches = matchTemplateLines(sent, stored);
  for (let i = 0; i < sent.length; i += 1) {
    const j = matches[i];
    if (j === null || j === undefined) continue;
    const { quantity, unitPrice } = stored[j]!;
    const [qPlaces, pPlaces] = [placesOf(quantity), placesOf(unitPrice)];
    if (qPlaces <= 2 && pPlaces <= 2) continue;
    const [q, p] = [Number(quantity), Number(unitPrice)];
    const price = formatMoney(p, { decimals: Math.max(pPlaces, 2) });
    const what = qPlaces > 2 && pPlaces > 2 ? `a quantity and a price with more than 2 decimals (${q} x ${price})`
      : qPlaces > 2 ? `a quantity with more than 2 decimals (${q})` : `a price with more than 2 decimals (${price})`;
    const net = formatMoney(Math.round(q * p * 100) / 100);
    return {
      index: i,
      message: `Line ${lineNumber(i)} has ${what}. It is billed at ${net} now. Enter a quantity and a price in whole cents that give the `
        + `amount you want, for example 1 x ${net}.`,
    };
  }
  return null;
}
