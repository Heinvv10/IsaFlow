/**
 * The draft run's banner (#1662, plan ruling 6): every worker FibreFlow sent for this run's dates with something held
 * (the whole worker, with the reason, or single lines), from the LATEST version of each FibreFlow lock overlapping the run. A worker IsaFlow could not match is shown
 * on every regular run of those dates (its pay frequency is not known); a matched one only on its own frequency's run.
 * A day held at a month end (externalHoursMonthEnd) also stays on every later monthly run until it is added or dismissed,
 * and the run a day was dismissed on lists it, so the dismissal can be undone.
 * With them, how many written lines rest on the company schedule standing in for a shift or flexible worker's own days, and
 * who is treated as full-time for want of weekly hours. A worker in several locks of one run is counted once.
 */
import { sql } from '@/lib/neon';
import type { DbRow } from '@/lib/neon';
import { fmtDate } from '@/lib/fmtDate';
import { getPayrollEmployee } from '../payrollEmployeeService';
import { rateOf } from '../payrollRunHours';
import { overtimeHourlyRate } from '../payrollRunInputUnits';
import { dayKey, dayStates, isOpenDay, monthEndDays, type DayState, type HeldDayRef } from './externalHoursHeldDays';
import { heldNowReason } from './externalHoursMonthEnd';
import { withHolidayProposals, type ProposedLine } from './externalHoursProposal';
import { OPEN_STATUSES, regularRuns } from './externalHoursRuns';
import { uncheckedWorkersOf, type UncheckedWorker } from './externalHoursUnchecked';
import { EXTERNAL_HOURS_SOURCE, type HeldLine } from './externalHoursTypes';

export interface HeldWorker {
  workerRef: string;
  workerName: string;
  payrollCode: string | null;
  employeeId: string | null;
  /** Why nothing of theirs was written; null when only `lines` were held. */
  reason: string | null;
  /** A holiday worked on a fixed salary may carry what the run's holiday entry would add (never written from here). */
  lines: ProposedLine[];
  lockId: string;
  version: number;
  periodStart: string;
  periodEnd: string;
  /** 'missing': the stored link is gone and can be made again; 'relinked': made again since this push, lock the week again. */
  link: 'missing' | 'relinked' | null;
}

export interface DismissedDay extends HeldDayRef { version: number; workerName: string; hours: number; reason: string }

export interface RunHeldHours {
  held: HeldWorker[];
  /** Month-end days dismissed on this run. */
  dismissed: DismissedDay[];
  onCompanySchedule: { workers: number; lines: number };
  assumedFullTime: { workerRef: string; workerName: string; payrollCode: string | null; employeeId: string | null; lines: number }[];
  /** Linked again with no number to compare, and no push since has had one that agrees. */
  idNotChecked: UncheckedWorker[];
}

/** Whether an earlier month's monthly run holding `date` is still open. */
async function openEarlierMonth(companyId: string, runStart: string): Promise<(date: string) => boolean> {
  const open = (await regularRuns(companyId, '1900-01-01', runStart))
    .filter((r) => r.payFrequency === 'monthly' && OPEN_STATUSES.has(r.status) && r.periodEnd < runStart);
  return (date) => open.some((r) => r.periodStart <= date && r.periodEnd >= date);
}

/** A worker's month-end lines still open on this run, one per date and type, noting hours already added for one. */
function openMonthEnd(lines: readonly HeldLine[], lockId: string, employeeId: string, states: ReadonlyMap<string, DayState>, runEnd: string,
  ownRunOpen: (date: string) => boolean): HeldLine[] {
  const byDay = new Map<string, HeldLine>();
  for (const l of lines) {
    if (!l.monthEnd || l.workDate > runEnd) continue;
    const key = `${l.workDate}|${l.hourType}`;
    const at = byDay.get(key);
    byDay.set(key, at ? { ...at, hours: at.hours + l.hours } : l);
  }
  return [...byDay.values()].flatMap((l) => {
    const state = states.get(dayKey({ lockId, employeeId, workDate: l.workDate, hourType: l.hourType }));
    if (!isOpenDay(state, Math.round(l.hours * 100))) return [];
    const added = state?.added ?? null;
    const now = { ...l, reason: heldNowReason(l.workDate, added !== null, ownRunOpen(l.workDate)) };
    return [added === null ? now : { ...now, addedHours: added / 100 }];
  });
}

/**
 * An hourly or daily rate has no dated history, so an earlier day is paid at the rate on the record now: said on the button,
 * so payroll sees it if there was a raise in between. A salaried worker's day is priced on that day's salary.
 */
async function withCurrentRates(companyId: string, workers: HeldWorker[]): Promise<HeldWorker[]> {
  const out: HeldWorker[] = [];
  // One after another: under withAuth these share the request's one connection.
  for (const w of workers) {
    const employee = w.employeeId && w.lines.some((l) => l.monthEnd) ? await getPayrollEmployee(w.employeeId, companyId) : null;
    if (!employee || employee.payBasis === 'monthly') { out.push(w); continue; }
    out.push({ ...w, lines: w.lines.map((l) => {
      if (!l.monthEnd) return l;
      // Overtime is priced on the hourly rate (a day-paid worker's day rate over their hours a day); ordinary time on theirs.
      const overtime = l.kind === 'overtime_1_5' || l.kind === 'overtime_2';
      const amount = overtime ? overtimeHourlyRate(employee, 0) : rateOf(employee);
      return amount == null ? l : { ...l, currentRate: { amount, unit: l.kind === 'day' ? 'day' : 'hour' } };
    }) });
  }
  return out;
}

async function dismissedOn(companyId: string, runId: string, states: ReadonlyMap<string, DayState>): Promise<DismissedDay[]> {
  if (![...states.values()].some((s) => [...s.dismissed.values()].some((d) => d.runId === runId))) return [];
  return (await monthEndDays(companyId)).flatMap((d) => {
    const found = states.get(dayKey(d))?.dismissed.get(d.hundredths);
    return found?.runId !== runId ? [] : [{
      lockId: d.lockId, version: d.version, employeeId: d.employeeId, workerName: d.workerName, workDate: d.workDate, hourType: d.hourType,
      hours: d.hundredths / 100, reason: found.reason,
    }];
  });
}

/** null: no such run in this company. */
export async function heldWorkersForRun(companyId: string, runId: string): Promise<RunHeldHours | null> {
  const runs = (await sql`
    SELECT period_month, period_year, period_start, period_end, pay_frequency, run_kind FROM payroll_run_headers
     WHERE company_id = ${companyId}::uuid AND id = ${runId}::uuid
  `) as DbRow[];
  const run = runs[0];
  if (!run) return null;
  if (run.run_kind !== 'regular') return { held: [], dismissed: [], onCompanySchedule: { workers: 0, lines: 0 }, assumedFullTime: [], idNotChecked: [] };
  const rows = (await sql`
    WITH latest AS (
      SELECT DISTINCT ON (external_lock_id) id, external_lock_id, version, period_start, period_end, created_at
        FROM payroll_external_hours_pushes
       WHERE company_id = ${companyId}::uuid AND source = ${EXTERNAL_HOURS_SOURCE}
       ORDER BY external_lock_id, version DESC
    )
    SELECT w.worker_ref, w.worker_name, w.payroll_code, w.employee_id::text AS employee_id, w.reason, w.held_lines,
           w.status, w.company_schedule_lines, w.full_time_assumed_lines, l.external_lock_id, l.version, l.period_start, l.period_end,
           CASE
             WHEN w.employee_id IS NOT NULL THEN NULL
             WHEN EXISTS (SELECT 1 FROM payroll_external_employee_links k WHERE k.company_id = w.company_id
                           AND k.source = ${EXTERNAL_HOURS_SOURCE} AND k.external_ref = w.worker_ref AND k.created_at > l.created_at) THEN 'relinked'
             WHEN NOT EXISTS (SELECT 1 FROM payroll_external_employee_links k WHERE k.company_id = w.company_id
                               AND k.source = ${EXTERNAL_HOURS_SOURCE} AND k.external_ref = w.worker_ref)
              AND EXISTS (SELECT 1 FROM payroll_external_hours_workers m WHERE m.company_id = w.company_id
                           AND m.worker_ref = w.worker_ref AND m.employee_id IS NOT NULL) THEN 'missing'
           END AS link_state
      FROM latest l
      JOIN payroll_external_hours_workers w ON w.push_id = l.id AND w.company_id = ${companyId}::uuid
      LEFT JOIN payroll_employees e ON e.id = w.employee_id AND e.company_id = ${companyId}::uuid
     WHERE (w.status = 'held' OR w.held_lines <> '[]'::jsonb OR w.company_schedule_lines > 0
            OR w.full_time_assumed_lines > 0)
       AND l.period_start <= ${run.period_end as string}::date
       AND (l.period_end >= ${run.period_start as string}::date
            OR (${run.pay_frequency === 'monthly'}::boolean AND w.held_lines @> '[{"monthEnd": true}]'::jsonb))
       AND (w.employee_id IS NULL OR e.pay_frequency = ${String(run.pay_frequency)})
     ORDER BY l.period_start, w.worker_name, w.worker_ref
  `) as DbRow[];
  const runStart = fmtDate(run.period_start as string);
  const runEnd = fmtDate(run.period_end as string);
  const inRun = (r: DbRow) => fmtDate(r.period_end as string) >= runStart;
  const onSchedule = rows.filter((r) => inRun(r) && Number(r.company_schedule_lines) > 0);
  const fullTime = new Map<string, RunHeldHours['assumedFullTime'][number]>();
  for (const r of rows.filter((x) => inRun(x) && Number(x.full_time_assumed_lines) > 0)) {
    const workerRef = String(r.worker_ref);
    fullTime.set(workerRef, {
      workerRef, workerName: String(r.worker_name), payrollCode: r.payroll_code == null ? null : String(r.payroll_code),
      employeeId: r.employee_id == null ? null : String(r.employee_id),
      lines: (fullTime.get(workerRef)?.lines ?? 0) + Number(r.full_time_assumed_lines),
    });
  }
  const states = await dayStates(companyId);
  const ownRunOpen = await openEarlierMonth(companyId, runStart);
  const held = rows.filter((r) => r.status === 'held' || (r.held_lines as HeldLine[]).length > 0).flatMap((r) => {
    const all = r.held_lines as HeldLine[];
    const lines = [
      ...all.filter((l) => !l.monthEnd && inRun(r)),
      ...openMonthEnd(all, String(r.external_lock_id), String(r.employee_id), states, runEnd, ownRunOpen),
    ];
    // An earlier week is here only for its month-end days; a worker whose every line has been dealt with is gone.
    if (lines.length === 0 && (!inRun(r) || (all.length > 0 && all.every((l) => l.monthEnd)))) return [];
    return [{
      workerRef: String(r.worker_ref), workerName: String(r.worker_name), payrollCode: r.payroll_code == null ? null : String(r.payroll_code),
      employeeId: r.employee_id == null ? null : String(r.employee_id), reason: inRun(r) && r.reason != null ? String(r.reason) : null,
      lines, lockId: String(r.external_lock_id),
      version: Number(r.version), periodStart: fmtDate(r.period_start as string), periodEnd: fmtDate(r.period_end as string),
      link: (inRun(r) ? r.link_state ?? null : null) as HeldWorker['link'],
    }];
  });
  return {
    held: await withCurrentRates(companyId, await withHolidayProposals(companyId, run, held)),
    dismissed: await dismissedOn(companyId, runId, states),
    onCompanySchedule: {
      workers: new Set(onSchedule.map((r) => String(r.worker_ref))).size,
      lines: onSchedule.reduce((total, r) => total + Number(r.company_schedule_lines), 0),
    },
    assumedFullTime: [...fullTime.values()],
    idNotChecked: await uncheckedWorkersOf(companyId, run),
  };
}
