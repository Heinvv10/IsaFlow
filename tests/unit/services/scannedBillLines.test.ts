/** The lines stored for a scanned bill add up to its header: net, and VAT per line only where the scan and the header agree. */
import { describe, expect, it } from 'vitest';
import { readNote, scannedBillLines } from '@/modules/accounting/services/core/scannedBillLines';
import type { ExtractedLineItem } from '@/modules/accounting/types/documentCapture.types';

type Class = ExtractedLineItem['vatClassification'];
const item = (total: number, vatClassification: Class = null, over: Partial<ExtractedLineItem> = {}): ExtractedLineItem => ({
  description: `Item ${total}`, quantity: 1, unitPrice: total, total, vatAmount: null, vatClassification, glAccountSuggestion: null, ...over,
});
const built = (items: ExtractedLineItem[], total: number, vat: number, rate = 15) => scannedBillLines(items, { total, vat, rate });
const figures = (out: ReturnType<typeof scannedBillLines>) => out.lines.map((l) => [l.lineTotal, l.taxAmount, l.taxRate, l.vatClassification]);
const cents = (n: number) => Math.round(n * 100);
const sums = (out: ReturnType<typeof scannedBillLines>) => [
  out.lines.reduce((s, l) => s + cents(l.lineTotal), 0), out.lines.reduce((s, l) => s + cents(l.taxAmount), 0),
];

describe('scannedBillLines', () => {
  it('stores lines that add up to the total net of VAT', () => {
    const out = built([item(1500)], 1500, 195.65);
    expect(figures(out)).toEqual([[1304.35, 195.65, 15, 'standard']]);
    expect([out.lines[0]!.unitPrice, out.checkVat]).toEqual([1304.35, false]);
  });

  it('keeps lines that add up to the net amount', () => {
    const out = built([item(1000), item(500)], 1725, 225);
    expect(figures(out)).toEqual([[1000, 150, 15, 'standard'], [500, 75, 15, 'standard']]);
  });

  it('puts the rounding on the largest line, to the cent', () => {
    const out = built([item(10), item(10), item(10.01)], 30.01, 3.91);
    expect(sums(out)).toEqual([2610, 391]);
    expect(out.lines.map((l) => l.lineTotal)).toEqual([8.7, 8.7, 8.7]);
    const skew = built([item(100), item(0.05), item(0.05), item(0.05)], 100.15, 13.06);
    expect(sums(skew)).toEqual([8709, 1306]);
    expect(skew.lines.slice(1).map((l) => l.lineTotal)).toEqual([0.04, 0.04, 0.04]);
  });

  it('keeps the quantity of a line it makes net, with the unit price net', () => {
    const out = built([item(230, null, { quantity: 4, unitPrice: 57.5 })], 230, 30);
    expect([out.lines[0]!.quantity, out.lines[0]!.unitPrice, out.lines[0]!.lineTotal]).toEqual([4, 50, 200]);
  });

  it('takes the unit prices where they are shown before VAT and the line totals after it', () => {
    const out = built([item(115, null, { unitPrice: 100 })], 115, 15);
    expect(figures(out)).toEqual([[100, 15, 15, 'standard']]);
    expect(out.lines[0]!.unitPrice).toBe(100);
  });

  it.each([['incl', [1150, 500], 1650], ['excl', [1000, 500], 1650]])('takes each line\'s class where the header VAT agrees (%s)', (_how, [a, b], total) => {
    const out = built([item(a!, 'standard'), item(b!, 'zero_rated')], total as number, 150);
    expect(figures(out)).toEqual([[1000, 150, 15, 'standard'], [500, 0, 0, 'zero_rated']]);
    expect(out.checkVat).toBe(false);
  });

  it('keeps capital and exempt as the scan gave them, under the names a bill line stores', () => {
    const out = built([item(1150, 'capital'), item(500, 'exempt')], 1650, 150);
    expect(figures(out)).toEqual([[1000, 150, 15, 'capital_goods'], [500, 0, 0, 'exempt']]);
  });

  it.each([
    ['a line has no class', [item(1150, 'standard'), item(500)]],
    ['the classes do not give the header VAT', [item(1150, 'zero_rated'), item(500, 'standard')]],
  ])('makes one line "As per invoice" with no class where %s', (_why, items) => {
    const out = built(items, 1650, 150);
    expect(out.lines.map((l) => [l.description, l.quantity, l.unitPrice])).toEqual([['As per invoice', 1, 1500]]);
    // 150 on 1500 is 10%: the line is known not to be all 15%, so it is not given 15.
    expect(figures(out)).toEqual([[1500, 150, 10, null]]);
    expect(out.checkVat).toBe(true);
  });

  it('makes one line where the lines add up to neither the total nor the net', () => {
    const out = built([item(900)], 1725, 225);
    expect(figures(out)).toEqual([[1500, 225, 15, 'standard']]);
    expect([out.lines[0]!.description, out.checkVat]).toEqual(['As per invoice', true]);
  });

  it('makes one line where the header VAT is more than the rate allows', () => {
    const out = built([item(100, 'standard')], 140, 40);
    expect(figures(out)).toEqual([[100, 40, 40, null]]);
    expect(out.checkVat).toBe(true);
  });

  it('gives no line VAT where the header has none', () => {
    const out = built([item(100), item(50, 'exempt')], 150, 0);
    expect(figures(out)).toEqual([[100, 0, 0, 'zero_rated'], [50, 0, 0, 'exempt']]);
  });

  it('does not let a small zero-rated line disappear into the rounding of a full-rate total', () => {
    const out = built([item(100, 'standard'), item(0.05, 'zero_rated')], 115.05, 15);
    expect(figures(out)).toEqual([[100, 15, 15, 'standard'], [0.05, 0, 0, 'zero_rated']]);
  });

  it.each([['zero_rated'], ['exempt']] as const)('gives no 15 to the one line where the scan read a %s line in it', (cls) => {
    const out = built([item(900, 'standard'), item(100, cls)], 1725, 225);
    expect(figures(out)).toEqual([[1500, 225, 15, null]]);
  });

  it('allows half a cent of rounding a line, at least one, and no more', () => {
    const lines = [item(100), item(100), item(100), item(100)];
    expect(built(lines, 460.02, 60.02).checkVat).toBe(false);
    expect(built(lines, 460.03, 60.03).checkVat).toBe(true);
  });
});

describe('readNote', () => {
  it('keeps what was read, marked as not adding up', () => {
    const note = readNote([item(900, null, { description: 'Pump', quantity: 2, unitPrice: 450 }), item(5, null, { description: 'Fee', unitPrice: null })]);
    expect(note.replace(/\u00a0/g, ' ')).toMatch(/^Read from the scan, does not add up to the bill total:\nPump: 2 x R\s?450[.,]00 = R\s?900[.,]00\nFee: 1 x not read = R\s?5[.,]00$/);
  });
});
