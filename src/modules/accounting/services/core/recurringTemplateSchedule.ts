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

/** A chosen day of the month that cannot be stored. The message is the sentence the caller is answered with. */
export class RecurringRunDayError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RecurringRunDayError';
  }
}

/** Refuses, before anything is written, a chosen day on a template that does not run by the month or on a date it cannot be. */
export function assertRunDay(nextRunDate: string | null | undefined, frequency: string, chosen: number): void {
  if (!MONTH_BASED.includes(frequency)) throw new RecurringRunDayError(`A ${frequency} template has no day of the month.`);
  if (!nextRunDate) throw new RecurringRunDayError('Set a next run date before choosing a day of the month.');
  const days = runDayChoices(nextRunDate);
  if (!days.includes(chosen)) {
    const fits = days.length > 1 ? `${days[0]} to ${days[days.length - 1]}` : String(days[0]);
    throw new RecurringRunDayError(`Day ${chosen} does not fit a next run date of ${nextRunDate}: choose ${fits}, or change the date.`);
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
