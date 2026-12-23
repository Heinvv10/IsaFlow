/**
 * Work on a public holiday by an employee on a fixed salary (pay basis 'monthly', at any pay frequency). Pure: the grid's
 * preview and the server's write share it, and so does anything else that proposes this amount.
 *
 * BCEA 75 of 1997 s18(2): on a day the employee would ordinarily work, the holiday pays at least the ordinary day's wage if
 * not worked (a); if worked, at least double (a), or, if greater, (a) plus the amount earned for the time worked (b).
 * s18(3): worked on a day they would not ordinarily work, the ordinary daily wage plus the amount earned for the work.
 * A salary already pays (a) on an ordinary day, so what is added on top is:
 *   - an ordinary day: the greater of one ordinary day and the hours worked;
 *   - any other day:   one ordinary day plus the hours worked.
 * Above the s6(3) earnings threshold s18(3) does not apply (GN 7384, Government Gazette 54544, 17 April 2026, and before it
 * GN R.5970, Government Gazette 52232, 7 March 2025: excluded from sections 9, 10, 11, 12, 14, 15, 16, 17(2) and 18(3));
 * s18(2) still does. That is warned, never refused (payrollHolidayLine).
 */
import { saPublicHolidays } from '@/lib/saPublicHolidays';

/** The multiplier a holiday row is stored with: its hours are the ones owed, at the ordinary rate. */
export const HOLIDAY_WORK_MULTIPLIER = 1;

export interface HolidayWork {
  /** The public holiday, 'YYYY-MM-DD'. */
  date: string;
  hoursWorked: number;
  /** The employee's ordinary hours a day when it was captured. */
  dayHours: number;
  /** A day they would ordinarily work. */
  ordinaryDay: boolean;
}

type Worked = Omit<HolidayWork, 'date'>;

const hundredths = (n: number): number => Math.round(n * 100);

/** The hours owed on top of the salary. */
export function holidayHoursOnTop({ hoursWorked, dayHours, ordinaryDay }: Worked): number {
  const worked = hundredths(hoursWorked);
  const day = hundredths(dayHours);
  return (ordinaryDay ? Math.max(day, worked) : day + worked) / 100;
}

/** What is added to the pay, in whole cents, at the employee's ordinary hourly rate. */
export function salariedHolidayPay(work: Worked, hourlyRate: number): { hoursOnTop: number; amountCents: number } {
  const hoursOnTop = holidayHoursOnTop(work);
  return { hoursOnTop, amountCents: Math.round((hundredths(hoursOnTop) * hundredths(hourlyRate)) / 100) };
}

/** Hours worked that the salary does not already count as paid hours (ETI s7(5) and the payslip's overtime hours). */
export function holidayExtraHoursWorked({ hoursWorked, dayHours, ordinaryDay }: Worked): number {
  return ordinaryDay ? Math.max(0, hundredths(hoursWorked) - hundredths(dayHours)) / 100 : hoursWorked;
}

/** How the hours on top were made up, in words. */
export function describeHolidayPay(work: Worked): string {
  const onTop = holidayHoursOnTop(work).toFixed(2);
  const day = work.dayHours.toFixed(2);
  const worked = work.hoursWorked.toFixed(2);
  return work.ordinaryDay
    ? `Salary already holds one day (${day} h); ${onTop} h added (the greater of one day and the ${worked} h worked)`
    : `Not a day they ordinarily work: one day (${day} h) and the ${worked} h worked, ${onTop} h added`;
}

/** The public holidays from `start` to `end`, inclusive (a holiday on a Sunday brings the Monday with it: saPublicHolidays). */
export function publicHolidaysBetween(start: string, end: string): string[] {
  const years = new Set([Number(start.slice(0, 4)), Number(end.slice(0, 4))]);
  return [...years].flatMap((y) => saPublicHolidays(y)).filter((d) => d >= start && d <= end);
}

/** Monday to Friday: what "a day they ordinarily work" starts as, for the user to change. */
export function isWeekday(date: string): boolean {
  const day = new Date(`${date}T00:00:00Z`).getUTCDay();
  return day >= 1 && day <= 5;
}
