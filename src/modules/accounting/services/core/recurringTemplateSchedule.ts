/**
 * When a recurring TEMPLATE is next due. Calendar-day strings throughout, so no server time zone can move a date.
 * Month ends follow `advanceDate` (gl/recurringSchedule): a day the target month lacks clamps, and a month end stays one.
 */
import { advanceDate } from '../gl/recurringSchedule';

const FREQUENCIES = ['daily', 'weekly', 'monthly', 'quarterly', 'annually'];

/** One interval on from `date` (YYYY-MM-DD). Throws on a frequency it does not know. */
function oneInterval(date: string, frequency: string): string {
  if (frequency !== 'daily') return advanceDate(date, frequency);
  const [year, month, day] = date.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10);
}

/** One interval on from `currentDate`'s UTC calendar day; an unknown frequency leaves the date as it is. */
export function calculateNextRunDate(currentDate: Date, frequency: string): Date {
  if (!FREQUENCIES.includes(frequency)) return new Date(currentDate);
  return new Date(oneInterval(currentDate.toISOString().slice(0, 10), frequency));
}

/**
 * The first date on the template's own schedule that is after `today`, counted from the date it was due on. One run
 * makes one document, so a period missed in between is skipped, never billed late.
 */
export function nextRunAfter(scheduled: string, frequency: string, today: string): string {
  let next = oneInterval(scheduled, frequency);
  while (next <= today) next = oneInterval(next, frequency);
  return next;
}
