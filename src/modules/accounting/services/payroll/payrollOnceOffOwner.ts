/**
 * Which run a weekly or fortnightly once-off belongs to: the first open run whose days overlap the once-off's window,
 * with no look-back beyond that. A run does not take one another run holds (payrollOnceOffHold). Pure: the one rule for
 * the reader's window and for every guard that asks whether a run can still pay a once-off.
 */
import { dayNumber, isoOfDay, periodDays, periodsAround, type PayWeekSettings, type PeriodFrequency, type RunPeriod } from './payrollPayWeek';

export interface OnceOffWindow { from: string; to: string | null }

/** Whether the window overlaps the days `start` to `end`. A cancelled row (ends before it starts) overlaps nothing. */
export function windowReachesRun(w: OnceOffWindow, start: string, end: string): boolean {
  if (w.to !== null && w.to < w.from) return false;
  return w.from <= end && (w.to === null || w.to >= start);
}

export interface OnceOffTerms {
  /** The first days of the periods of the frequency that have a paid run. */
  paid: ReadonlySet<string>;
  startDate: string | null;
  endDate: string | null;
}

/**
 * The period that would pay this once-off: the first one its window overlaps that takes the employee in and has no paid
 * run. Null: no run can pay it. A fortnightly company with no first fortnight date has no periods, and the answer is
 * null: ask only once it is set.
 */
export function onceOffPayingPeriod(
  w: OnceOffWindow, frequency: PeriodFrequency, payWeek: PayWeekSettings, terms: OnceOffTerms,
): RunPeriod | null {
  let period = periodsAround(frequency, payWeek, w.from, 0, 0)[0];
  while (period && windowReachesRun(w, period.periodStart, period.periodEnd)) {
    if (terms.endDate !== null && period.periodStart > terms.endDate) return null;
    const employed = terms.startDate === null || period.periodEnd >= terms.startDate;
    if (employed && !terms.paid.has(period.periodStart)) return period;
    const next = isoOfDay(dayNumber(period.periodStart)! + periodDays(frequency));
    period = periodsAround(frequency, payWeek, next, 0, 0)[0];
  }
  return null;
}
