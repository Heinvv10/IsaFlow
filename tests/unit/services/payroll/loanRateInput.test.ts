// The loan rate is typed as a percentage (15 = 15%) and stored and calculated as a fraction (0.15).
import { describe, expect, it } from 'vitest';
import { fractionAsPercent, parseLoanRatePercent } from '@/modules/accounting/services/payroll/loanRateInput';
import { buildSchedule, fringeBenefitOf } from '@/modules/accounting/services/payroll/payrollLoanSchedule';

describe('parseLoanRatePercent', () => {
  it.each([
    ['15', 0.15], ['15.5', 0.155], ['15,5', 0.155], [' 15 % ', 0.15], ['0.15', 0.0015], ['7.25', 0.0725],
    ['0', 0], ['', 0], ['   ', 0], ['200', 2], ['15.', 0.15], ['.5', 0.005], [',5', 0.005], ['.25', 0.0025],
  ])('reads %j as the fraction %f', (text, rate) => {
    expect(parseLoanRatePercent(text)).toEqual({ ok: true, rate });
  });

  it.each(['abc', '-1', '-15', '15abc', '1e1', '.', ',', '.555', '.5.5', '15.555', '201', '1,000.5', '%'])('refuses %j', (text) => {
    expect(parseLoanRatePercent(text)).toEqual({ ok: false, error: expect.stringContaining('e.g. 15') });
  });
});

describe('a loan at 15% a year', () => {
  const parsed = parseLoanRatePercent('15');
  const rate = parsed.ok ? parsed.rate : Number.NaN;

  it('charges 1.25% of the opening balance each month and repays the principal', () => {
    const rows = buildSchedule({ principal: 12000, annualInterestRate: rate, termMonths: 12, method: 'declining_balance', firstPeriodYear: 2027, firstPeriodMonth: 1 });
    expect(rows[0]).toMatchObject({ interest: 150, installment: 1083.1, principal: 933.1 });
    expect(rows[1]!.interest).toBe(138.34);
    expect(rows.reduce((s, r) => s + r.principal, 0)).toBeCloseTo(12000, 0);
    expect(rows.at(-1)!.closingBalance).toBe(0);
  });

  it('is above the official rate, so it has no fringe benefit; 3% does', () => {
    expect(fringeBenefitOf(0.085, rate, 12000)).toBe(0);
    expect(fringeBenefitOf(0.085, 0.03, 12000)).toBe(55);
  });
});

describe('fractionAsPercent', () => {
  it.each([[0.0015, 0.15], [0.0099, 0.99], [0.0007, 0.07], [0.15, 15]])('shows %f as %f percent', (fraction, percent) => {
    expect(fractionAsPercent(fraction)).toBe(percent);
  });
});
