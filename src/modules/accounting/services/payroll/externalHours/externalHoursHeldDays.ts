/**
 * The days held at a month end (externalHoursMonthEnd), from the latest version of each lock, and what payroll has done with
 * each (payroll_external_hours_resolutions, append-only; the latest event of a day wins). Reads only.
 * A day is open until it is added to a run, or dismissed at the hours FibreFlow sends for it: other hours bring a dismissed
 * day back, and show an added one again for correction by hand (it can never be added twice).
 */
import { sql } from '@/lib/neon';
import type { DbRow } from '@/lib/neon';
import { fmtDate } from '@/lib/fmtDate';
import { formatDisplayDate } from '@/utils/dateFormat';
import type { PayrollJournalNote } from '../payrollJournalPlanTypes';
import { OPEN_STATUSES } from './externalHoursRuns';
import { EXTERNAL_HOURS_SOURCE, type ContributionKind } from './externalHoursTypes';

export interface HeldDayRef { lockId: string; employeeId: string; workDate: string; hourType: string }

/** `version`: the lock's latest. `hundredths`: of an hour, over every held line of this date and type. */
export interface MonthEndDay extends HeldDayRef { version: number; workerName: string; kind: ContributionKind; hundredths: number }

/** A day as the banner showed it when the button was pressed: acted on only while the latest push still says the same. */
export interface SeenDay extends HeldDayRef { version: number; hours: number }

export interface DayState {
  /** Hundredths of an hour added to a run, or null. */
  added: number | null;
  /** Dismissals in force, by the hundredths of an hour dismissed. */
  dismissed: Map<number, { reason: string; runId: string }>;
}

export const dayKey = (r: HeldDayRef) => `${r.lockId}|${r.employeeId}|${r.workDate}|${r.hourType}`;

export const isOpenDay = (state: DayState | undefined, hundredths: number) =>
  !state || (state.added !== hundredths && !state.dismissed.has(hundredths));

export async function dayStates(companyId: string): Promise<Map<string, DayState>> {
  const rows = (await sql`
    SELECT external_lock_id, employee_id::text AS employee_id, work_date, hour_type, round(hours * 100)::int AS hundredths,
           action, reason, run_id::text AS run_id
      FROM payroll_external_hours_resolutions
     WHERE company_id = ${companyId}::uuid AND source = ${EXTERNAL_HOURS_SOURCE}
     ORDER BY seq
  `) as DbRow[];
  const out = new Map<string, DayState>();
  for (const r of rows) {
    const key = dayKey({ lockId: String(r.external_lock_id), employeeId: String(r.employee_id), workDate: fmtDate(r.work_date as Date | string), hourType: String(r.hour_type) });
    const state: DayState = out.get(key) ?? { added: null, dismissed: new Map() };
    const hundredths = Number(r.hundredths);
    if (r.action === 'added') state.added = hundredths;
    else if (r.action === 'dismissed') state.dismissed.set(hundredths, { reason: String(r.reason), runId: String(r.run_id) });
    else state.dismissed.delete(hundredths);
    out.set(key, state);
  }
  return out;
}

export async function monthEndDays(companyId: string): Promise<MonthEndDay[]> {
  const rows = (await sql`
    WITH latest AS (
      SELECT DISTINCT ON (external_lock_id) id, external_lock_id, version FROM payroll_external_hours_pushes
       WHERE company_id = ${companyId}::uuid AND source = ${EXTERNAL_HOURS_SOURCE}
       ORDER BY external_lock_id, version DESC
    )
    SELECT l.external_lock_id, l.version, w.employee_id::text AS employee_id, w.worker_name, line->>'workDate' AS work_date,
           line->>'hourType' AS hour_type, line->>'kind' AS kind, round(sum((line->>'hours')::numeric) * 100)::int AS hundredths
      FROM latest l
      JOIN payroll_external_hours_workers w ON w.push_id = l.id AND w.company_id = ${companyId}::uuid
     CROSS JOIN LATERAL jsonb_array_elements(w.held_lines) AS line
     WHERE w.employee_id IS NOT NULL AND line->>'monthEnd' = 'true'
     GROUP BY 1, 2, 3, 4, 5, 6, 7
     ORDER BY 4, 5, 6
  `) as DbRow[];
  return rows.map((r) => ({
    lockId: String(r.external_lock_id), version: Number(r.version), employeeId: String(r.employee_id), workerName: String(r.worker_name),
    workDate: String(r.work_date), hourType: String(r.hour_type), kind: r.kind as ContributionKind, hundredths: Number(r.hundredths),
  }));
}

/** A day dismissed on this run after it was last calculated: approval waits for a recalculation. Adding one recalculates as it writes. */
export async function heldDayRecalculateRefusal(companyId: string, runId: string): Promise<PayrollJournalNote | null> {
  const rows = (await sql`
    SELECT DISTINCT e.employee_number FROM payroll_external_hours_resolutions r
      JOIN payroll_run_headers h ON h.id = r.run_id AND h.company_id = r.company_id
      JOIN payroll_employees e ON e.id = r.employee_id AND e.company_id = r.company_id
     WHERE r.company_id = ${companyId}::uuid AND r.run_id = ${runId}::uuid AND r.action = 'dismissed'
       AND r.created_at > h.calculated_at
     ORDER BY 1
  `) as DbRow[];
  if (rows.length === 0) return null;
  return {
    code: 'held_day_dismissed_after_calculation',
    detail: `A held FibreFlow day was dismissed for ${rows.map((r) => String(r.employee_number)).join(', ')} after this run was calculated. `
      + 'Recalculate this run, then approve it.',
  };
}

/** Approving with held days still open is allowed; the approver is told who and which days are not on the run. */
export async function openHeldDayAdvisories(companyId: string, runId: string): Promise<PayrollJournalNote[]> {
  const run = ((await sql`
    SELECT status, pay_frequency, run_kind, period_end FROM payroll_run_headers
     WHERE id = ${runId}::uuid AND company_id = ${companyId}::uuid
  `) as DbRow[])[0];
  if (!run || run.run_kind !== 'regular' || run.pay_frequency !== 'monthly' || !OPEN_STATUSES.has(String(run.status))) return [];
  const end = fmtDate(run.period_end as Date | string);
  const due = (await monthEndDays(companyId)).filter((d) => d.workDate <= end);
  if (due.length === 0) return [];
  const states = await dayStates(companyId);
  const byName = new Map<string, Set<string>>();
  for (const d of due) {
    if (!isOpenDay(states.get(dayKey(d)), d.hundredths)) continue;
    byName.set(d.workerName, (byName.get(d.workerName) ?? new Set()).add(formatDisplayDate(d.workDate)));
  }
  if (byName.size === 0) return [];
  const who = [...byName].map(([name, dates]) => `${name}: ${[...dates].join(', ')}`).join('; ');
  return [{
    code: 'fibreflow_days_held',
    detail: `FibreFlow days are still held and are not on this run (${who}). Add or dismiss each under FibreFlow hours held back, or approve without them.`,
  }];
}
