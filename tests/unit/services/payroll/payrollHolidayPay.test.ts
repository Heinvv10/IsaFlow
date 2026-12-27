/**
 * Work on a public holiday by a salaried employee. BCEA 75 of 1997 s18(2)(b): on a day they would ordinarily work, at least
 * double the day's wage, or, if greater, the day's wage plus the amount earned for the time worked. s18(3): otherwise the
 * day's wage plus the amount earned. The salary holds one day's wage on an ordinary day, so that much is not paid again.
 * GN R.5970 (Government Gazette 52232, 7 March 2025) and GN 7384 (Government Gazette 54544, 17 April 2026): above the s6(3)
 * earnings threshold s18(3) does not apply.
 * Figures: R20 000 a month over 40 hours a week = R115.3846... an hour; a day of 8 hours = R923.08 (rounded once, at the end:
 * "at least double" is not met by a rate first cut to R115.38).
 */
import { describe, expect, it } from 'vitest';
import { etiHoursOf } from '@/modules/accounting/services/payroll/etiHours';
import { formatMoney } from '@/lib/money/formatMoney';
import { mapEmployeeComponent } from '@/modules/accounting/services/payroll/payrollComponentService';
import { calculatePayrollLine } from '@/modules/accounting/services/payroll/payrollCalculator';
import {
  describeHolidayPay, holidayExtraHoursWorked, holidayHoursOnTop, publicHolidaysBetween, salariedHolidayPay,
} from '@/modules/accounting/services/payroll/payrollHolidayPay';
import { DOUBLE_TIME_IN_HOLIDAY_PERIOD, HOLIDAY_ABOVE_BCEA_THRESHOLD, HOLIDAY_ON_SUNDAY, holidayLineWarnings } from '@/modules/accounting/services/payroll/payrollHolidayLine';
import {
  exactHourlyRate, overtimeAmountCents, overtimeHourlyRate, overtimeThresholdWarnings, regularAnnualEarnings,
} from '@/modules/accounting/services/payroll/payrollRunInputUnits';
import { saPublicHolidays } from '@/lib/saPublicHolidays';
import { quantitiesFromBreakdown } from '@/modules/accounting/services/payroll/payslipQuantities';
import type { EmployeeComponent, PayrollEmployee } from '@/modules/accounting/services/payroll/payrollTypes';

const day = (hoursWorked: number, ordinaryDay = true) => ({ hoursWorked, dayHours: 8, ordinaryDay });
const comp = (code: string, amount: number, more: Partial<EmployeeComponent> = {}): EmployeeComponent => ({
  component: { id: code, name: code === '3601' ? 'Basic Salary' : 'Overtime', sarsSourceCode: code, componentType: 'earning', isTaxable: true, isUifApplicable: true, isSdlApplicable: true },
  amount, ...more,
});
const salary = (amount = 20000) => comp('3601', amount, { isRecurring: true });
const holidayRow = (hoursWorked: number, ordinaryDay = true, date = '2026-12-25') => {
  const work = day(hoursWorked, ordinaryDay);
  const pay = salariedHolidayPay(work, 115.38);
  return comp('3607', pay.amountCents / 100, {
    isRecurring: false, quantity: pay.hoursOnTop, quantityUnit: 'hour', rateMultiplier: 1, holiday: { date, ...work },
  });
};
const employee = (more: Partial<PayrollEmployee> = {}): PayrollEmployee => ({
  id: 'e1', companyId: 'c', employeeNumber: 'E1', firstName: 'A', lastName: 'B', employmentType: 'permanent', payFrequency: 'monthly',
  startDate: new Date(2020, 0, 1), dateOfBirth: new Date(1986, 0, 1), uifExcluded: false, medicalAidMainMember: false,
  medicalAidDependantsCount: 0, taxStatus: 'employee', payBasis: 'monthly', hoursPerWeek: 40, hoursPerDay: 8, ...more,
} as PayrollEmployee);
const december = { month: 12, year: 2026 };
const line = (components: EmployeeComponent[]) => calculatePayrollLine({
  employee: employee(), components, period: december, taxYear: 2027, annualPayrollEstimate: 10_000_000,
});

describe('what is owed on top of the salary', () => {
  it.each([
    ['an ordinary day, part of it worked: one more day (s18(2)(b), double)', day(3), 8],
    ['an ordinary day, a full day worked: one more day', day(8), 8],
    ['an ordinary day, longer than a day worked: the hours worked (s18(2)(b), the greater)', day(10), 10],
    ['not a day they ordinarily work: one day and the hours worked (s18(3))', day(6, false), 14],
  ])('%s', (_name, work, hours) => {
    expect(holidayHoursOnTop(work)).toBe(hours);
  });

  it('is priced at the ordinary rate, in cents, as overtime at 1x would be', () => {
    expect(salariedHolidayPay(day(8), 115.38)).toEqual({ hoursOnTop: 8, amountCents: 92304 });
    expect(salariedHolidayPay(day(6, false), 115.38)).toEqual({ hoursOnTop: 14, amountCents: 161532 });
    expect(salariedHolidayPay(day(7.33, false), 115.38).amountCents).toBe(overtimeAmountCents(15.33, 115.38, 1));
    expect(salariedHolidayPay(day(8), 100).amountCents).toBe(80000); // a weekly R4 000 over 40 hours
  });

  it('multiplies the unrounded rate and rounds once at the end; overtime keeps its rate to the cent', () => {
    const rate = exactHourlyRate(employee(), 20000)!;
    expect(rate.toFixed(6)).toBe('115.384615');
    expect(salariedHolidayPay(day(8), rate).amountCents).toBe(92308);
    expect(salariedHolidayPay(day(6, false), rate).amountCents).toBe(161538);
    // Half a cent goes up, whatever binary fraction the rate is: 0.5 h at R2.01 is R1.005.
    expect(salariedHolidayPay({ hoursWorked: 0.5, dayHours: 0.5, ordinaryDay: true }, 2.01).amountCents).toBe(101);
    expect(overtimeHourlyRate(employee(), 20000)).toBe(115.38);
  });

  it('counts as extra hours only what was worked beyond the day the salary already counts', () => {
    expect([day(3), day(8), day(10), day(6, false)].map(holidayExtraHoursWorked)).toEqual([0, 0, 2, 6]);
  });

  it('says how the hours were made up', () => {
    expect(describeHolidayPay(day(8))).toBe('Salary already holds one day (8.00 h); 8.00 h added (the greater of one day and the 8.00 h worked)');
    expect(describeHolidayPay(day(6, false))).toBe('Not a day they ordinarily work: one day (8.00 h) and the 6.00 h worked, 14.00 h added');
  });
});

describe('the public holidays of a period', () => {
  it('a holiday on a Sunday makes the Monday one too (Public Holidays Act s2(1))', () => {
    expect(publicHolidaysBetween('2027-12-01', '2027-12-31')).toEqual(['2027-12-16', '2027-12-25', '2027-12-26', '2027-12-27']);
    expect(publicHolidaysBetween('2026-08-01', '2026-08-31')).toEqual(['2026-08-09', '2026-08-10']);
  });
  it('counts a holiday on the first and on the last day of the period', () => {
    expect(publicHolidaysBetween('2026-12-16', '2026-12-25')).toEqual(['2026-12-16', '2026-12-25']);
  });

  it('keeps to the period, across a year end', () => {
    expect(publicHolidaysBetween('2026-12-28', '2027-01-03')).toEqual(['2027-01-01']);
    expect(publicHolidaysBetween('2026-06-17', '2026-06-30')).toEqual([]);
  });
  // Presidency statement, 15 September 2026, s2A of the Public Holidays Act 36 of 1994: the local government election day.
  it('holds a day the President proclaimed, for pay only: the statutory list that due dates use is unchanged', () => {
    expect(publicHolidaysBetween('2026-11-01', '2026-11-30')).toEqual(['2026-11-04']);
    expect(publicHolidaysBetween('2026-09-01', '2026-12-31')).toEqual(['2026-09-24', '2026-11-04', '2026-12-16', '2026-12-25', '2026-12-26']);
    expect(saPublicHolidays(2026)).not.toContain('2026-11-04');
  });
});

describe('a component row read without the holiday columns', () => {
  it('throws rather than reading as no holiday', () => {
    const row = { id: 'x', assignment_id: 'a', amount: 1, component_type: 'earning' };
    expect(() => mapEmployeeComponent(row)).toThrow(/did not select the holiday columns/);
    expect(mapEmployeeComponent({ ...row, holiday_date: null }).holiday).toBeUndefined();
  });
});

describe('the pay line', () => {
  it('adds one day to a salary for a full ordinary day, named with its date, and no extra ETI or payslip hours', () => {
    const result = line([salary(), holidayRow(8)]);
    expect(result.grossPay).toBe(20923.04);
    const item = result.componentBreakdown.find((i) => i.sarsSourceCode === '3607')!;
    expect(item).toMatchObject({ componentName: 'Overtime: public holiday worked 25 Dec 2026', quantity: 8, rateMultiplier: 1, holiday: { date: '2026-12-25', hoursWorked: 8 } });
    // BCEA s33(1)(g)(iii): the hours worked on the holiday are printed as such, once, and not again as overtime.
    expect(quantitiesFromBreakdown(result.componentBreakdown)).toMatchObject({ overtime: null, publicHoliday: { quantity: 8, unit: 'hour' } });
    const both = line([salary(), holidayRow(6, false, '2026-12-26'), holidayRow(10), comp('3607', 173.08, { quantity: 1, quantityUnit: 'hour', rateMultiplier: 1.5 })]);
    expect(quantitiesFromBreakdown(both.componentBreakdown)).toMatchObject({ overtime: { quantity: 1, unit: 'hour' }, publicHoliday: { quantity: 16, unit: 'hour' } });
    expect(etiHoursOf(employee(), december, null, [salary(), holidayRow(8)]).hours).toBe(173.33);
    expect(etiHoursOf(employee(), december, null, [salary(), holidayRow(10)]).hours).toBe(175.33);
  });

  const warnings = (components: EmployeeComponent[], payBasis = 'monthly', start = '2026-12-01', end = '2026-12-31') =>
    holidayLineWarnings({ components, payBasis, start, end, periodsInYear: 12 }).map((w) => w.code);
  const doubleTime = comp('3607', 1846.08, { quantity: 8, quantityUnit: 'hour', rateMultiplier: 2 });

  it('warns when a salaried line has 2x hours in a period with a public holiday, and only then', () => {
    expect(warnings([salary(), doubleTime])).toEqual([DOUBLE_TIME_IN_HOLIDAY_PERIOD]);
    expect(warnings([salary(), doubleTime], 'hourly')).toEqual([]);
    expect(warnings([salary(), doubleTime], 'monthly', '2026-10-01', '2026-10-31')).toEqual([]);
    expect(warnings([salary(), doubleTime], 'monthly', '2026-11-01', '2026-11-30')).toEqual([DOUBLE_TIME_IN_HOLIDAY_PERIOD]);
    expect(warnings([salary(), holidayRow(8)])).toEqual([]);
    // Holiday work is captured on monthly runs only: a weekly line is not sent to an entry it does not have.
    expect(holidayLineWarnings({ components: [salary(), doubleTime], payBasis: 'monthly', start: '2026-12-21', end: '2026-12-27', periodsInYear: 52 })).toEqual([]);
  });

  it('above the earnings threshold warns for a day not ordinarily worked (s18(3) excluded), never for an ordinary one', () => {
    expect(warnings([salary(30000), holidayRow(6, false)])).toEqual([HOLIDAY_ABOVE_BCEA_THRESHOLD]);
    expect(warnings([salary(30000), holidayRow(8)])).toEqual([]);
    expect(warnings([salary(20000), holidayRow(6, false)])).toEqual([]);
  });

  // s18(3) and s16 can give different amounts there; which applies is not chosen in code.
  it('warns that Sunday pay may be higher on a holiday that is a Sunday they do not ordinarily work, and only there', () => {
    const on = (date: string, ordinaryDay: boolean) => holidayLineWarnings({ components: [salary(), holidayRow(10, ordinaryDay, date)],
      payBasis: 'monthly', start: `${date.slice(0, 7)}-01`, end: `${date.slice(0, 7)}-31`, periodsInYear: 12 });
    const [warning] = on('2026-08-09', false);
    expect(warning).toMatchObject({ code: HOLIDAY_ON_SUNDAY, severity: 'warning' });
    expect(warning!.message).toMatch(/9 Aug 2026 is a Sunday.*Sunday pay \(BCEA s16\) may be higher/);
    expect(on('2026-08-09', true)).toEqual([]);
    expect(on('2026-12-26', false)).toEqual([]); // a Saturday
  });

  it.each([
    ['2026-04-01', '2026-04-30', 261_748.45, 'GN R.5970, Government Gazette 52232'],
    ['2026-12-01', '2026-12-31', 269_600.9, 'GN 7384, Government Gazette 54544'],
  ])('names the gazetted figure in force at %s..%s and its notice', (start, end, annual, notice) => {
    const [warning] = holidayLineWarnings({ components: [salary(30000), holidayRow(6, false)], payBasis: 'monthly', start, end, periodsInYear: 12 });
    expect(warning!.message).toContain(notice);
    expect(warning!.message).toContain(formatMoney(annual));
  });

  // GN R.5970 and GN 7384: earnings leave out subsistence and transport allowances and payments for overtime worked.
  it('leaves transport and subsistence allowances and every overtime code out of the earnings', () => {
    const left = ['3701', '3702', '3703', '3704', '3705', '3715', '3716', '3722', '3751', '3752', '3753', '3754', '3755', '3765', '3766', '3772', '3607', '3657']
      .map((code) => comp(code, 1000, { isRecurring: true }));
    expect(regularAnnualEarnings([salary(1000), comp('3713', 10), ...left], 12)).toBe(12120);
    expect(warnings([salary(22000), comp('3701', 5000), holidayRow(6, false)])).toEqual([]);
  });

  it('is not overtime at a multiplier to the overtime threshold warning', () => {
    expect(overtimeThresholdWarnings([salary(30000), holidayRow(8)], '2026-12-28', 12)).toEqual([]);
  });
});
