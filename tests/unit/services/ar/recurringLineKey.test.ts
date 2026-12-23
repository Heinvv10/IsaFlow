/**
 * A recurring invoice template's own "unchanged" rule (recurringLineKey + recurringTemplateUnchanged), shared by the
 * edit page and the save, never by quotes or sales orders: the description trimmed and case-blind, the quantity and
 * unit price as EXACT decimals at every place the template holds (no rounding).
 */
import { describe, expect, it } from 'vitest';
import { exactDecimal, matchTemplateLines, templateLineKey } from '@/modules/accounting/services/ar/recurringLineKey';
import { templateLinesUnchanged } from '@/modules/accounting/services/ar/recurringTemplateUnchanged';

describe('exactDecimal', () => {
  it('keeps every place, drops trailing zeros, and reads a numeric string as its number', () => {
    expect(exactDecimal(1.005)).not.toBe(exactDecimal(1.01));
    expect(exactDecimal(1.004)).not.toBe(exactDecimal(1));
    expect(exactDecimal(1.5)).toBe(exactDecimal('1.50'));
    expect(exactDecimal(10)).toBe(exactDecimal('10.000'));
    expect(exactDecimal(0.3333)).not.toBe(exactDecimal(0.33));
    expect(exactDecimal(' 2.50 ')).toBe(exactDecimal(2.5));
    expect(exactDecimal('-1.5')).toBe(exactDecimal(-1.5));
  });
  it.each([[null], [undefined], [''], ['  '], [true], [Number.NaN], [Number.POSITIVE_INFINITY], ['abc'], ['0x10'], ['1e3'], ['1e21'], [1e21], [1e-7], ['12abc'], ['1.'], ['.5']])('%j is not a plain decimal number', (v) => {
    expect(exactDecimal(v)).toBeNull();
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
    expect(matchTemplateLines([stored[1]!, stored[0]!, stored[2]!], stored)).toEqual([1, 0, 2]);
    expect(matchTemplateLines([stored[0]!, stored[0]!, stored[0]!], stored)).toEqual([0, null, 2]);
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
