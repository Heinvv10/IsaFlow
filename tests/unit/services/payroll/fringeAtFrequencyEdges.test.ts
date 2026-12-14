/**
 * FW1 (wave 7, W22 part 1) edges, review #1973 round 1: which frequency a run line costs its fringe benefits at
 * (lineFrequency), the vehicle on a 53rd weekly / 27th fortnightly pay day (ruling 9: x 52 / x 26 kept), a week that
 * crosses a month end, a benefit whose end is before its start, and a paid weekly run judged on its own dates when a
 * fringe record changes (fringeBenefitService.paidPeriodRefusal). No database.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/neon', () => ({ sql: vi.fn(), withTransaction: vi.fn() }));
vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { lineFrequency } from '@/modules/accounting/services/payroll/payrollRunComponents';
import { applyFringeBenefits, benefitDaysInPeriod, selectBenefit, type FringeBenefit } from '@/modules/accounting/services/payroll/fringeBenefits';
import { createFringeBenefit, FringeBenefitRefused, paidPeriodRefusal, runPeriod } from '@/modules/accounting/services/payroll/fringeBenefitService';
import type { PaidPeriod } from '@/modules/accounting/services/payroll/payrollComponentPaidMonths';
import type { EmployeeComponent, PayrollComponent, PayrollEmployee, PayrollPeriod } from '@/modules/accounting/services/payroll/payrollTypes';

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

describe('the vehicle on a 53rd weekly / 27th fortnightly pay day stays x 12 / 52 and x 12 / 26 (ruling 9)', () => {
  // Tax year 2027 paid on Sundays: 1 March 2026 and 28 February 2027 are both Sundays (oracle weekly-week-53-pay-sunday).
  const week53: PayrollPeriod = { year: 2027, month: 2, start: '2027-02-22', end: '2027-02-28' };
  const fortnight27: PayrollPeriod = { year: 2027, month: 2, start: '2027-02-15', end: '2027-02-28' };
  it('week 53 = week 1 = R14 000 x 12 / 52 = R3 230.77, P recorded as 52', () => {
    const w53 = car(applyFringeBenefits([salary], [vehicle()], earning('3802'), week53, 'weekly'));
    expect(w53).toMatchObject({ amount: 3230.77, periodValue: { monthly: 14000, periodsInYear: 52 } });
    expect(car(applyFringeBenefits([salary], [vehicle()], earning('3802'), WEEK, 'weekly'))?.amount).toBe(w53?.amount);
  });
  it('fortnight 27 = R14 000 x 12 / 26 = R6 461.54, P recorded as 26', () => {
    expect(car(applyFringeBenefits([salary], [vehicle()], earning('3802'), fortnight27, 'fortnightly')))
      .toMatchObject({ amount: 6461.54, periodValue: { monthly: 14000, periodsInYear: 26 } });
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
    expect(car(applyFringeBenefits([salary], [toMarch31, fromApril1], earning('3802'), week, 'weekly'))?.amount).toBe(2423.08); // 10 500 x 12 / 52
  });
  it('a vehicle ending 31 March alone is on the week\'s line; the April month would not carry it', () => {
    expect(car(applyFringeBenefits([salary], [toMarch31], earning('3802'), week, 'weekly'))?.amount).toBe(3230.77);
    expect(car(applyFringeBenefits([salary], [toMarch31], earning('3802'), april, 'monthly'))).toBeUndefined();
  });
});

describe('a benefit whose end is before its start', () => {
  const backwards = vehicle({ effectiveFrom: '2026-03-06', effectiveTo: '2026-03-03' });
  it('the engine reads it as covering no day: not selected, no 3802, no error', () => {
    expect(benefitDaysInPeriod(backwards, WEEK)).toBe(0);
    expect(selectBenefit([backwards], 'company_vehicle', WEEK)).toBeUndefined();
    expect(car(applyFringeBenefits([salary], [backwards], earning('3802'), WEEK, 'weekly'))).toBeUndefined();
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
