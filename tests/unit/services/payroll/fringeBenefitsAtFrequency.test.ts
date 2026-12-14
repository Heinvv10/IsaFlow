/**
 * W22 part 1 (wave 7 FW1): fringe benefits on a weekly or fortnightly line. Sources:
 *  - Seventh Schedule para 7(4)(a): the vehicle's private use is valued "for each month" at 3.5% (3.25% with a
 *    maintenance plan) of the determined value (Income Tax Act 58 of 1962, as quoted in SARS Interpretation Note 72,
 *    22 March 2013, p. 27; PAYE-GEN-01-G02 Rev 16 p. 8).
 *  - SARS PAYE-GEN-01-G02 (Guide for Employers in respect of Fringe Benefits) Rev 16, 08-04-2026, p. 5-6 and p. 11: the
 *    cash equivalent "must be apportioned and is deemed to have accrued on a monthly or weekly basis during the year at
 *    the same intervals that the employee receives his/her cash remuneration" (right of use of an asset; accommodation the
 *    same). G02 p. 9 says the vehicle benefit "accrues monthly": the per-period vehicle value (monthly x 12 / P) is NOT
 *    stated by SARS, so the line carries FRINGE_PERIOD_VALUE_UNVERIFIED.
 *  - The 80 / 20 inclusion of 3701 / 3802 (G21 (2027) Rev 1 p. 4; BRS V25.3.0 code 4582 p. 105) does not depend on the
 *    pay frequency.
 */
import { describe, expect, it } from 'vitest';
import {
  applyFringeBenefits,
  benefitDaysInPeriod,
  selectBenefit,
  vehiclePeriodBenefit,
  FRINGE_PERIOD_VALUE_UNVERIFIED,
  type FringeBenefit,
} from '@/modules/accounting/services/payroll/fringeBenefits';
import { accumulateComponents } from '@/modules/accounting/services/payroll/payrollLineAccumulate';
import type { EmployeeComponent, PayrollComponent, PayrollPeriod } from '@/modules/accounting/services/payroll/payrollTypes';

const earning = (code: string, over: Partial<PayrollComponent> = {}): PayrollComponent => ({
  id: `c-${code}`, name: `Earning ${code}`, sarsSourceCode: code, componentType: 'earning',
  isTaxable: true, isUifApplicable: false, isSdlApplicable: true, ...over,
});
const benefit = (kind: FringeBenefit['kind'], over: Partial<FringeBenefit> = {}): FringeBenefit => ({
  id: `b-${kind}`, kind, determinedValue: kind === 'company_vehicle' ? 400000 : null, maintenancePlan: false,
  businessUseAtLeast80: false, effectiveFrom: '2026-01-01', effectiveTo: null, ...over,
});
/** Week Mon 2 - Sun 8 March 2026 (EMP201 March); fortnight Mon 2 - Sun 15 March 2026. */
const WEEK: PayrollPeriod = { year: 2026, month: 3, start: '2026-03-02', end: '2026-03-08' };
const FORTNIGHT: PayrollPeriod = { year: 2026, month: 3, start: '2026-03-02', end: '2026-03-15' };
const MARCH: PayrollPeriod = { year: 2026, month: 3 };
/** The week's pay date is its last day (payDateOf with no run date): Sunday 8 March 2026 is the tax year's slot 2. */
const AT_WEEK = { frequency: 'weekly', payDate: '2026-03-08' } as const;
const salary = (amount: number): EmployeeComponent => ({ component: earning('3601', { isUifApplicable: true }), amount });

describe('vehiclePeriodBenefit: a pay-day slot\'s share of 12 monthly values [Seventh Schedule para 7(4)(a); UNVERIFIED for a non-monthly period]', () => {
  it('weekly slot 1: R400 000 at 3.5% = R14 000 a month x 12 / 52 = R3 230.77', () =>
    expect(vehiclePeriodBenefit(400000, false, { frequency: 'weekly', payDate: '2026-03-01' })).toEqual({ amount: 3230.77, periodValue: { monthly: 14000, periodsInYear: 52, slot: 1 } }));
  it('fortnightly slot 1: R14 000 x 12 / 26 = R6 461.54', () =>
    expect(vehiclePeriodBenefit(400000, false, { frequency: 'fortnightly', payDate: '2026-03-01' }).amount).toBe(6461.54));
  it('fortnightly with a maintenance plan: R300 000 at 3.25% = R9 750 x 12 / 26 = R4 500.00', () =>
    expect(vehiclePeriodBenefit(300000, true, { frequency: 'fortnightly', payDate: '2026-03-15' }).amount).toBe(4500));
  it('monthly is the monthly value, unchanged, with no slot', () => expect(vehiclePeriodBenefit(400000, false, { frequency: 'monthly' })).toEqual({ amount: 14000 }));
});

describe('a benefit is judged on the run\'s own dates, not its EMP201 month', () => {
  it('a row from Thursday 5 March covers 4 of the week\'s 7 days (27 of the month\'s)', () => {
    expect(benefitDaysInPeriod({ effectiveFrom: '2026-03-05', effectiveTo: null }, WEEK)).toBe(4);
    expect(benefitDaysInPeriod({ effectiveFrom: '2026-03-05', effectiveTo: null }, MARCH)).toBe(27);
  });
  it('a row starting after the week, inside its month, does not touch the week', () => {
    expect(benefitDaysInPeriod({ effectiveFrom: '2026-03-20', effectiveTo: null }, WEEK)).toBe(0);
    expect(selectBenefit([benefit('company_vehicle', { effectiveFrom: '2026-03-20' })], 'company_vehicle', WEEK)).toBeUndefined();
  });
  it('a business-use travel record from Saturday 7 March (2 of 7 days) leaves the week at the 80% default; from Wednesday 4 March (5 days) it decides', () => {
    expect(selectBenefit([benefit('travel_allowance', { effectiveFrom: '2026-03-07', businessUseAtLeast80: true })], 'travel_allowance', WEEK)).toBeUndefined();
    expect(selectBenefit([benefit('travel_allowance', { effectiveFrom: '2026-03-04', businessUseAtLeast80: true })], 'travel_allowance', WEEK)?.businessUseAtLeast80).toBe(true);
  });
  it('a fortnight counts its 14 days: a gross-up from 10 March (6 days) leaves the fortnight on the split', () => {
    expect(selectBenefit([benefit('medical_gross_up', { effectiveFrom: '2026-03-10' })], 'medical_gross_up', FORTNIGHT)).toBeUndefined();
    expect(selectBenefit([benefit('medical_gross_up', { effectiveFrom: '2026-03-08' })], 'medical_gross_up', FORTNIGHT)).toBeDefined();
  });
});

describe('applyFringeBenefits at a frequency', () => {
  const vehicleComponent = earning('3802');
  it('weekly: the 3802 carries the per-period value and the monthly value it came from', () => {
    const out = applyFringeBenefits([salary(9000)], [benefit('company_vehicle')], vehicleComponent, WEEK, AT_WEEK);
    const car = out.find((c) => c.component.sarsSourceCode === '3802');
    expect(car).toMatchObject({ amount: 3230.77, isNonCash: true, payeInclusionRate: 0.8, periodValue: { monthly: 14000, periodsInYear: 52 } });
  });
  it('monthly: the monthly value and no periodValue', () => {
    const out = applyFringeBenefits([salary(40000)], [benefit('company_vehicle')], vehicleComponent, MARCH, { frequency: 'monthly' });
    const car = out.find((c) => c.component.sarsSourceCode === '3802');
    expect(car?.amount).toBe(14000);
    expect(car?.periodValue).toBeUndefined();
  });
  it('a 3701 on a fortnightly line keeps its per-period amount; only the inclusion rate is set (20% with business use)', () => {
    const out = applyFringeBenefits([salary(15000), { component: earning('3701'), amount: 4000 }],
      [benefit('travel_allowance', { businessUseAtLeast80: true })], null, FORTNIGHT, { frequency: 'fortnightly', payDate: '2026-03-15' });
    expect(out.find((c) => c.component.sarsSourceCode === '3701')).toMatchObject({ amount: 4000, payeInclusionRate: 0.2 });
  });
});

describe('the line says the per-period vehicle value is unverified', () => {
  it('accumulateComponents warns once and records the conversion on the breakdown item', () => {
    const comps = applyFringeBenefits([salary(9000)], [benefit('company_vehicle')], earning('3802'), WEEK, AT_WEEK);
    const acc = accumulateComponents(comps);
    expect(acc.warnings.filter((w) => w.code === FRINGE_PERIOD_VALUE_UNVERIFIED)).toHaveLength(1);
    expect(acc.warnings.find((w) => w.code === FRINGE_PERIOD_VALUE_UNVERIFIED)?.severity).toBe('warning');
    expect(acc.breakdown.find((b) => b.sarsSourceCode === '3802')).toMatchObject({ amount: 3230.77, monthlyValue: 14000, periodsInYear: 52, payeIncludedAmount: 2584.62 });
  });
  it('a monthly vehicle line carries no such warning', () => {
    const acc = accumulateComponents(applyFringeBenefits([salary(40000)], [benefit('company_vehicle')], earning('3802'), MARCH, { frequency: 'monthly' }));
    expect(acc.warnings.some((w) => w.code === FRINGE_PERIOD_VALUE_UNVERIFIED)).toBe(false);
  });
});
