/**
 * FibreFlow hour types to pay-run quantities (Hein's plan ruling 5, BCEA defaults), pure:
 *   ordinary           -> the run's hours (Basic Salary 3601 quantity) for hourly staff, one day for day-paid; a monthly
 *                         salary already pays them;
 *   overtime           -> overtime at 1.5x (BCEA s10(2));
 *   public_holiday     -> overtime at 2x (worked on a public holiday, s18(3));
 *   public_holiday_off -> hourly: the scheduled hours at 1x; day-paid: one day; monthly: nothing more (s18(2)(a));
 *   sunday             -> overtime at 2x, or 1.5x for an employee flagged "ordinarily works Sundays" (s16(1), s16(2));
 *   unpaid             -> nothing written: FibreFlow already leaves an unauthorised-absence day with no ordinary hours, so
 *                         the hours are simply not paid. A monthly salary cannot be reduced by hours here: the LINE is held.
 *   leave, sick        -> IsaFlow leave is not written by this path: the LINE is held, the worked hours go through.
 * A day counted (day-paid) or a holiday not worked needs FibreFlow to say it is an ordinary working day; a day-paid day
 * must also be a full approved day, never pro rata. A line dated after the employee's last working day is held.
 * A held line is listed with its reason and entered by hand.
 */
import type { ContributionKind, ExternalHoursLine, HeldLine, HourTotals, HourType, OrdinaryDay } from './externalHoursTypes';
import { KNOWN_HOUR_TYPES } from './externalHoursTypes';

export interface MappingTerms {
  payBasis: 'monthly' | 'hourly' | 'daily';
  ordinarilyWorksSundays: boolean;
  /** Their last working day ('YYYY-MM-DD'), or null. */
  endDate: string | null;
}

/** Hundredths of an hour (of a day for `day`) per pay-run quantity, per pay period (the period key the caller routed each day to). */
export type PeriodContributions = Map<string, Record<ContributionKind, number>>;

export interface WorkerMapping {
  totals: HourTotals;
  heldLines: HeldLine[];
  contributions: PeriodContributions;
}

const zeroTotals = (): HourTotals => Object.fromEntries(KNOWN_HOUR_TYPES.map((t) => [t, 0])) as HourTotals;

/** One worker's totals by FibreFlow type, in hundredths. */
export function totalsOf(lines: readonly ExternalHoursLine[]): HourTotals {
  const totals = zeroTotals();
  for (const l of lines) totals[l.hourType] += Math.round(l.hours * 100);
  return totals;
}

const NOT_ORDINARY: Record<Exclude<OrdinaryDay, 'yes'>, string> = {
  saturday: 'Saturday is not an ordinary working day of the company schedule',
  part_time: 'Part-time: the company schedule does not set their working days',
  unknown: 'FibreFlow did not say this is an ordinary working day',
};

/** Why a line whose pay turns on the day being an ordinary (and, for day-paid, a full) one is held, or null. */
function dayHoldReason({ hourType, ordinaryDay, dayFraction }: ExternalHoursLine, terms: MappingTerms): string | null {
  const daily = terms.payBasis === 'daily';
  if (!(daily ? hourType === 'ordinary' || hourType === 'public_holiday_off' : terms.payBasis === 'hourly' && hourType === 'public_holiday_off')) return null;
  const byHand = daily ? 'capture the day on the run by hand if it is owed.' : 'capture the holiday hours by hand if they are owed.';
  if (ordinaryDay !== 'yes') return `${NOT_ORDINARY[ordinaryDay]}: ${byHand}`;
  if (!daily || dayFraction === 1) return null;
  return dayFraction === null
    ? `FibreFlow did not say this is a full day: ${byHand}`
    : `Part of a day: a day-paid worker is not paid pro rata from FibreFlow, so ${byHand}`;
}

/** The reason one line is held while the worker's others are sent, or null. */
function lineHoldReason(line: ExternalHoursLine, terms: MappingTerms): string | null {
  const { hourType, workDate } = line;
  if (terms.endDate !== null && workDate > terms.endDate) {
    return `Dated after their last working day in IsaFlow (${terms.endDate}): check the date, or enter it by hand if it is owed.`;
  }
  if (hourType === 'leave') return 'Leave is not sent from FibreFlow: capture it in IsaFlow leave.';
  if (hourType === 'sick') return 'Sick leave is not sent from FibreFlow: capture it in IsaFlow leave.';
  if (hourType === 'unpaid' && terms.payBasis === 'monthly') {
    return 'Unpaid hours on a monthly salary: capture the deduction on the run by hand.';
  }
  return dayHoldReason(line, terms);
}

const SUNDAY_KIND = (terms: MappingTerms): ContributionKind => (terms.ordinarilyWorksSundays ? 'overtime_1_5' : 'overtime_2');
/** Ordinary time: hours for hourly staff, a day for day-paid, nothing on a monthly salary. */
const ORDINARY_KIND = (terms: MappingTerms): ContributionKind | null =>
  (terms.payBasis === 'hourly' ? 'ordinary' : terms.payBasis === 'daily' ? 'day' : null);
const KIND_OF: Record<HourType, (terms: MappingTerms) => ContributionKind | null> = {
  ordinary: ORDINARY_KIND,
  public_holiday_off: ORDINARY_KIND,
  overtime: () => 'overtime_1_5',
  public_holiday: () => 'overtime_2',
  sunday: SUNDAY_KIND,
  unpaid: () => null,
  leave: () => null,
  sick: () => null,
};

/** The worker's totals and what each pay period receives, and which lines are held. */
export function mapWorker(lines: readonly ExternalHoursLine[], terms: MappingTerms, periodOf: (workDate: string) => string): WorkerMapping {
  const totals = totalsOf(lines);
  const contributions: PeriodContributions = new Map();
  const heldLines: HeldLine[] = [];
  for (const l of lines) {
    const reason = lineHoldReason(l, terms);
    if (reason) {
      heldLines.push({ workDate: l.workDate, hourType: l.hourType, hours: l.hours, reason });
      continue;
    }
    const kind = KIND_OF[l.hourType](terms);
    if (!kind) continue;
    const key = periodOf(l.workDate);
    const slot = contributions.get(key) ?? { ordinary: 0, day: 0, overtime_1_5: 0, overtime_2: 0 };
    slot[kind] += kind === 'day' ? 100 : Math.round(l.hours * 100);
    contributions.set(key, slot);
  }
  return { totals, heldLines, contributions };
}
