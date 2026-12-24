/**
 * A FibreFlow week over two months, for monthly-paid staff (#1662, B4): the open month's days are applied and the other
 * month's are held for payroll to enter. A date held this way is held by every later version of the lock, so a day entered
 * by hand is never written again by a push. It stays on the banner of every later monthly run until payroll marks it
 * entered or dismisses it (payroll_external_hours_resolutions).
 */
import { sql } from '@/lib/neon';
import type { DbRow } from '@/lib/neon';
import { fmtDate } from '@/lib/fmtDate';
import { PayrollRunInputRefusedError } from '../payrollRunInputRefused';
import { OPEN_STATUSES, type RunSlot } from './externalHoursRuns';
import type { Contribution } from './externalHoursStore';
import { EXTERNAL_HOURS_SOURCE } from './externalHoursTypes';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const monthOf = (date: string) => date.slice(0, 7);
const monthName = (date: string) => `${MONTHS[Number(date.slice(5, 7)) - 1]} ${date.slice(0, 4)}`;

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
      return 'Held at the month end when this week was first sent: enter it on a pay run. A later push never writes it.';
    }
    if (monthOf(periodStart) === monthOf(periodEnd)) return null;
    const other = monthOf(date) === monthOf(periodStart) ? periodEnd : periodStart;
    const found = runsOn(date);
    if (found.length > 1 || isOpen(date) || !isOpen(other)) return null;
    const written = prior.some((c) => c.lockId === lockId && c.employeeId === employeeId && c.payFrequency === 'monthly'
      && monthOf(c.periodStart) === monthOf(date));
    if (written) return null;
    return found.length === 0
      ? `No monthly pay run for ${monthName(date)} is open yet: enter this day on that run when you open it. A later push will not write it.`
      : `The monthly pay run for ${monthName(date)} is ${found[0]!.status}: enter this day on the next run. A later push will not write it.`;
  };
}

export const resolutionKey = (lockId: string, employeeId: string, workDate: string, hourType: string, hours: number) =>
  `${lockId}|${employeeId}|${workDate}|${hourType}|${hours.toFixed(2)}`;

/** The held days already dealt with. A later version that sends other hours for one brings it back. */
export async function resolvedDays(companyId: string): Promise<ReadonlySet<string>> {
  const rows = (await sql`
    SELECT external_lock_id, employee_id::text AS employee_id, work_date, hour_type, hours FROM payroll_external_hours_resolutions
     WHERE company_id = ${companyId}::uuid AND source = ${EXTERNAL_HOURS_SOURCE}
  `) as DbRow[];
  return new Set(rows.map((r) => resolutionKey(
    String(r.external_lock_id), String(r.employee_id), fmtDate(r.work_date as Date | string), String(r.hour_type), Number(r.hours))));
}

export interface Resolution { lockId: string; employeeId: string; workDate: string; hourType: string; action: 'entered' | 'dismissed' }

/** Mark one held day entered or dismissed, on the monthly run payroll is looking at. Writes no pay. */
export async function resolveHeldDay(companyId: string, runId: string, r: Resolution, userId: string): Promise<void> {
  const run = ((await sql`
    SELECT status, pay_frequency, run_kind FROM payroll_run_headers WHERE id = ${runId}::uuid AND company_id = ${companyId}::uuid
  `) as DbRow[])[0];
  if (!run) throw new PayrollRunInputRefusedError(404, 'Payroll run not found');
  if (r.action === 'entered' && !OPEN_STATUSES.has(String(run.status))) {
    throw new PayrollRunInputRefusedError(409, 'This run is approved: hours cannot have been entered on it. Open the next run.');
  }
  const rows = (await sql`
    SELECT line->>'hours' AS hours
      FROM payroll_external_hours_workers w
     CROSS JOIN LATERAL jsonb_array_elements(w.held_lines) AS line
     WHERE w.company_id = ${companyId}::uuid AND w.employee_id = ${r.employeeId}::uuid
       AND line->>'monthEnd' = 'true' AND line->>'workDate' = ${r.workDate} AND line->>'hourType' = ${r.hourType}
       AND w.push_id = (SELECT p.id FROM payroll_external_hours_pushes p
                         WHERE p.company_id = ${companyId}::uuid AND p.source = ${EXTERNAL_HOURS_SOURCE} AND p.external_lock_id = ${r.lockId}
                         ORDER BY p.version DESC LIMIT 1)
  `) as DbRow[];
  if (rows.length === 0) throw new PayrollRunInputRefusedError(409, 'That day is no longer held: reload the run.');
  for (const line of rows) {
    await sql`
      INSERT INTO payroll_external_hours_resolutions (company_id, source, external_lock_id, employee_id, work_date, hour_type, hours, action, run_id, created_by)
      VALUES (${companyId}::uuid, ${EXTERNAL_HOURS_SOURCE}, ${r.lockId}, ${r.employeeId}::uuid, ${r.workDate}::date, ${r.hourType},
              ${Number(line.hours)}, ${r.action}, ${runId}::uuid, ${userId})
      ON CONFLICT DO NOTHING
    `;
  }
}
