/**
 * A recurring invoice template's own "unchanged" rule (recurringLineKey + recurringTemplateUnchanged), shared by the
 * edit page and the save, never by quotes or sales orders: the quantity and unit price BY VALUE at every place the
 * template holds (no rounding), whatever the line's description.
 */
import { describe, expect, it } from 'vitest';
import { isPlainDecimal, matchTemplateLines, templateLineKey } from '@/modules/accounting/services/ar/recurringLineKey';
import { compareTemplate } from '@/modules/accounting/services/ar/recurringTemplateUnchanged';

/** The stored line of each sent line where the edit leaves the template unchanged, else null. */
const templateLinesUnchanged = (...a: Parameters<typeof compareTemplate>) => {
  const { unchanged, matches } = compareTemplate(...a);
  return unchanged ? matches : null;
};

const priced = (unitPrice: unknown) => templateLineKey({ description: 'L', quantity: 1, unitPrice });

describe('a figure', () => {
  it.each([[1.5, '1.50'], [10, '10.000'], [2.5, ' 2.50 '], [0.005, '.005'], [1, '1.'], [0.0000001, '0.0000001']])('%j and %j are one value', (a, b) => {
    expect(priced(a)).toBe(priced(b));
  });
  it.each([[1.005, 1.01], [1.004, 1], [0.3333, 0.33], ['1.005', '1.0050001'], [0, null], [0, ''], [1, true], [0, 'abc']])('%j and %j are not', (a, b) => {
    expect(priced(a)).not.toBe(priced(b));
  });
  it.each([[1.005], ['1.50'], [' 2 '], ['-1.5'], ['1.'], ['.5']])('%j may be sent', (v) => { expect(isPlainDecimal(v)).toBe(true); });
  it.each([[null], [undefined], [''], ['  '], ['.'], [true], [Number.NaN], [Number.POSITIVE_INFINITY], ['abc'], ['0x10'], ['1e3'], ['1e21'], ['12abc']])('%j may not be sent', (v) => {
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
  it('two typed lines alike but for their type, re-ordered: each is the stored line of its own type', () => {
    const stored = [{ description: 'A', quantity: 1, unitPrice: 5, vatType: 'exempt' }, { description: 'A', quantity: 1, unitPrice: 5, vatType: 'standard' }];
    expect(matchTemplateLines([stored[1]!, stored[0]!], stored, true)).toEqual([1, 0]);
  });
});

describe('compareTemplate: the VAT type a line sent with none keeps', () => {
  const units = (unitPrice: number, vatType?: string) => ({ description: 'Units', quantity: 1000, unitPrice, ...(vatType ? { vatType, taxAmount: 0 } : {}) });
  const stored = [units(1.004, 'standard'), units(1, 'exempt')];
  const types = (sent: ReturnType<typeof units>[], s = stored) => compareTemplate(sent, s, { amountsAre: 'exclusive', storedMode: 'exclusive', storedTaxRate: 15 }).types;

  /** The types of the lines sent, checked to be the same line by line when they are sent the other way round. */
  const both = (sent: ReturnType<typeof units>[], s = stored) => {
    const out = types(sent, s);
    expect(types([...sent].reverse(), s)).toEqual([...out].reverse());
    return out;
  };

  it('is that of the one stored line it is: the same description, quantity and exact price', () => {
    expect(both([units(1.004), units(1)])).toEqual(['standard', 'exempt']);
    expect(both([units(2, 'standard'), units(1.004)])).toEqual([undefined, 'standard']);
    expect(both([units(1)])).toEqual(['exempt']);
    expect(both([{ ...units(1), description: ' UNITS ' }])).toEqual(['exempt']);
  });
  it('is asked for (null) for a changed or a new line, beside lines of one type too', () => {
    expect(both([units(1.004), units(3)])).toEqual(['standard', null]);
    expect(both([units(1.004), { ...units(1), quantity: 999 }])).toEqual(['standard', null]);
    expect(both([units(1.004), { ...units(1), description: 'Usage' }])).toEqual(['standard', null]);
    expect(both([units(1), units(9)], [units(1, 'standard')])).toEqual(['standard', null]);
  });
  it('is asked for where two stored or two sent lines are alike, of one type or two, one of them typed or not', () => {
    for (const second of ['standard', 'exempt']) {
      const alike = [units(1, 'standard'), units(1, second)];
      expect(both([units(1)], alike)).toEqual([null]);
      expect(both([units(1), units(1)], alike)).toEqual([null, null]);
      expect(both([units(1), units(1, second)], alike)).toEqual([null, undefined]);
    }
    expect(both([units(1), units(1)])).toEqual([null, null]);
    expect(both([units(1), units(1, 'exempt')])).toEqual([null, undefined]);
  });
  it('is the header rate\'s where one is sent; a legacy template\'s is its one rate, a no-VAT template has none', () => {
    const of = (s: object[], o: Partial<Parameters<typeof compareTemplate>[2]>) => compareTemplate([units(1), units(3)], s, { amountsAre: 'exclusive', storedMode: 'exclusive', storedTaxRate: 15, ...o }).types;
    expect(of(stored, { taxRate: 0 })).toEqual(['zero_rated', 'zero_rated']);
    expect(of([units(1)], { storedMode: null })).toEqual(['standard', 'standard']);
    expect(of([units(1)], { storedMode: null, storedTaxRate: 0 })).toEqual(['zero_rated', 'zero_rated']);
    expect(of([units(1)], { storedTaxRate: 0 })).toEqual([undefined, undefined]);
  });
  it('at a header rate a line is the stored one of that rate\'s type, wherever it is sent', () => {
    const alike = [units(1.004, 'exempt'), units(1.004, 'standard')];
    const at = (sent: ReturnType<typeof units>[]) => compareTemplate(sent, alike, { amountsAre: 'exclusive', storedMode: 'exclusive', storedTaxRate: 15, taxRate: 15 });
    expect(at([units(1.004), units(3)])).toMatchObject({ matches: [1, null], left: [true, false] });
    expect(at([units(3), units(1.004)])).toMatchObject({ matches: [null, 1], left: [false, true] });
  });
});

describe('compareTemplate: unchanged', () => {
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
