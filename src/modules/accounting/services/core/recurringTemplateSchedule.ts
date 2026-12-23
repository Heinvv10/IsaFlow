/**
 * When a recurring TEMPLATE is next due. Calendar-day strings throughout, so no server time zone can move a date.
 * A day the target month lacks clamps to its last day, and the template's anchor day brings it back afterwards.
 */
import { advanceDate, anchorDayFor } from '../gl/recurringSchedule';

const FREQUENCIES = ['daily', 'weekly', 'monthly', 'quarterly', 'annually'];
/** The frequencies that move by months, and so have a day of the month to keep. */
const MONTH_BASED = ['monthly', 'quarterly', 'annually'];

/** One interval on from `date` (YYYY-MM-DD). Throws on a frequency it does not know. */
function oneInterval(date: string, frequency: string, anchorDay: number): string {
  if (frequency !== 'daily') return advanceDate(date, frequency, anchorDay);
  const [year, month, day] = date.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10);
}

/** One interval on from `currentDate`'s UTC calendar day; an unknown frequency leaves the date as it is. */
export function calculateNextRunDate(currentDate: Date, frequency: string): Date {
  if (!FREQUENCIES.includes(frequency)) return new Date(currentDate);
  return new Date(oneInterval(currentDate.toISOString().slice(0, 10), frequency, currentDate.getUTCDate()));
}

/**
 * The first date on the template's own schedule that is after `today`, counted from the date it was due on, and the
 * anchor day to store with it. One run makes one document, so a period missed in between is skipped, never billed late.
 */
export function nextRun(
  scheduled: string, frequency: string, today: string, storedAnchor: number | null,
): { nextRunDate: string; anchorDay: number | null } {
  const anchor = anchorDayFor(scheduled, storedAnchor);
  let next = oneInterval(scheduled, frequency, anchor);
  while (next <= today) next = oneInterval(next, frequency, anchor);
  return { nextRunDate: next, anchorDay: MONTH_BASED.includes(frequency) ? anchor : null };
}
