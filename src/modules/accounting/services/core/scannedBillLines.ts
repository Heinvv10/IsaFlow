/**
 * The lines stored for a scanned bill that the scan read lines for. They add up to the header: net of VAT, with the VAT
 * per line adding up to the header VAT. A line's class is taken only where the scan gives one for every line and they
 * reproduce the header VAT; otherwise the bill is one line "As per invoice" at the header figures. Nothing is guessed.
 * Pure. The header is never changed here.
 */
import type { ExtractedLineItem } from '../../types/documentCapture.types';

export type ScannedClass = NonNullable<ExtractedLineItem['vatClassification']>;

export interface ScannedLine {
  description: string;
  quantity: number;
  unitPrice: number;
  taxRate: number;
  taxAmount: number;
  lineTotal: number;
  /** Null on the one line that stands for a mix of classes: no class is right for it. */
  vatClassification: ScannedClass | null;
}

export interface ScannedHeader { total: number; vat: number; rate: number }

/** `checkVat`: the lines could not be made out with certainty, and the bill says so. */
export interface ScannedBillLines { lines: ScannedLine[]; checkVat: boolean }

export const CHECK_LINE_VAT_NOTE = 'Check the VAT per line.';

const cents = (rand: number): number => Math.round(rand * 100);
const sum = (values: number[]): number => values.reduce((total, v) => total + v, 0);
const taxed = (c: ScannedClass | null): boolean => c === 'standard' || c === 'capital';

/** The largest of the chosen positions takes what rounding left over. */
function settle(values: number[], target: number, among: number[]): void {
  if (among.length === 0) return;
  const largest = among.reduce((best, i) => (values[i]! > values[best]! ? i : best));
  values[largest]! += target - sum(values);
}

interface Read { amounts: number[]; inclusive: boolean; fromUnitPrice: boolean }

/**
 * What the lines add up to: the net (kept as they are) or the total (printed with VAT). Each line is read from quantity x
 * unit price or from its total, whichever series adds up. Null when neither does.
 */
function readAmounts(items: ExtractedLineItem[], total: number, net: number): Read | null {
  const byPrice = items.map((i) => (i.unitPrice == null ? cents(i.total ?? 0) : cents((i.quantity ?? 1) * i.unitPrice)));
  const byTotal = items.map((i, n) => (i.total == null ? byPrice[n]! : cents(i.total)));
  const slack = Math.max(2, items.length);
  const adds = (amounts: number[], target: number) => Math.abs(sum(amounts) - target) <= slack;
  for (const [target, inclusive] of [[net, false], [total, true]] as const) {
    if (adds(byPrice, target)) return { amounts: byPrice, inclusive, fromUnitPrice: true };
    if (adds(byTotal, target)) return { amounts: byTotal, inclusive, fromUnitPrice: false };
  }
  return null;
}

/** Each line's class where it is certain, else null. */
function classesOf(items: ExtractedLineItem[], read: Read, vat: number, net: number, rate: number): ScannedClass[] | null {
  const own = items.map((i) => i.vatClassification);
  if (vat === 0) return own.map((c) => (c === 'exempt' ? 'exempt' : 'zero_rated'));
  // The header VAT is the rate on the whole net: every line carries it, whatever the scan said of one.
  if (Math.abs(vat - Math.round(net * rate / 100)) <= Math.max(1, items.length)) return own.map((c) => (c === 'capital' ? 'capital' : 'standard'));
  if (own.some((c) => c === null)) return null;
  const rated = read.amounts.filter((_, i) => taxed(own[i]!));
  const vatOn = (amount: number) => Math.round(read.inclusive ? amount * rate / (100 + rate) : amount * rate / 100);
  const agrees = [vatOn(sum(rated)), sum(rated.map(vatOn))].some((expected) => Math.abs(expected - vat) <= 1);
  return agrees ? (own as ScannedClass[]) : null;
}

/** The one line a bill is stored as when its lines cannot be made out. */
function asPerInvoice(net: number, vat: number, rate: number): ScannedBillLines {
  const whole = Math.abs(vat - Math.round(net * rate / 100)) <= 1;
  return {
    checkVat: true,
    lines: [{
      description: 'As per invoice', quantity: 1, unitPrice: net / 100, lineTotal: net / 100, taxAmount: vat / 100,
      taxRate: vat === 0 ? 0 : rate, vatClassification: vat === 0 ? 'zero_rated' : whole ? 'standard' : null,
    }],
  };
}

/** Null where a line has no positive quantity or a negative price: the bill-line rules refuse it, as read. */
export function scannedBillLines(items: ExtractedLineItem[], header: ScannedHeader): ScannedBillLines | null {
  if (items.some((i) => !((i.quantity ?? 1) > 0) || (i.unitPrice ?? i.total ?? 0) < 0 || (i.total ?? 0) < 0)) return null;
  const total = cents(header.total);
  const vat = cents(header.vat);
  const net = total - vat;
  const read = readAmounts(items, total, net);
  const classes = read && classesOf(items, read, vat, net, header.rate);
  if (!read || !classes) return asPerInvoice(net, vat, header.rate);

  const rates = classes.map((c) => (vat !== 0 && taxed(c) ? header.rate : 0));
  const nets = read.amounts.map((amount, i) => (read.inclusive ? Math.round(amount * 100 / (100 + rates[i]!)) : amount));
  const all = items.map((_, i) => i);
  settle(nets, net, all);
  const vats = nets.map((n, i) => Math.round(n * rates[i]! / 100));
  settle(vats, vat, all.filter((i) => rates[i]! > 0));

  return {
    checkVat: false,
    lines: items.map((item, i) => {
      const quantity = item.quantity ?? 1;
      // A price the document shows net stays as printed.
      const printed = !read.inclusive && read.fromUnitPrice && item.unitPrice != null;
      return {
        description: item.description, quantity, unitPrice: printed ? item.unitPrice! : Math.round(nets[i]! / quantity) / 100,
        taxRate: rates[i]!, taxAmount: vats[i]! / 100, lineTotal: nets[i]! / 100, vatClassification: classes[i]!,
      };
    }),
  };
}
