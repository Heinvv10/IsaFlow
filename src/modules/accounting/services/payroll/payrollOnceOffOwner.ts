/**
 * Which weekly or fortnightly run a once-off belongs to: the first run that reads it and is still open. A run reads it
 * when its window covers the run's last day, or starts in the run's days; once a run holds it, no other run takes it
 * (payrollOnceOffHold). Pure: the one rule for the reader's window and for every guard that asks whether a run can
 * still pay a once-off.
 */
import { dayNumber, isoOfDay, periodDays, periodsAround, type PayWeekSettings, type PeriodFrequency, type RunPeriod } from './payrollPayWeek';

export interface OnceOffWindow { from: string; to: string | null }

/** Whether a run of the days `start` to `end` reads a once-off of this window. A cancelled row (ends before it starts) is never read. */
export function windowReachesRun(w: OnceOffWindow, start: string, end: string): boolean {
  if (w.to !== null && w.to < w.from) return false;
  return w.from <= end && (w.to === null || w.to >= end || w.from >= start);
}

export interface OnceOffTerms {
  /** The last day of the latest paid run of the frequency; null when none is paid. */
  paidThrough: string | null;
  startDate: string | null;
  endDate: string | null;
}

/**
 * The period that would pay this once-off: the first, from the one holding its date, that reads it, takes the employee
 * in and lies after every paid run. Null: no run can pay it. A fortnightly company with no first fortnight date has no
 * periods, and the answer is null: ask only once it is set.
 */
export function onceOffPayingPeriod(
  w: OnceOffWindow, frequency: PeriodFrequency, payWeek: PayWeekSettings, terms: OnceOffTerms,
): RunPeriod | null {
  let period = periodsAround(frequency, payWeek, w.from, 0, 0)[0];
  while (period && windowReachesRun(w, period.periodStart, period.periodEnd)) {
    if (terms.endDate !== null && period.periodStart > terms.endDate) return null;
    const employed = terms.startDate === null || period.periodEnd >= terms.startDate;
    if (employed && (terms.paidThrough === null || period.periodEnd > terms.paidThrough)) return period;
    const next = isoOfDay(dayNumber(period.periodStart)! + periodDays(frequency));
    period = periodsAround(frequency, payWeek, next, 0, 0)[0];
  }
  return null;
}
