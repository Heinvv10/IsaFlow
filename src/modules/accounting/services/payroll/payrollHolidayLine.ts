/**
 * A pay line's public holiday rows (payrollHolidayPay): how they are named on the line and payslip, and the two warnings
 * about them. Neither refuses anything.
 */
import { formatMoney } from '@/lib/money/formatMoney';
import { formatDisplayDate } from '@/utils/dateFormat';
import { publicHolidaysBetween } from './payrollHolidayPay';
import { bceaThresholdNoticeAt, regularAnnualEarnings } from './payrollRunInputUnits';
import type { EmployeeComponent, ValidationResult } from './payrollTypes';

export const HOLIDAY_ABOVE_BCEA_THRESHOLD = 'HOLIDAY_ABOVE_BCEA_THRESHOLD';
export const DOUBLE_TIME_IN_HOLIDAY_PERIOD = 'DOUBLE_TIME_IN_HOLIDAY_PERIOD';

export function labelHolidayRows(components: EmployeeComponent[]): EmployeeComponent[] {
  return components.map((c) => (c.holiday
    ? { ...c, component: { ...c.component, name: `${c.component.name}: public holiday worked ${formatDisplayDate(c.holiday.date)}` } }
    : c));
}

export function holidayLineWarnings({ components, payBasis, start, end, periodsInYear }: {
  components: EmployeeComponent[]; payBasis: string; start: string; end: string; periodsInYear: number;
}): ValidationResult[] {
  if (payBasis !== 'monthly') return []; // only a fixed salary already holds the day
  const out: ValidationResult[] = [];
  const holidays = publicHolidaysBetween(start, end);
  if (holidays.length > 0 && components.some((c) => !c.holiday && c.rateMultiplier === 2 && c.quantityUnit === 'hour')) {
    out.push({ code: DOUBLE_TIME_IN_HOLIDAY_PERIOD, severity: 'warning',
      message: `Hours at 2x are captured and this period has a public holiday (${holidays.map((d) => formatDisplayDate(d)).join(', ')}). `
        + '2x is for Sunday work. Work on a public holiday belongs under Public holiday work: the salary already pays the day, so 2x on top pays it three times.' });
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
