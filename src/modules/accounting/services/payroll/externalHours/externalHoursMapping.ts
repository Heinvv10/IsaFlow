/**
 * FibreFlow hour types to pay-run quantities (Hein's plan ruling 5, BCEA defaults), pure:
 *   ordinary        -> the run's hours (Basic Salary 3601 quantity), hourly-paid staff only: a monthly salary already pays them;
 *   overtime        -> overtime at 1.5x (BCEA s10(2));
 *   public_holiday  -> overtime at 2x (worked on a public holiday, s18(3));
 *   sunday          -> overtime at 2x, or 1.5x for an employee flagged "ordinarily works Sundays" (s16(1), s16(2));
 *   unpaid          -> nothing written: FibreFlow already leaves an unauthorised-absence day with no ordinary hours, so the
 *                      hours are simply not paid. A monthly salary cannot be reduced by hours here, so that LINE is held.
 *   leave, sick     -> IsaFlow leave is not written by this path: the LINE is held, the worked hours go through.
 * A line dated after the employee's last working day is held; earlier ones are sent.
 * A held line is listed with its reason and entered by hand. A held worker (day-paid) gets nothing from this push.
 */
import type { ContributionKind, ExternalHoursLine, HeldLine, HourTotals, HourType } from './externalHoursTypes';
import { KNOWN_HOUR_TYPES } from './externalHoursTypes';

export interface MappingTerms {
  payBasis: 'monthly' | 'hourly' | 'daily';
  ordinarilyWorksSundays: boolean;
  /** Their last working day ('YYYY-MM-DD'), or null. */
  endDate: string | null;
}

/** Hundredths of an hour per pay-run quantity, per pay period (the period key the caller routed each day to). */
export type PeriodContributions = Map<string, Record<ContributionKind, number>>;

export interface WorkerMapping {
  totals: HourTotals;
  held: string | null;
  heldLines: HeldLine[];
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

/** The reason nothing of this worker's can be sent under the rulings, or null. */
export function holdReasonOf(terms: MappingTerms): string | null {
  return terms.payBasis === 'daily'
    ? 'Paid by the day in IsaFlow, and FibreFlow sends hours: enter their days on the run. None of their hours were sent.'
    : null;
}

/** The reason one line is held while the worker's others are sent, or null. */
function lineHoldReason({ hourType, workDate }: ExternalHoursLine, terms: MappingTerms): string | null {
  if (terms.endDate !== null && workDate > terms.endDate) {
    return `Dated after their last working day in IsaFlow (${terms.endDate}): check the date, or enter it by hand if it is owed.`;
  }
  if (hourType === 'leave') return 'Leave is not sent from FibreFlow: capture it in IsaFlow leave.';
  if (hourType === 'sick') return 'Sick leave is not sent from FibreFlow: capture it in IsaFlow leave.';
  if (hourType === 'unpaid' && terms.payBasis === 'monthly') {
    return 'Unpaid hours on a monthly salary: capture the deduction on the run by hand.';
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

/** The worker's totals, hold reason and, when not held, what each pay period receives and which lines are held. */
export function mapWorker(lines: readonly ExternalHoursLine[], terms: MappingTerms, periodOf: (workDate: string) => string): WorkerMapping {
  const totals = totalsOf(lines);
  const held = holdReasonOf(terms);
  const contributions: PeriodContributions = new Map();
  const heldLines: HeldLine[] = [];
  if (held) return { totals, held, heldLines, contributions };
  for (const l of lines) {
    const reason = lineHoldReason(l, terms);
    if (reason) {
      heldLines.push({ workDate: l.workDate, hourType: l.hourType, hours: l.hours, reason });
      continue;
    }
    const kind = KIND_OF[l.hourType](terms);
    if (!kind) continue;
    const key = periodOf(l.workDate);
    const slot = contributions.get(key) ?? { ordinary: 0, overtime_1_5: 0, overtime_2: 0 };
    slot[kind] += Math.round(l.hours * 100);
    contributions.set(key, slot);
  }
  return { totals, held, heldLines, contributions };
}
