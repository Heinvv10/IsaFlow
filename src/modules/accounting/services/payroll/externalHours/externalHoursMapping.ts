/**
 * FibreFlow hour types to pay-run quantities (Hein's plan ruling 5, BCEA defaults), pure:
 *   ordinary        -> the run's hours (Basic Salary 3601 quantity), hourly-paid staff only: a monthly salary already pays them;
 *   overtime        -> overtime at 1.5x (BCEA s10(2));
 *   public_holiday  -> overtime at 2x (worked on a public holiday, s18(3));
 *   sunday          -> overtime at 2x, or 1.5x for an employee flagged "ordinarily works Sundays" (s16(1), s16(2));
 *   unpaid          -> nothing written: FibreFlow already leaves an unauthorised-absence day with no ordinary hours, so the
 *                      hours are simply not paid. A monthly salary cannot be reduced by hours here, so that worker is held.
 *   leave, sick     -> IsaFlow leave is not written by this path (#1662 decision point): the worker is held.
 * A held worker gets nothing from this push; the reason says why.
 */
import type { ContributionKind, ExternalHoursLine, HourTotals, HourType } from './externalHoursTypes';
import { KNOWN_HOUR_TYPES } from './externalHoursTypes';

export interface MappingTerms {
  payBasis: 'monthly' | 'hourly' | 'daily';
  ordinarilyWorksSundays: boolean;
}

/** Hundredths of an hour per pay-run quantity, per pay period (the period key the caller routed each day to). */
export type PeriodContributions = Map<string, Record<ContributionKind, number>>;

export interface WorkerMapping {
  totals: HourTotals;
  held: string | null;
  contributions: PeriodContributions;
}

const h = (hundredths: number) => (hundredths / 100).toFixed(2);
const zeroTotals = (): HourTotals => Object.fromEntries(KNOWN_HOUR_TYPES.map((t) => [t, 0])) as HourTotals;

/** One worker's totals by FibreFlow type, in hundredths. */
export function totalsOf(lines: readonly ExternalHoursLine[]): HourTotals {
  const totals = zeroTotals();
  for (const l of lines) totals[l.hourType] += Math.round(l.hours * 100);
  return totals;
}

/** The reason this worker cannot be sent under the rulings, or null. */
export function holdReasonOf(totals: HourTotals, terms: MappingTerms): string | null {
  const away = totals.leave + totals.sick;
  if (away > 0) {
    return `${h(totals.leave)} hours of leave and ${h(totals.sick)} hours of sick leave this week: capture them in IsaFlow leave `
      + '(FibreFlow does not send leave yet). None of this worker\'s hours were sent.';
  }
  if (terms.payBasis === 'daily') {
    return 'Paid by the day in IsaFlow, and FibreFlow sends hours: enter their days on the run. None of their hours were sent.';
  }
  if (terms.payBasis === 'monthly' && totals.unpaid > 0) {
    return `${h(totals.unpaid)} unpaid hours on a monthly salary: capture the deduction on the run by hand. None of their hours were sent.`;
  }
  return null;
}

const SUNDAY_KIND = (terms: MappingTerms): ContributionKind => (terms.ordinarilyWorksSundays ? 'overtime_1_5' : 'overtime_2');
const KIND_OF: Record<HourType, (terms: MappingTerms) => ContributionKind | null> = {
  ordinary: (t) => (t.payBasis === 'hourly' ? 'ordinary' : null),
  overtime: () => 'overtime_1_5',
  public_holiday: () => 'overtime_2',
  sunday: SUNDAY_KIND,
  unpaid: () => null,
  leave: () => null,
  sick: () => null,
};

/** The worker's totals, hold reason and, when not held, what each pay period receives. */
export function mapWorker(lines: readonly ExternalHoursLine[], terms: MappingTerms, periodOf: (workDate: string) => string): WorkerMapping {
  const totals = totalsOf(lines);
  const held = holdReasonOf(totals, terms);
  const contributions: PeriodContributions = new Map();
  if (held) return { totals, held, contributions };
  for (const l of lines) {
    const kind = KIND_OF[l.hourType](terms);
    if (!kind) continue;
    const key = periodOf(l.workDate);
    const slot = contributions.get(key) ?? { ordinary: 0, overtime_1_5: 0, overtime_2: 0 };
    slot[kind] += Math.round(l.hours * 100);
    contributions.set(key, slot);
  }
  return { totals, held, contributions };
}
