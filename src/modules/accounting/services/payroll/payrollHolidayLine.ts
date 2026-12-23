/**
 * A pay line's public holiday rows (payrollHolidayPay): how they are named on the line and payslip, the two warnings about
 * them (neither refuses anything) and the error that holds the run when the terms they were captured under no longer hold
 * (payrollRunHolidayGate refuses its approval).
 */
import { formatMoney } from '@/lib/money/formatMoney';
import { fmtDate } from '@/lib/fmtDate';
import { formatDisplayDate } from '@/utils/dateFormat';
import { isSunday, publicHolidaysBetween, sundayPayNote } from './payrollHolidayPay';
import { bceaThresholdNoticeAt, regularAnnualEarnings } from './payrollRunInputUnits';
import type { EmployeeComponent, PayrollEmployee, ValidationResult } from './payrollTypes';

export const HOLIDAY_ABOVE_BCEA_THRESHOLD = 'HOLIDAY_ABOVE_BCEA_THRESHOLD';
export const DOUBLE_TIME_IN_HOLIDAY_PERIOD = 'DOUBLE_TIME_IN_HOLIDAY_PERIOD';
export const HOLIDAY_TERMS_CHANGED = 'HOLIDAY_TERMS_CHANGED';
export const HOLIDAY_ON_SUNDAY = 'HOLIDAY_ON_SUNDAY';

/** Never paid silently, never dropped silently: the amount stays on the line, which cannot be approved. */
export function holidayTermsErrors(
  components: EmployeeComponent[], employee: Pick<PayrollEmployee, 'payBasis' | 'payFrequency' | 'startDate' | 'endDate'>,
): ValidationResult[] {
  return components.flatMap((c): ValidationResult[] => {
    if (!c.holiday) return [];
    const { date } = c.holiday;
    const flags = [['Taxable', c.component.isTaxable], ['UIF', c.component.isUifApplicable], ['SDL', c.component.isSdlApplicable]];
    const off = flags.filter(([, on]) => !on).map(([name]) => name);
    const why = [
      employee.payBasis !== 'monthly' && 'they are no longer on a fixed salary',
      (employee.payFrequency ?? 'monthly') !== 'monthly' && 'they are no longer paid monthly',
      (date < fmtDate(employee.startDate) || (employee.endDate != null && date > fmtDate(employee.endDate))) && 'they were not employed on that day',
      off.length > 0 && `switch on ${off.join(', ')} on the earning "${c.component.name}" (code 3607) again`,
    ].filter(Boolean);
    return why.length === 0 ? [] : [{ code: HOLIDAY_TERMS_CHANGED, severity: 'error',
      message: `Public holiday work on ${formatDisplayDate(date)} no longer fits: ${why.join('; ')}. Remove it under Public holiday work on the pay run, `
        + 'or correct what changed, then recalculate.' }];
  });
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
