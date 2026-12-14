/**
 * FW1 (wave 7, W22 part 1) edges, review #1973 round 1: which frequency a run line costs its fringe benefits at
 * (lineFrequency, lineFringeCadence), the vehicle over a whole tax year (twelve monthly values, slot 53 / 27 nil, cumulative
 * rounding: coordinator rulings on the breaker's findings), a week that
 * crosses a month end, a benefit whose end is before its start, and a paid weekly run judged on its own dates when a
 * fringe record changes (fringeBenefitService.paidPeriodRefusal), and a defined-benefit factor row on a weekly line
 * (definedBenefitFund, lifted by FW1's guard). No database.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/neon', () => ({ sql: vi.fn(), withTransaction: vi.fn() }));
vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { lineFrequency, lineFringeCadence, withRfiCosted } from '@/modules/accounting/services/payroll/payrollRunComponents';
import { markNonCashEmployerBenefits } from '@/modules/accounting/services/payroll/employerContributions';
import { calculatePayrollLine } from '@/modules/accounting/services/payroll/payrollCalculator';
import { applyFringeBenefits, benefitDaysInPeriod, payDaySlot, selectBenefit, type FringeBenefit } from '@/modules/accounting/services/payroll/fringeBenefits';
import { createFringeBenefit, FringeBenefitRefused, paidPeriodRefusal, runPeriod } from '@/modules/accounting/services/payroll/fringeBenefitService';
import type { PaidPeriod } from '@/modules/accounting/services/payroll/payrollComponentPaidMonths';
import type { EmployeeComponent, PayrollComponent, PayrollEmployee, PayrollPeriod, ValidationResult } from '@/modules/accounting/services/payroll/payrollTypes';

const earning = (code: string): PayrollComponent => ({
  id: `c-${code}`, name: `Earning ${code}`, sarsSourceCode: code, componentType: 'earning', isTaxable: true, isUifApplicable: true, isSdlApplicable: true,
});
const salary: EmployeeComponent = { component: earning('3601'), amount: 9000 };
const vehicle = (over: Partial<FringeBenefit> = {}): FringeBenefit => ({
  id: 'v', kind: 'company_vehicle', determinedValue: 400000, maintenancePlan: false, businessUseAtLeast80: false,
  effectiveFrom: '2026-01-01', effectiveTo: null, ...over,
});
const car = (out: EmployeeComponent[]) => out.find((c) => c.component.sarsSourceCode === '3802');
const employee = (payFrequency: PayrollEmployee['payFrequency']): PayrollEmployee => ({
  id: 'e1', companyId: 'c1', employeeNumber: '1', firstName: 'A', lastName: 'B', employmentType: 'permanent',
  startDate: new Date(2020, 0, 1), dateOfBirth: new Date(1986, 0, 1), uifExcluded: false, medicalAidMainMember: true,
  medicalAidDependantsCount: 0, s18aReceiptHeld: false, payFrequency,
});
const WEEK: PayrollPeriod = { year: 2026, month: 3, start: '2026-03-02', end: '2026-03-08' };

describe('lineFrequency: the frequency a run line costs its fringe benefits at', () => {
  it('a weekly employee on a run with its own dates: weekly', () => expect(lineFrequency(employee('weekly'), WEEK)).toBe('weekly'));
  it('a fortnightly employee on a run with its own dates: fortnightly', () =>
    expect(lineFrequency(employee('fortnightly'), { year: 2026, month: 3, start: '2026-03-02', end: '2026-03-15' })).toBe('fortnightly'));
  it('a weekly employee on a run with no dates of its own (a monthly period): monthly', () =>
    expect(lineFrequency(employee('weekly'), { year: 2026, month: 3 })).toBe('monthly'));
  it('a monthly employee on a run with its own dates: monthly', () => expect(lineFrequency(employee('monthly'), WEEK)).toBe('monthly'));
});

describe('a vehicle held all tax year is twelve monthly values: slot 53 (27) is nil, cumulative rounding (para 7(4)(a); #1973 rulings)', () => {
  // Breaker repro (fw1BreakerWeek53Vehicle, review #1973), ported: every weekly / fortnightly pay day of a tax year,
  // each period ending on its pay day, the vehicle valued as a run values it (pay date = period end).
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  const payDaysOf = (firstPay: string, lastDay: string, days: number): PayrollPeriod[] => {
    const out: PayrollPeriod[] = [];
    for (let pay = new Date(`${firstPay}T00:00:00Z`); iso(pay) <= lastDay; pay = new Date(pay.getTime() + days * 86_400_000)) {
      out.push({ year: pay.getUTCFullYear(), month: pay.getUTCMonth() + 1, start: iso(new Date(pay.getTime() - (days - 1) * 86_400_000)), end: iso(pay) });
    }
    return out;
  };
  const values = (periods: PayrollPeriod[], frequency: 'weekly' | 'fortnightly', v: FringeBenefit = vehicle({ effectiveFrom: '2020-01-01' })) =>
    periods.map((p) => car(applyFringeBenefits([], [v], earning('3802'), p, { frequency, payDate: p.end! }))?.amount ?? 0);
  const sum = (xs: number[]) => Math.round(xs.reduce((a, b) => a + b, 0) * 100) / 100;

  it('tax year 2027 paid every Sunday (1 March 2026 to 28 February 2027): 53 pay days, 12 x R14 000 = R168 000.00, slot 53 nil', () => {
    const weeks = payDaysOf('2026-03-01', '2027-02-28', 7);
    expect(weeks).toHaveLength(53);
    const v = values(weeks, 'weekly');
    expect(sum(v)).toBe(168000);
    expect(v[52]).toBe(0);
    expect(car(applyFringeBenefits([], [vehicle()], earning('3802'), weeks[52]!, { frequency: 'weekly', payDate: '2027-02-28' })))
      .toMatchObject({ amount: 0, periodValue: { monthly: 14000, periodsInYear: 52, slot: 53 } });
  });

  it('tax year 2028 (1 March 2027 to 29 February 2028) paid every second Monday from 1 March: 27 pay days, R168 000.00, slot 27 nil', () => {
    const fortnights = payDaysOf('2027-03-01', '2028-02-29', 14);
    expect(fortnights).toHaveLength(27);
    const v = values(fortnights, 'fortnightly');
    expect(sum(v)).toBe(168000);
    expect(v[26]).toBe(0);
  });

  it('tax year 2027 paid every second Sunday from 1 March 2026: slot 27 (28 February 2027) nil, the year R168 000.00', () => {
    const v = values(payDaysOf('2026-03-01', '2027-02-28', 14), 'fortnightly');
    expect([v.length, v[26], sum(v)]).toEqual([27, 0, 168000]);
  });

  it('per-period rounding does not drift: R10 000 a month over 52 Friday pay days sums to R120 000.00 (not 119 999.88)', () => {
    const v = values(payDaysOf('2026-03-06', '2027-02-28', 7), 'weekly', vehicle({ effectiveFrom: '2020-01-01', determinedValue: 10000 / 0.035 }));
    expect(v).toHaveLength(52);
    expect(sum(v)).toBe(120000);
    expect(new Set(v)).toEqual(new Set([2307.69, 2307.7])); // each slot within a cent of 10 000 x 12 / 52 = 2 307.6923
  });

  it('a 52-pay-day year (Fridays) and every week of it: no slot past 52, no nil week', () => {
    const v = values(payDaysOf('2026-03-06', '2027-02-28', 7), 'weekly');
    expect([v.length, sum(v), v.includes(0)]).toEqual([52, 168000, false]);
  });
});

describe('lineFringeCadence: a weekly / fortnightly line carries the run\'s pay date', () => {
  it('monthly needs none; weekly takes the run\'s pay date; a weekly line without one is refused, not placed in a guessed slot', () => {
    expect(lineFringeCadence(employee('monthly'), WEEK, null)).toEqual({ frequency: 'monthly' });
    expect(lineFringeCadence(employee('weekly'), WEEK, '2026-03-10')).toEqual({ frequency: 'weekly', payDate: '2026-03-10' });
    expect(() => lineFringeCadence(employee('weekly'), WEEK, null)).toThrow(/no pay date/);
  });
  it('payDaySlot: 1 March is slot 1 in any year; a January pay date counts from the previous 1 March', () => {
    expect([payDaySlot('weekly', '2026-03-01'), payDaySlot('weekly', '2026-03-08'), payDaySlot('weekly', '2027-02-28')]).toEqual([1, 2, 53]);
    expect([payDaySlot('fortnightly', '2027-01-03'), payDaySlot('fortnightly', '2028-02-28'), payDaySlot('weekly', '2028-02-29')]).toEqual([23, 27, 53]); // 3 Jan 2027 is 308 days after 1 Mar 2026: 22 fortnights, slot 23
  });
});

describe('a week crossing a month end (Mon 30 March - Sun 5 April 2026, EMP201 April) is valued on the run\'s dates', () => {
  const week: PayrollPeriod = { year: 2026, month: 4, start: '2026-03-30', end: '2026-04-05' };
  const april: PayrollPeriod = { year: 2026, month: 4 };
  const toMarch31 = vehicle({ id: 'a', effectiveTo: '2026-03-31' });
  const fromApril1 = vehicle({ id: 'b', effectiveFrom: '2026-04-01', determinedValue: 300000 });
  it('a vehicle ending 31 March covers 2 of the week\'s days (none of April\'s)', () => {
    expect(benefitDaysInPeriod(toMarch31, week)).toBe(2);
    expect(benefitDaysInPeriod(toMarch31, april)).toBe(0);
  });
  it('the vehicle covering most of the week decides it (from 1 April: 5 days against 2)', () => {
    expect(selectBenefit([toMarch31, fromApril1], 'company_vehicle', week)?.id).toBe('b');
    expect(car(applyFringeBenefits([salary], [toMarch31, fromApril1], earning('3802'), week, { frequency: 'weekly', payDate: '2026-04-05' }))?.amount).toBe(2423.08); // 10 500 x 12 / 52
  });
  it('a vehicle ending 31 March alone is on the week\'s line; the April month would not carry it', () => {
    expect(car(applyFringeBenefits([salary], [toMarch31], earning('3802'), week, { frequency: 'weekly', payDate: '2026-04-05' }))?.amount).toBe(3230.77);
    expect(car(applyFringeBenefits([salary], [toMarch31], earning('3802'), april, { frequency: 'monthly' }))).toBeUndefined();
  });
});

describe('a benefit whose end is before its start', () => {
  const backwards = vehicle({ effectiveFrom: '2026-03-06', effectiveTo: '2026-03-03' });
  it('the engine reads it as covering no day: not selected, no 3802, no error', () => {
    expect(benefitDaysInPeriod(backwards, WEEK)).toBe(0);
    expect(selectBenefit([backwards], 'company_vehicle', WEEK)).toBeUndefined();
    expect(car(applyFringeBenefits([salary], [backwards], earning('3802'), WEEK, { frequency: 'weekly', payDate: '2026-03-08' }))).toBeUndefined();
  });
  it('the writer refuses to record it, before any database call', async () => {
    const input = { kind: 'company_vehicle' as const, determinedValue: 400000, maintenancePlan: false, businessUseAtLeast80: false, effectiveFrom: '2026-03-06', effectiveTo: '2026-03-03' };
    await expect(createFringeBenefit('c1', 'e1', input, { userId: 'u1', channel: 'rest' })).rejects.toThrow(FringeBenefitRefused);
    await expect(createFringeBenefit('c1', 'e1', input, { userId: 'u1', channel: 'rest' })).rejects.toThrow('The end date is before the start date');
  });
});

describe('a fringe change against a paid weekly run is judged on the run\'s dates (paidPeriodRefusal, runPeriod)', () => {
  const paidWeek: PaidPeriod = { year: 2026, month: 4, runStart: '2026-03-30', runEnd: '2026-04-05', frequency: 'weekly' };
  const paidApril: PaidPeriod = { year: 2026, month: 4 };
  it('runPeriod: a weekly run reads its own dates; a monthly run its month', () => {
    expect(runPeriod(paidWeek)).toEqual({ year: 2026, month: 4, start: '2026-03-30', end: '2026-04-05' });
    expect(runPeriod(paidApril)).toEqual({ year: 2026, month: 4 });
  });
  it('a change to March days the April-month week read is refused, naming the run', () => {
    expect(paidPeriodRefusal([paidWeek], '2026-03-01', '2026-03-31'))
      .toBe('The weekly run for 2026-03-30 to 2026-04-05 is already paid. A fringe benefit cannot change a paid period: reopen that run and reverse its journal first.');
  });
  it('a change from the day after the paid week is allowed, though the paid April month would refuse it', () => {
    expect(paidPeriodRefusal([paidWeek], '2026-04-06', null)).toBeNull();
    expect(paidPeriodRefusal([paidApril], '2026-04-06', null)).toMatch(/^2026-04 is already paid/);
  });
});

describe('a defined-benefit fund factor row on a weekly / fortnightly line: X = A x B - C on the period\'s own RFI (para 12D(3), UNVERIFIED form)', () => {
  // Since FW1 the guard lets a weekly / fortnightly employee have a 3817 / 3825 factor row. A, B and C are the period's:
  // B the week's (fortnight's) RFI, C the week's own 4001; the employer's payment is the week's too. Nothing is converted.
  const comp = (code: string, over: Partial<PayrollComponent> = {}): PayrollComponent => ({ ...earning(code), isUifApplicable: false, ...over });
  const weekSalary: EmployeeComponent = { component: comp('3601', { isUifApplicable: true, countsAsRfi: true }), amount: 5000 };
  const own4001 = (n: number): EmployeeComponent => ({ component: comp('4001', { componentType: 'deduction', isSdlApplicable: false }), amount: n, dbFundMemberContribution: true });
  const db3817: EmployeeComponent = { component: comp('3817'), amount: 700, dbMemberCategoryFactor: 0.12 };
  const assemble = (c: EmployeeComponent[], w: ValidationResult[] = []) => withRfiCosted(markNonCashEmployerBenefits(c), w);

  it('weekly: 0.12 x R5 000 - R375 = R225 a week, the employer\'s R700 kept apart', () => {
    const warnings: ValidationResult[] = [];
    const out = assemble([weekSalary, own4001(375), db3817], warnings);
    expect(out[2]).toMatchObject({ amount: 225, isNonCash: true, rfiBase: 5000, dbEmployeeContribution: 375, dbEmployerContribution: 700 });
    expect(warnings.map((w) => w.code)).toEqual(['DB_FUND_FACTOR_UNVERIFIED']);
  });

  it('fortnightly: 0.12 x R10 000 - R750 = R450 a fortnight', () => {
    const out = assemble([{ ...weekSalary, amount: 10000 }, own4001(750), { ...db3817, amount: 1400 }]);
    expect(out[2]).toMatchObject({ amount: 450, rfiBase: 10000, dbEmployeeContribution: 750, dbEmployerContribution: 1400 });
  });

  it('the weekly line: X taxed as a non-cash 3817 and deemed into s11F beside C (hand figure, 2027 tables)', () => {
    // Taxable 5 000 + 225 = 5 225 a week; AE x 52 = 271 700. s11F: (375 + 225) x 52 = 31 200 (under 27.5% x 271 700 = 74 717.50).
    // 271 700 - 31 200 = 240 500 at 18% = 43 290 - R17 820 primary rebate = 25 470 / 52 = 489.8077 -> 489.81 (n = 1).
    // UIF 1% x 5 225 = 52.25 (a fund benefit is UIF- and SDL-leviable, RF: employerContributions.markNonCashEmployerBenefits).
    // Net = 5 000 - 375 - 489.81 - 52.25 = 4 082.94 (the 3817 is non-cash). No medical aid, so no credit.
    const result = calculatePayrollLine({
      employee: { ...employee('weekly'), medicalAidMainMember: false }, components: assemble([weekSalary, own4001(375), db3817]),
      period: WEEK, taxYear: 2027, annualPayrollEstimate: 10_000_000,
      cadence: { frequency: 'weekly', periodStart: WEEK.start!, periodEnd: WEEK.end!, uifMonthToDate: 0, etiMonthToDate: null },
    });
    expect([result.paye.monthlyPaye, result.uif.employeeContribution, result.netPay]).toEqual([489.81, 52.25, 4082.94]);
    expect(result.retirementDeduction).toBe(600); // (C 375 + X 225) deemed into s11F for the week
  });
});
