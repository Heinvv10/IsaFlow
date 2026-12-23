/**
 * The draft run's banner (#1662, plan ruling 6): every worker FibreFlow sent for this run's dates with something held
 * (the whole worker, with the reason, or single lines), from the LATEST version of each FibreFlow lock overlapping the run. A worker IsaFlow could not match is shown
 * on every regular run of those dates (its pay frequency is not known); a matched one only on its own frequency's run.
 * With them, how many written lines rest on the company schedule standing in for a shift or flexible worker's own days, and
 * who is treated as full-time for want of weekly hours. A worker in several locks of one run is counted once.
 */
import { sql } from '@/lib/neon';
import type { DbRow } from '@/lib/neon';
import { fmtDate } from '@/lib/fmtDate';
import { withHolidayProposals, type ProposedLine } from './externalHoursProposal';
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

export interface RunHeldHours {
  held: HeldWorker[];
  onCompanySchedule: { workers: number; lines: number };
  assumedFullTime: { workerRef: string; workerName: string; payrollCode: string | null; employeeId: string | null; lines: number }[];
  /** Linked again with no number to compare, and no push since has had one that agrees. */
  idNotChecked: UncheckedWorker[];
}

/** null: no such run in this company. */
export async function heldWorkersForRun(companyId: string, runId: string): Promise<RunHeldHours | null> {
  const runs = (await sql`
    SELECT period_month, period_year, period_start, period_end, pay_frequency, run_kind FROM payroll_run_headers
     WHERE company_id = ${companyId}::uuid AND id = ${runId}::uuid
  `) as DbRow[];
  const run = runs[0];
  if (!run) return null;
  if (run.run_kind !== 'regular') return { held: [], onCompanySchedule: { workers: 0, lines: 0 }, assumedFullTime: [], idNotChecked: [] };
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
       AND l.period_start <= ${run.period_end as string}::date AND l.period_end >= ${run.period_start as string}::date
       AND (w.employee_id IS NULL OR e.pay_frequency = ${String(run.pay_frequency)})
     ORDER BY l.period_start, w.worker_name, w.worker_ref
  `) as DbRow[];
  const onSchedule = rows.filter((r) => Number(r.company_schedule_lines) > 0);
  const fullTime = new Map<string, RunHeldHours['assumedFullTime'][number]>();
  for (const r of rows.filter((x) => Number(x.full_time_assumed_lines) > 0)) {
    const workerRef = String(r.worker_ref);
    fullTime.set(workerRef, {
      workerRef, workerName: String(r.worker_name), payrollCode: r.payroll_code == null ? null : String(r.payroll_code),
      employeeId: r.employee_id == null ? null : String(r.employee_id),
      lines: (fullTime.get(workerRef)?.lines ?? 0) + Number(r.full_time_assumed_lines),
    });
  }
  const held = rows.filter((r) => r.status === 'held' || (r.held_lines as HeldLine[]).length > 0).map((r) => ({
    workerRef: String(r.worker_ref), workerName: String(r.worker_name), payrollCode: r.payroll_code == null ? null : String(r.payroll_code),
    employeeId: r.employee_id == null ? null : String(r.employee_id), reason: r.reason == null ? null : String(r.reason),
    lines: r.held_lines as HeldLine[], lockId: String(r.external_lock_id),
    version: Number(r.version), periodStart: fmtDate(r.period_start as string), periodEnd: fmtDate(r.period_end as string),
    link: (r.link_state ?? null) as HeldWorker['link'],
  }));
  return {
    held: await withHolidayProposals(companyId, run, held),
    onCompanySchedule: {
      workers: new Set(onSchedule.map((r) => String(r.worker_ref))).size,
      lines: onSchedule.reduce((total, r) => total + Number(r.company_schedule_lines), 0),
    },
    assumedFullTime: [...fullTime.values()],
    idNotChecked: await uncheckedWorkersOf(companyId, run),
  };
}
