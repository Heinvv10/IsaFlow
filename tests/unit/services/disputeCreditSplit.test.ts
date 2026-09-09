/**
 * K-056 — the dispute credit's net/VAT split, without a database.
 *
 * The invariant that matters: subtotal + taxAmount reproduces the disputed
 * GROSS to the cent, for every rate, including the ones that do not divide
 * cleanly. A cent lost here is a cent of customer balance relief lost.
 */
import { describe, it, expect } from 'vitest';
import { disputeCreditRate, splitDisputedGross } from '@/modules/accounting/services/ar/disputeCreditSplit';

describe('splitDisputedGross', () => {
  it('splits a standard-rated gross into net and VAT', () => {
    expect(splitDisputedGross(1150, 15)).toEqual({ subtotal: 1000, taxRate: 15, taxAmount: 150 });
  });

  it('reverses no VAT at rate zero', () => {
    expect(splitDisputedGross(1000, 0)).toEqual({ subtotal: 1000, taxRate: 0, taxAmount: 0 });
  });

  it('preserves the gross to the cent across every cent of a wide range', () => {
    for (const rate of [15, 14, 10, 5, 7.5]) {
      for (let cents = 1; cents <= 20000; cents++) {
        const gross = cents / 100;
        const s = splitDisputedGross(gross, rate);
        expect(Math.round((s.subtotal + s.taxAmount) * 100) / 100).toBe(gross);
      }
    }
  });

  it('never books more VAT than the gross', () => {
    const s = splitDisputedGross(0.01, 15);
    expect(s.subtotal + s.taxAmount).toBeCloseTo(0.01, 2);
    expect(s.taxAmount).toBeLessThanOrEqual(0.01);
  });
});

describe('disputeCreditRate', () => {
  it('prefers the disputed line rate', () => {
    expect(disputeCreditRate(0, 1500, 150)).toBe(0);
    expect(disputeCreditRate(15, 1500, 150)).toBe(15);
  });

  it('falls back to the invoice blended rate', () => {
    expect(disputeCreditRate(null, 1500, 150)).toBe(10);
    expect(disputeCreditRate(null, 1000, 150)).toBe(15);
  });

  it('is zero when the invoice has no net to divide by', () => {
    expect(disputeCreditRate(null, 0, 0)).toBe(0);
  });
});
