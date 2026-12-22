/**
 * identicalLineKey (the key every draft edit matches lines by: quotes, sales orders, recurring templates, the invoice
 * draft edit, item inheritance) compares quantity and price as EXACT decimals rounded the way the columns store them
 * (price to the cent, quantity to 4 places, half away from zero), never by float formatting.
 */
import { describe, expect, it } from 'vitest';
import { identicalLineKey } from '@/modules/accounting/services/items/identicalLineKey';
import { matchQuoteLines, type StoredQuoteVatLine } from '@/modules/accounting/services/ar/quoteEditLines';

const k = (q: unknown, p: unknown) => identicalLineKey('x', q, p, 2);

describe('identicalLineKey', () => {
  it('R1.005 stores as R1.01: not the line of R1.00 (float formatting read both as 1.00)', () => {
    expect(k(1000, 1.005)).not.toBe(k(1000, 1));
    expect(k(1000, 1.005)).toBe(k(1000, 1.01));
  });
  it('R1.004 stores as R1.00: the same line', () => {
    expect(k(1000, 1.004)).toBe(k(1000, 1));
  });
  it('0.1 + 0.2 is 0.30; strings and numbers of one value agree', () => {
    expect(k(1, 0.1 + 0.2)).toBe(k(1, 0.3));
    expect(k('2', '10.50')).toBe(k(2, 10.5));
  });
  it('quantity is rounded as the caller stores it: two places (quotes, orders, invoices, POs), four (bills)', () => {
    expect(k(1.005, 1)).toBe(k(1.01, 1));
    expect(identicalLineKey('x', 1.005, 1, 4)).not.toBe(identicalLineKey('x', 1.01, 1, 4));
    expect(identicalLineKey('x', 1.00005, 1, 4)).toBe(identicalLineKey('x', 1.0001, 1, 4));
    expect(identicalLineKey('x', 1.00004, 1, 4)).toBe(identicalLineKey('x', 1, 1, 4));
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
  it('a quantity resent as 1.005 is the stored 1.01 (two places); a price of R1.005 is a change, R1.004 the same line', () => {
    const q = matchQuoteLines([{ description: 'Widget', quantity: 1.005, unitPrice: 1 }], [{ ...stored('s1', 'Widget'), quantity: 1.01 }], '2026-11-11');
    expect(q.matches[0]?.identical).toBe(true);
    const m = matchQuoteLines([{ description: 'Widget', quantity: 1, unitPrice: 1.005 }, { description: 'Other', quantity: 1, unitPrice: 1.004 }],
      [stored('s1', 'Widget'), stored('s3', 'Other')], '2026-11-11');
    expect(m.matches.map((x) => x?.identical)).toEqual([false, true]);
  });

  it('at four places (sales orders, recurring templates): a stored 0.3333 is not a sent 0.33', () => {
    const m = (q: 2 | 4) => matchQuoteLines([{ description: 'Widget', quantity: 0.33, unitPrice: 1 }], [{ ...stored('s1', 'Widget'), quantity: 0.3333 }], '2026-11-11', q);
    expect(m(4).matches[0]?.identical).toBe(false);
    expect(m(2).matches[0]?.identical).toBe(true);
  });
});
