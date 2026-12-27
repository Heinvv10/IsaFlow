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
import { formatDisplayDate } from '@/utils/dateFormat';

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

/**
 * What is added to the pay, at the employee's ordinary hourly rate UNROUNDED (exactHourlyRate): rounded once, to the cent, at
 * the end, so it is never "less than double" by a rate cut first. Six decimals first take off the binary noise of the product.
 */
export function salariedHolidayPay(work: Worked, hourlyRate: number): { hoursOnTop: number; amountCents: number } {
  const hoursOnTop = holidayHoursOnTop(work);
  return { hoursOnTop, amountCents: Math.round(Math.round(hundredths(hoursOnTop) * hourlyRate * 1e6) / 1e6) };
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

/**
 * Days the President declared a public holiday under s2A of the Public Holidays Act 36 of 1994. For PAY only: they are not in
 * saPublicHolidays, which due dates and working days use. Add a day here only with the declaration it comes from.
 */
export const PROCLAIMED_HOLIDAYS: ReadonlyArray<{ date: string; source: string }> = [
  // Local government election day. https://www.gov.za/news/media-statements/president-cyril-ramaphosa-declares-election-day
  { date: '2026-11-04', source: 'The Presidency, media statement of 15 September 2026' },
];

/**
 * The public holidays from `start` to `end`, inclusive, proclaimed ones included (a holiday on a Sunday brings the Monday
 * with it: saPublicHolidays).
 */
export function publicHolidaysBetween(start: string, end: string): string[] {
  const years = new Set([Number(start.slice(0, 4)), Number(end.slice(0, 4))]);
  const all = new Set([...[...years].flatMap((y) => saPublicHolidays(y)), ...PROCLAIMED_HOLIDAYS.map((h) => h.date)]);
  return [...all].filter((d) => d >= start && d <= end).sort();
}

/** Why the employee page, a package and the like leave a holiday row alone: only the pay-run panel knows what it was worked out from. */
export function holidayRowIsThePanels(date: string): string {
  return `This is public holiday work (${formatDisplayDate(date)}): change or remove it under Public holiday work on the pay run for that month, not here.`;
}

/** A holiday that is a Sunday: s16 (Sunday work) and s18(3) can give different amounts, and which applies is not chosen here. */
export const isSunday = (date: string): boolean => new Date(`${date}T00:00:00Z`).getUTCDay() === 0;
export const sundayPayNote = (date: string): string => `${formatDisplayDate(date)} is a Sunday they do not ordinarily work. This is the public holiday pay `
  + '(BCEA s18(3)); Sunday pay (BCEA s16) may be higher: check before you pay it.';

/** Monday to Friday: what "a day they ordinarily work" starts as, for the user to change. */
export function isWeekday(date: string): boolean {
  const day = new Date(`${date}T00:00:00Z`).getUTCDay();
  return day >= 1 && day <= 5;
}
