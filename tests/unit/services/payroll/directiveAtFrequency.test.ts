/**
 * directiveAtFrequency (wave 7 FW2, coordinator ruling (a)): on a weekly or fortnightly line an IRP3(c) fixed amount,
 * stored monthly, is its pay date's slot share of the year (fringeBenefits.monthlyValueAtSlot, the FW1 vehicle's spread:
 * slot k of P carries C(min(k, P)) - C(min(k - 1, P)), C(x) = round2(monthly x 12 x x / P)); a monthly line, an IRP3(b)
 * percentage and no directive are unchanged. G21 (2027) Rev 1 p. 16-17 states no per-period figure: UNVERIFIED, warned.
 */
import { describe, expect, it } from 'vitest';
import {
  capDirectivePaye, directiveAtFrequency, directiveStateResults, regularPayDirectivePaye, type RegularPayDirective,
} from '@/modules/accounting/services/payroll/directiveRegularPay';

const fixed = (amount: number): RegularPayDirective => ({ id: 'd', number: '99', type: 'fixed_amount', rate: null, fixedAmount: amount, endsOn: '2027-02-28', effectiveDate: '2026-03-01' });
const pct: RegularPayDirective = { id: 'p', number: null, type: 'fixed_percentage', rate: 0.2, fixedAmount: null, endsOn: '2027-02-28', effectiveDate: '2026-03-01' };

describe('directiveAtFrequency', () => {
  it('weekly: paid Sunday 8 March 2026 is slot 2 of 52; R2 500 a month gives C(2) - C(1) = 1 153.85 - 576.92 = 576.93', () => {
    const d = directiveAtFrequency({ current: fixed(2500), ended: null }, 'weekly', '2026-03-08').current!;
    expect(d.fixedAmount).toBe(576.93);
    expect(d.type === 'fixed_amount' && d.periodValue).toEqual({ monthly: 2500, periodsInYear: 52, slot: 2 });
  });

  it('fortnightly: paid 15 March 2026 is slot 2 of 26: 2 307.69 - 1 153.85 = 1 153.84', () => {
    expect(directiveAtFrequency({ current: fixed(2500), ended: null }, 'fortnightly', '2026-03-15').current!.fixedAmount).toBe(1153.84);
  });

  it('a slot past P (the 53rd weekly, 27th fortnightly pay day) carries nil', () => {
    expect(directiveAtFrequency({ current: fixed(2500), ended: null }, 'weekly', '2027-02-28').current!.fixedAmount).toBe(0);
    expect(directiveAtFrequency({ current: fixed(2500), ended: null }, 'fortnightly', '2027-02-28').current!.fixedAmount).toBe(0);
  });

  it('every weekly pay day of a year sums to twelve monthly amounts', () => {
    let total = 0;
    for (let t = Date.parse('2026-03-01T00:00:00Z'); t <= Date.parse('2027-02-28T00:00:00Z'); t += 7 * 86_400_000) {
      total += directiveAtFrequency({ current: fixed(1234.57), ended: null }, 'weekly', new Date(t).toISOString().slice(0, 10)).current!.fixedAmount!;
    }
    expect(Math.round(total * 100) / 100).toBe(12 * 1234.57);
  });

  it('a monthly line, an IRP3(b) percentage and no directive are returned as they came', () => {
    const monthly = { current: fixed(2500), ended: null };
    expect(directiveAtFrequency(monthly, 'monthly', null)).toBe(monthly);
    const rate = { current: pct, ended: null };
    expect(directiveAtFrequency(rate, 'weekly', '2026-03-08')).toBe(rate);
    const none = { current: null, ended: null };
    expect(directiveAtFrequency(none, 'weekly', '2026-03-08')).toBe(none);
  });

  it('refuses to place a weekly IRP3(c) with no pay date', () => {
    expect(() => directiveAtFrequency({ current: fixed(2500), ended: null }, 'weekly', null)).toThrow(/pay date/);
  });

  it('the line deducts the period amount and its warning names the monthly amount, the slot and, past P, why nil', () => {
    const at = (payDate: string) => regularPayDirectivePaye(directiveAtFrequency({ current: fixed(2500), ended: null }, 'weekly', payDate).current!,
      { periodic: 5000, annual: 0, tablesAnnualPayment: 0 });
    const slot2 = at('2026-03-08');
    expect(slot2.regular).toBe(576.93);
    const warn = slot2.results.find((r) => r.code === 'DIRECTIVE_FIXED_AMOUNT_PER_PERIOD')!;
    expect([warn.severity, warn.message]).toEqual(['warning', expect.stringMatching(/^UNVERIFIED: SARS directive 99 directs R\s?2[\s,]?500\.00 a month\. On a weekly line .* slot 2 carries R\s?576\.93\./)]);
    expect(slot2.results.find((r) => r.code === 'PAYE_OUTSIDE_TABLES')!.message).toContain('This period stays out of the year to date');
    const slot53 = at('2027-02-28');
    expect(slot53.regular).toBe(0);
    expect(slot53.results.find((r) => r.code === 'DIRECTIVE_FIXED_AMOUNT_PER_PERIOD')!.message).toContain('This is pay day 53 of a year of 52');
  });

  it('a slot past P withholds nil on the pay that was paid: the explanation keeps the R5 000 base, not nil', () => {
    const slot53 = directiveAtFrequency({ current: fixed(2500), ended: null }, 'weekly', '2027-02-28').current!;
    expect(regularPayDirectivePaye(slot53, { periodic: 5000, annual: 0, tablesAnnualPayment: 0 })).toMatchObject({ regular: 0, base: 5000 });
    // No regular pay (a bonus alone): nothing for the fixed amount to come off, so the base is nil.
    expect(regularPayDirectivePaye(slot53, { periodic: 0, annual: 900, tablesAnnualPayment: 90 })).toMatchObject({ regular: 0, base: 0 });
  });

  it('what a weekly line says about its period never calls it a month (IRP3(b), a part window, an ended one, the cash cap)', () => {
    const said = [
      ...regularPayDirectivePaye(pct, { periodic: 5000, annual: 0, tablesAnnualPayment: 0 }).results,
      ...directiveStateResults({ current: pct, ended: null, partial: [{ directive: pct, applied: true }, { directive: pct, applied: false }] }),
      ...directiveStateResults({ current: null, ended: pct }),
      capDirectivePaye({ regular: 900, annualPayment: 0 }, 500, pct).result!,
    ];
    expect(said.map((r) => r.code)).toEqual(['PAYE_OUTSIDE_TABLES', 'DIRECTIVE_PARTIAL_PERIOD', 'DIRECTIVE_PARTIAL_PERIOD', 'DIRECTIVE_ENDED', 'DIRECTIVE_PAYE_CAPPED']);
    for (const r of said) expect(r.message, r.code).not.toMatch(/month/);
  });
});
