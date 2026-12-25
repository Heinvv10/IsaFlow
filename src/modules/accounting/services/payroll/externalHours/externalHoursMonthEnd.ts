/**
 * A FibreFlow week over two months, for monthly-paid staff (#1662, B4): the open month's days are applied and the other
 * month's are held. A date held this way is held by every later version of the lock, so a push never writes a day payroll
 * has dealt with. It stays on the banner of every later monthly run until payroll adds it to a run or dismisses it
 * (externalHoursDayActions).
 */
import { sql } from '@/lib/neon';
import type { DbRow } from '@/lib/neon';
import { OPEN_STATUSES, type RunSlot } from './externalHoursRuns';
import type { Contribution } from './externalHoursStore';
import { EXTERNAL_HOURS_SOURCE } from './externalHoursTypes';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const monthOf = (date: string) => date.slice(0, 7);
export const monthName = (date: string) => `${MONTHS[Number(date.slice(5, 7)) - 1]} ${date.slice(0, 4)}`;

/** `${employeeId}|${date}` of every date an earlier version of this lock held at a month end. */
export async function heldAtMonthEnd(companyId: string, lockId: string): Promise<ReadonlySet<string>> {
  const rows = (await sql`
    SELECT w.employee_id::text AS employee_id, line->>'workDate' AS date
      FROM payroll_external_hours_pushes p
      JOIN payroll_external_hours_workers w ON w.push_id = p.id AND w.company_id = ${companyId}::uuid
     CROSS JOIN LATERAL jsonb_array_elements(w.held_lines) AS line
     WHERE p.company_id = ${companyId}::uuid AND p.source = ${EXTERNAL_HOURS_SOURCE} AND p.external_lock_id = ${lockId}
       AND w.employee_id IS NOT NULL AND line->>'monthEnd' = 'true'
  `) as DbRow[];
  return new Set(rows.map((r) => `${String(r.employee_id)}|${String(r.date)}`));
}

/**
 * What the banner says of a held day now: the reason stored at the push says how the runs stood then. `ownRunOpen`: the
 * day is before the run looked at, and its own month's run is still open (the only place it can then be added).
 */
export function heldNowReason(date: string, added: boolean, ownRunOpen: boolean): string {
  if (added) return 'Held at the month end. FibreFlow has since sent other hours for this day.';
  const todo = ownRunOpen ? `the ${monthName(date)} pay run is still open, so add it there, or dismiss it` : 'add it to this run, or dismiss it';
  return `Held at the month end: ${todo}. A later push never writes it.`;
}

export interface MonthEndArgs {
  lockId: string;
  periodStart: string;
  periodEnd: string;
  runs: readonly RunSlot[];
  prior: readonly Contribution[];
  before: ReadonlySet<string>;
}

/**
 * Why this monthly-paid employee's line of `date` is held for the month end, or null. Held only where the other month of the
 * week has an open run and this date's month has none: with neither open, the whole push is refused as ever. A month this
 * lock has already written for them is not held: a change to it is refused as a change to an approved run.
 */
export function monthEndHold(args: MonthEndArgs, employeeId: string): (date: string) => string | null {
  const { lockId, periodStart, periodEnd, runs, prior, before } = args;
  const runsOn = (date: string) => runs.filter((r) => r.payFrequency === 'monthly' && r.periodStart <= date && r.periodEnd >= date);
  const isOpen = (date: string) => { const found = runsOn(date); return found.length === 1 && OPEN_STATUSES.has(found[0]!.status); };
  return (date) => {
    if (before.has(`${employeeId}|${date}`)) {
      return 'Held at the month end when this week was first sent: add it to a run here, or dismiss it. A later push never writes it.';
    }
    if (monthOf(periodStart) === monthOf(periodEnd)) return null;
    const other = monthOf(date) === monthOf(periodStart) ? periodEnd : periodStart;
    const found = runsOn(date);
    if (found.length > 1 || isOpen(date) || !isOpen(other)) return null;
    const written = prior.some((c) => c.lockId === lockId && c.employeeId === employeeId && c.payFrequency === 'monthly'
      && monthOf(c.periodStart) === monthOf(date));
    if (written) return null;
    return found.length === 0
      ? `No monthly pay run for ${monthName(date)} is open yet: add this day on that run when you open it. A later push will not write it.`
      : `The monthly pay run for ${monthName(date)} is ${found[0]!.status}: add this day to the next run. A later push will not write it.`;
  };
}
