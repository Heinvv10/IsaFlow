/**
 * When a recurring TEMPLATE is next due. Calendar-day strings throughout, so no server time zone can move a date.
 * A day the target month lacks clamps to its last day, and the template's anchor day brings it back afterwards.
 */
import { advanceDate, anchorDayFor } from '../gl/recurringSchedule';

const FREQUENCIES = ['daily', 'weekly', 'monthly', 'quarterly', 'annually'];
/** The frequencies that move by months, and so have a day of the month to keep. */
const MONTH_BASED = ['monthly', 'quarterly', 'annually'];

/** The day of the month a template's runs use, for the screen; null where the frequency has none. */
export function runDayFor(nextRunDate: string | null, frequency: string, storedAnchor: number | null): number | null {
  return nextRunDate && MONTH_BASED.includes(frequency) ? anchorDayFor(nextRunDate, storedAnchor) : null;
}

/** The days a template whose next run is `date` can be set to: the date's own, and at a month end every later one. */
export function runDayChoices(date: string): number[] {
  const day = Number(date.slice(8, 10));
  return Array.from({ length: 32 - day }, (_, i) => day + i).filter((chosen) => anchorDayFor(date, chosen) === chosen);
}

/** Refuses a chosen day the next run date cannot be, before anything is written. */
export function assertRunDay(nextRunDate: string | null | undefined, chosen: number): void {
  if (!nextRunDate || !runDayChoices(nextRunDate).includes(chosen)) {
    throw new Error(`Day ${chosen} does not agree with the next run date`);
  }
}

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
 * anchor day to store with it. One run makes one document: a late one covers the date that was due, the next may fall
 * in the same month, and any period between them gets none.
 */
export function nextRun(
  scheduled: string, frequency: string, today: string, storedAnchor: number | null,
): { nextRunDate: string; anchorDay: number | null } {
  const anchor = anchorDayFor(scheduled, storedAnchor);
  let next = oneInterval(scheduled, frequency, anchor);
  while (next <= today) next = oneInterval(next, frequency, anchor);
  return { nextRunDate: next, anchorDay: MONTH_BASED.includes(frequency) ? anchor : null };
}
