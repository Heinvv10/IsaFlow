/**
 * identicalLineKey (the key every draft edit matches lines by: quotes, sales orders, recurring templates, the invoice
 * draft edit, item inheritance) compares quantity and price as EXACT decimals rounded the way the columns store them
 * (price to the cent, quantity to 4 places, half away from zero), never by float formatting.
 */
import { describe, expect, it } from 'vitest';
import { identicalLineKey } from '@/modules/accounting/services/items/identicalLineKey';
import { matchQuoteLines, type StoredQuoteVatLine } from '@/modules/accounting/services/ar/quoteEditLines';

const k = (q: unknown, p: unknown) => identicalLineKey('x', q, p);

describe('identicalLineKey', () => {
  it('R1.005 stores as R1.01: not the line of R1.00 (float formatting read both as 1.00)', () => {
    expect(k(1000, 1.005)).not.toBe(k(1000, 1));
    expect(k(1000, 1.005)).toBe(k(1000, 1.01));
  });
  it('R1.004 stores as R1.00: the same line', () => {
    expect(k(1000, 1.004)).toBe(k(1000, 1));
  });
  it('0.1 + 0.2 is 0.30; strings and numbers of one value agree; quantity to 4 places', () => {
    expect(k(1, 0.1 + 0.2)).toBe(k(1, 0.3));
    expect(k('2', '10.50')).toBe(k(2, 10.5));
    expect(k(1.00005, 1)).toBe(k(1.0001, 1));
    expect(k(1.00004, 1)).toBe(k(1, 1));
  });
  it('a value that is not a number never matches a number', () => {
    expect(k(1, 'abc')).not.toBe(k(1, 0));
    expect(k(null, 1)).not.toBe(k(0, 1));
  });
});

describe('quoteEditLines (quotes, sales orders, recurring templates) through the shared key', () => {
  const stored = (id: string, description: string): StoredQuoteVatLine => ({
    id, description, quantity: 1, unitPrice: 1, taxRate: 15, amount: 1, taxAmount: 0.15, vatType: 'standard',
  });
  it('a line resent at R1.005 is a change (it stores R1.01); at R1.004 it is the same line', () => {
    const m = matchQuoteLines([{ description: 'Widget', quantity: 1, unitPrice: 1.005 }, { description: 'Other', quantity: 1, unitPrice: 1.004 }],
      [stored('s1', 'Widget'), stored('s3', 'Other')], '2026-11-11');
    expect(m.matches.map((x) => x?.identical)).toEqual([false, true]);
  });
});
