/**
 * A pay line's public holiday rows (payrollHolidayPay): how they are named on the line and payslip and the warnings about
 * them (none refuses anything). HOLIDAY_TERMS_CHANGED, the blocking error, and HOLIDAY_SALARY_EARNING are raised by
 * payrollRunHolidayGate.
 */
import { formatMoney } from '@/lib/money/formatMoney';
import { formatDisplayDate } from '@/utils/dateFormat';
import { isSunday, publicHolidaysBetween, sundayPayNote } from './payrollHolidayPay';
import { bceaThresholdNoticeAt, regularAnnualEarnings } from './payrollRunInputUnits';
import type { EmployeeComponent, ValidationResult } from './payrollTypes';

export const HOLIDAY_ABOVE_BCEA_THRESHOLD = 'HOLIDAY_ABOVE_BCEA_THRESHOLD';
export const DOUBLE_TIME_IN_HOLIDAY_PERIOD = 'DOUBLE_TIME_IN_HOLIDAY_PERIOD';
export const HOLIDAY_TERMS_CHANGED = 'HOLIDAY_TERMS_CHANGED';
/** The blocking error of payrollRunOvertimeGate. */
export const OVERTIME_SPLIT_NEEDED = 'OVERTIME_SPLIT_NEEDED';
export const OVERTIME_SALARY_EARNING = 'OVERTIME_SALARY_EARNING';
export const HOLIDAY_ON_SUNDAY = 'HOLIDAY_ON_SUNDAY';
export const HOLIDAY_SALARY_EARNING = 'HOLIDAY_SALARY_EARNING';

/** Names alone cannot tell a salary from another 3601 earning, so the one priced on is said where it is not "Basic Salary". */
export function salaryEarningWarning(dates: string[], earning: string): ValidationResult {
  return { code: HOLIDAY_SALARY_EARNING, severity: 'warning',
    message: `Public holiday work on ${dates.map((d) => formatDisplayDate(d)).join(', ')} is priced on "${earning}" as the basic salary, which is `
      + 'not called "Basic Salary". Check that it is the salary; if it is not, put the salary under "Basic Salary" and update the holiday work.' };
}

export function overtimeEarningWarning(earning: string): ValidationResult {
  return { code: OVERTIME_SALARY_EARNING, severity: 'warning',
    message: `Overtime is priced on "${earning}" as the basic salary, which is not called "Basic Salary". Check that it is the salary; `
      + 'if it is not, put the salary under "Basic Salary" and enter the hours again.' };
}

export function labelHolidayRows(components: EmployeeComponent[]): EmployeeComponent[] {
  return components.map((c) => (c.holiday
    ? { ...c, component: { ...c.component, name: `${c.component.name}: public holiday worked ${formatDisplayDate(c.holiday.date)}` } }
    : c));
}

export function holidayLineWarnings({ components, payBasis, start, end, periodsInYear }: {
  components: EmployeeComponent[]; payBasis: string; start: string; end: string; periodsInYear: number;
}): ValidationResult[] {
  // Only a fixed salary already holds the day, and holiday work is captured on monthly runs only.
  if (payBasis !== 'monthly' || periodsInYear !== 12) return [];
  const out: ValidationResult[] = [];
  const holidays = publicHolidaysBetween(start, end);
  if (holidays.length > 0 && components.some((c) => !c.holiday && c.rateMultiplier === 2 && c.quantityUnit === 'hour')) {
    out.push({ code: DOUBLE_TIME_IN_HOLIDAY_PERIOD, severity: 'warning',
      message: `Hours at 2x are captured and this period has a public holiday (${holidays.map((d) => formatDisplayDate(d)).join(', ')}). `
        + '2x is for Sunday work. Work on a public holiday belongs under Public holiday work: the salary already pays the day, so 2x on top pays it three times.' });
  }
  for (const c of components) {
    if (c.holiday && !c.holiday.ordinaryDay && isSunday(c.holiday.date)) {
      out.push({ code: HOLIDAY_ON_SUNDAY, severity: 'warning', message: sundayPayNote(c.holiday.date) });
    }
  }
  const notice = bceaThresholdNoticeAt(end);
  const annual = regularAnnualEarnings(components, periodsInYear);
  if (notice != null && annual > notice.annual && components.some((c) => c.holiday && !c.holiday.ordinaryDay)) {
    out.push({ code: HOLIDAY_ABOVE_BCEA_THRESHOLD, severity: 'warning',
      message: `Public holiday pay is captured for a day this employee does not ordinarily work, and they earn about ${formatMoney(annual)} a year, above the `
        + `BCEA earnings threshold of ${formatMoney(notice.annual)} (${notice.source}). BCEA s18(3) does not apply above it: pay this only if the contract or policy says so.` });
  }
  return out;
}
