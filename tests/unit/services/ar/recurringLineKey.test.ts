/**
 * A recurring invoice template's own "unchanged" rule (recurringLineKey + recurringTemplateUnchanged), shared by the
 * edit page and the save, never by quotes or sales orders: the quantity and unit price BY VALUE at every place the
 * template holds (no rounding), whatever the line's description.
 */
import { describe, expect, it } from 'vitest';
import { isPlainDecimal, matchTemplateLines, templateLineKey } from '@/modules/accounting/services/ar/recurringLineKey';
import { templateLinesUnchanged } from '@/modules/accounting/services/ar/recurringTemplateUnchanged';

const priced = (unitPrice: unknown) => templateLineKey({ description: 'L', quantity: 1, unitPrice });

describe('a figure', () => {
  it.each([[1.5, '1.50'], [10, '10.000'], [2.5, ' 2.50 '], [0.005, '.005'], [1, '1.'], [0.0000001, '0.0000001']])('%j and %j are one value', (a, b) => {
    expect(priced(a)).toBe(priced(b));
  });
  it.each([[1.005, 1.01], [1.004, 1], [0.3333, 0.33], ['1.005', '1.0050001'], [0, null], [0, ''], [1, true], [0, 'abc']])('%j and %j are not', (a, b) => {
    expect(priced(a)).not.toBe(priced(b));
  });
  it.each([[1.005], ['1.50'], [' 2 '], ['-1.5'], ['1.'], ['.5']])('%j may be sent', (v) => { expect(isPlainDecimal(v)).toBe(true); });
  it.each([[null], [undefined], [''], ['  '], ['.'], [true], [Number.NaN], [Number.POSITIVE_INFINITY], ['abc'], ['0x10'], ['1e3'], ['1e21'], [1e21], ['12abc']])('%j may not be sent', (v) => {
    expect(isPlainDecimal(v)).toBe(false);
  });
});

describe('templateLineKey and matchTemplateLines', () => {
  it('a legacy 1 000 x R1.005 line changed to R1.01 is another line', () => {
    expect(templateLineKey({ description: 'Units', quantity: 1000, unitPrice: 1.005 }))
      .not.toBe(templateLineKey({ description: 'Units', quantity: 1000, unitPrice: 1.01 }));
  });
  it('the description is trimmed and case-blind', () => {
    expect(templateLineKey({ description: ' units ', quantity: 1, unitPrice: 2 })).toBe(templateLineKey({ description: 'Units', quantity: 1, unitPrice: 2 }));
  });
  it('matches each sent line in its own place first, then by content, each stored line once', () => {
    const stored = [{ description: 'A', quantity: 1, unitPrice: 1 }, { description: 'B', quantity: 1, unitPrice: 2 }, { description: 'A', quantity: 1, unitPrice: 1 }];
    expect(matchTemplateLines([stored[1]!, stored[0]!, stored[2]!], stored, false)).toEqual([1, 0, 2]);
    expect(matchTemplateLines([stored[0]!, stored[0]!, stored[0]!], stored, false)).toEqual([0, null, 2]);
  });
  it('a line described differently is the stored line of the same figures, after every line that keeps its description', () => {
    const stored = [{ description: 'A', quantity: 1, unitPrice: 5 }, { description: 'B', quantity: 1, unitPrice: 5 }];
    expect(matchTemplateLines([{ ...stored[1]!, description: 'C' }, stored[0]!], stored, false)).toEqual([1, 0]);
    expect(matchTemplateLines([{ ...stored[0]!, description: 'C' }, { ...stored[1]!, unitPrice: 6 }], stored, false)).toEqual([0, null]);
  });
  it('on a typed template such a line must name the stored type', () => {
    const stored = [{ description: 'A', quantity: 1, unitPrice: 5, vatType: 'exempt' }, { description: 'B', quantity: 1, unitPrice: 5, vatType: 'standard' }];
    expect(matchTemplateLines([{ ...stored[1]!, description: 'C' }, { ...stored[0]!, description: 'D' }], stored, true)).toEqual([1, 0]);
    expect(matchTemplateLines([{ description: 'C', quantity: 1, unitPrice: 5 }, stored[1]!], stored, true)).toEqual([null, 1]);
  });
});

describe('templateLinesUnchanged', () => {
  const legacy = [{ description: 'Units', quantity: 1000, unitPrice: 1.005 }];
  const typed = [{ description: 'Fee', quantity: 1, unitPrice: 100, vatType: 'standard', amount: 100, taxAmount: 15, taxRate: 15 }];
  const opts = { amountsAre: 'exclusive' as const, storedMode: null, storedTaxRate: 15 };

  it('a legacy template resent as stored is unchanged; R1.005 -> R1.01 is a change', () => {
    expect(templateLinesUnchanged(legacy, legacy, opts)).toEqual([0]);
    expect(templateLinesUnchanged([{ ...legacy[0]!, unitPrice: 1.01 }], legacy, opts)).toBeNull();
  });
  it('a legacy template: a line sent with a type, Including, another header rate or another line count is a change', () => {
    expect(templateLinesUnchanged([{ ...legacy[0]!, vatType: 'standard' }], legacy, opts)).toBeNull();
    expect(templateLinesUnchanged(legacy, legacy, { ...opts, amountsAre: 'inclusive' })).toBeNull();
    expect(templateLinesUnchanged(legacy, legacy, { ...opts, taxRate: 0 })).toBeNull();
    expect(templateLinesUnchanged(legacy, legacy, { ...opts, taxRate: 15 })).toEqual([0]);
    expect(templateLinesUnchanged([...legacy, ...legacy], legacy, opts)).toBeNull();
  });
  it('a typed template: unchanged with its types and mode; another type, mode or a header rate is a change', () => {
    const t = { ...opts, storedMode: 'exclusive' as const };
    expect(templateLinesUnchanged([{ description: 'Fee', quantity: 1, unitPrice: 100, vatType: 'standard' }], typed, t)).toEqual([0]);
    expect(templateLinesUnchanged([{ description: 'Fee', quantity: 1, unitPrice: 100 }], typed, t)).toEqual([0]);
    expect(templateLinesUnchanged([{ description: 'Fee', quantity: 1, unitPrice: 100, vatType: 'exempt' }], typed, t)).toBeNull();
    expect(templateLinesUnchanged([{ description: 'Fee', quantity: 1, unitPrice: 100 }], typed, { ...t, amountsAre: 'inclusive' })).toBeNull();
    expect(templateLinesUnchanged([{ description: 'Fee', quantity: 1, unitPrice: 100 }], typed, { ...t, taxRate: 15 })).toBeNull();
    expect(templateLinesUnchanged([{ description: 'Fee', quantity: 1, unitPrice: 100.004 }], typed, t)).toBeNull();
  });
  it('a LEGACY template (no stored mode) is judged untyped whatever its line JSON holds (a stray vatType)', () => {
    const stray = [{ ...legacy[0]!, vatType: 'exempt', taxAmount: 0 }];
    expect(templateLinesUnchanged(legacy, stray, opts)).toEqual([0]);
    // The same JSON with a stored mode is a typed template: a line sent at another type is a change there.
    expect(templateLinesUnchanged([{ ...legacy[0]!, vatType: 'standard' }], stray, { ...opts, storedMode: 'exclusive' })).toBeNull();
    expect(templateLinesUnchanged([{ ...legacy[0]!, vatType: 'standard' }], stray, opts)).toBeNull();
  });
  it('a partly typed template, or no stored lines, is never unchanged', () => {
    const t = { ...opts, storedMode: 'exclusive' as const };
    expect(templateLinesUnchanged([...typed, ...legacy], [...typed, ...legacy], t)).toBeNull();
    expect(templateLinesUnchanged([], [], t)).toBeNull();
  });
});
