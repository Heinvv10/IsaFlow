/**
 * FibreFlow hour types to pay-run quantities (Hein's plan ruling 5, BCEA defaults), pure:
 *   ordinary           -> the run's hours (Basic Salary 3601 quantity) for hourly staff, one day for day-paid; a monthly
 *                         salary already pays them;
 *   overtime           -> overtime at 1.5x (BCEA s10(2));
 *   public_holiday     -> overtime at 2x (worked on a public holiday), only where 2x meets the BCEA s18 minimum and the salary
 *                         does not already hold the day (externalHoursDayRules);
 *   public_holiday_off -> hourly: the scheduled hours at 1x; day-paid: one day; monthly: nothing more (s18(2)(a));
 *   sunday             -> overtime at 2x, or 1.5x for an employee flagged "ordinarily works Sundays" (s16(1), s16(2));
 *   unpaid             -> nothing written: FibreFlow already leaves an unauthorised-absence day with no ordinary hours, so
 *                         the hours are simply not paid. A monthly salary cannot be reduced by hours here: the LINE is held.
 *   leave, sick        -> IsaFlow leave is not written by this path: the LINE is held, the worked hours go through.
 * A day counted (day-paid) or a holiday not worked needs FibreFlow to say it is an ordinary working day; a day-paid day
 * must also be a full approved day, never pro rata. A line dated after the employee's last working day is held, and so is a
 * holiday not worked on a date that also has hours worked: one ordinary day is paid once.
 * A held line is listed with its reason and entered by hand.
 */
import { dayHoldReason, workedHolidayReason } from './externalHoursDayRules';
import type { ContributionKind, ExternalHoursLine, HeldLine, HourTotals, HourType } from './externalHoursTypes';
import { KNOWN_HOUR_TYPES } from './externalHoursTypes';

export interface MappingTerms {
  payBasis: 'monthly' | 'hourly' | 'daily';
  ordinarilyWorksSundays: boolean;
  startDate: string | null;
  /** Their ordinary hours a day, which prices a day-paid worker's hour; null when not recorded. */
  hoursPerDay: number | null;
  /** Their last working day ('YYYY-MM-DD'), or null. */
  endDate: string | null;
}

/** Hundredths of an hour (of a day for `day`) per pay-run quantity, per pay period (the period key the caller routed each day to). */
export type PeriodContributions = Map<string, Record<ContributionKind, number>>;

export interface WorkerMapping {
  totals: HourTotals;
  heldLines: HeldLine[];
  contributions: PeriodContributions;
  /** Overtime hundredths by date, per `${periodKey}|${kind}`: they fill the parts of a period whose basic changes. */
  dates: Map<string, Record<string, number>>;
  /** Lines written whose pay rests on the company schedule standing in for a shift or flexible worker's own days. */
  onCompanySchedule: number;
  /** Lines written that rest on a permanent worker with no weekly hours being full-time. */
  onAssumedFullTime: number;
}

const zeroTotals = (): HourTotals => Object.fromEntries(KNOWN_HOUR_TYPES.map((t) => [t, 0])) as HourTotals;

/** One worker's totals by FibreFlow type, in hundredths. */
export function totalsOf(lines: readonly ExternalHoursLine[]): HourTotals {
  const totals = zeroTotals();
  for (const l of lines) totals[l.hourType] += Math.round(l.hours * 100);
  return totals;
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
  return hourType === 'public_holiday' ? workedHolidayReason(line, terms) : dayHoldReason(line, terms);
}

const WORKED: ReadonlySet<HourType> = new Set(['ordinary', 'overtime', 'sunday', 'public_holiday']);
const ALSO_WORKED = 'Hours worked are also locked for this date, so the holiday not worked is not paid on top: check the day in FibreFlow.';

/** Whether what this line pays turns on which days the worker ordinarily works. */
function restsOnSchedule({ hourType }: ExternalHoursLine, terms: MappingTerms): boolean {
  if (terms.payBasis === 'monthly') return false;
  return hourType === 'public_holiday_off' || hourType === 'public_holiday' || (terms.payBasis === 'daily' && hourType === 'ordinary');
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
export function mapWorker(
  lines: readonly ExternalHoursLine[], terms: MappingTerms, periodOf: (workDate: string) => string,
  /** Why a day that would be written is held for the month end (externalHoursMonthEnd). */
  monthEndOf: (workDate: string) => string | null = () => null,
): WorkerMapping {
  const totals = totalsOf(lines);
  const contributions: PeriodContributions = new Map();
  const dates: WorkerMapping['dates'] = new Map();
  const heldLines: HeldLine[] = [];
  let onCompanySchedule = 0;
  let onAssumedFullTime = 0;
  const workedDates = new Set(lines.filter((l) => WORKED.has(l.hourType)).map((l) => l.workDate));
  for (const l of lines) {
    const kind = KIND_OF[l.hourType](terms);
    const reason = lineHoldReason(l, terms) ?? (kind && l.hourType === 'public_holiday_off' && workedDates.has(l.workDate) ? ALSO_WORKED : null);
    if (reason) {
      const day = l.hourType === 'public_holiday' && terms.payBasis === 'monthly' ? { ordinaryDay: l.ordinaryDay } : {};
      heldLines.push({ workDate: l.workDate, hourType: l.hourType, hours: l.hours, reason, ...day });
      continue;
    }
    if (!kind) continue;
    const monthEnd = monthEndOf(l.workDate);
    if (monthEnd) {
      heldLines.push({ workDate: l.workDate, hourType: l.hourType, hours: l.hours, reason: monthEnd, monthEnd: true, kind });
      continue;
    }
    if (l.assumedSchedule && restsOnSchedule(l, terms)) onCompanySchedule += 1;
    if (l.assumedFullTime && restsOnSchedule(l, terms)) onAssumedFullTime += 1;
    const key = periodOf(l.workDate);
    const slot = contributions.get(key) ?? { ordinary: 0, day: 0, overtime_1_5: 0, overtime_2: 0 };
    slot[kind] += kind === 'day' ? 100 : Math.round(l.hours * 100);
    contributions.set(key, slot);
    if (kind === 'overtime_1_5' || kind === 'overtime_2') {
      const of = dates.get(`${key}|${kind}`) ?? {};
      of[l.workDate] = (of[l.workDate] ?? 0) + Math.round(l.hours * 100);
      dates.set(`${key}|${kind}`, of);
    }
  }
  return { totals, heldLines, contributions, dates, onCompanySchedule, onAssumedFullTime };
}
