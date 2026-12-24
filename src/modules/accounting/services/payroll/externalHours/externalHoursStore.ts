/**
 * The record of what FibreFlow pushed (migration 1080): one push per lock version, its workers, and what it put on the
 * pay run. Append-only; every read and write is company-scoped (RLS forces it too).
 */
import { sql } from '@/lib/neon';
import type { DbRow } from '@/lib/neon';
import { fmtDate } from '@/lib/fmtDate';
import { EXTERNAL_HOURS_SOURCE, type ContributionKind, type HourTotals, type PushResult, type WorkerResult } from './externalHoursTypes';

/** A stored contribution, quantity in hundredths of an hour. */
export interface Contribution {
  lockId: string;
  employeeId: string;
  payFrequency: string;
  periodStart: string;
  periodEnd: string;
  runId: string | null;
  kind: ContributionKind;
  quantity: number;
  /** Overtime: hundredths of an hour by date. Empty for the other kinds. */
  days: Record<string, number>;
}

export async function storedPush(companyId: string, lockId: string, version: number): Promise<{ sha256: string; result: PushResult } | null> {
  const rows = (await sql`
    SELECT payload_sha256, result FROM payroll_external_hours_pushes
     WHERE company_id = ${companyId}::uuid AND source = ${EXTERNAL_HOURS_SOURCE} AND external_lock_id = ${lockId} AND version = ${version}
  `) as DbRow[];
  const r = rows[0];
  return r ? { sha256: String(r.payload_sha256), result: r.result as PushResult } : null;
}

/**
 * Records that this version arrived and answers the highest one that ever did, a version refused as a whole included
 * (the record commits with the 4xx that refuses it).
 */
export async function seeVersion(companyId: string, lockId: string, version: number, userId: string): Promise<number> {
  await sql`
    INSERT INTO payroll_external_hours_seen (company_id, source, external_lock_id, version, created_by)
    VALUES (${companyId}::uuid, ${EXTERNAL_HOURS_SOURCE}, ${lockId}, ${version}, ${userId})
    ON CONFLICT DO NOTHING
  `;
  const rows = (await sql`
    SELECT max(version) AS v FROM payroll_external_hours_seen
     WHERE company_id = ${companyId}::uuid AND source = ${EXTERNAL_HOURS_SOURCE} AND external_lock_id = ${lockId}
  `) as DbRow[];
  return Number(rows[0]!.v);
}

/** The newest version that was applied to a pay run. */
export async function latestVersion(companyId: string, lockId: string): Promise<number | null> {
  const rows = (await sql`
    SELECT max(version) AS v FROM payroll_external_hours_pushes
     WHERE company_id = ${companyId}::uuid AND source = ${EXTERNAL_HOURS_SOURCE} AND external_lock_id = ${lockId}
  `) as DbRow[];
  return rows[0]?.v == null ? null : Number(rows[0].v);
}

/** Other locks of this source whose dates overlap this push's: the same day under two lock ids would pay its hours twice. */
export async function overlappingLocks(companyId: string, lockId: string, periodStart: string, periodEnd: string): Promise<string[]> {
  const rows = (await sql`
    SELECT DISTINCT external_lock_id FROM payroll_external_hours_pushes
     WHERE company_id = ${companyId}::uuid AND source = ${EXTERNAL_HOURS_SOURCE} AND external_lock_id <> ${lockId}
       AND period_start <= ${periodEnd}::date AND period_end >= ${periodStart}::date
     ORDER BY external_lock_id LIMIT 5
  `) as DbRow[];
  return rows.map((r) => String(r.external_lock_id));
}

/**
 * The contributions of the LATEST version of every lock, plus the held days payroll added from the banner: together they are
 * what FibreFlow has on the run's cells. An added day stands under its own lock id (`+` is in no real one), so a later
 * version of its lock neither expects it as its own nor takes it off.
 * Restricted to `employeeIds` plus every employee `lockId` itself holds a cell for (so a worker dropped from a re-lock is
 * found), with every lock's contributions for those employees (the `others` of a cell).
 */
export async function latestContributions(companyId: string, lockId: string, employeeIds: readonly string[]): Promise<Contribution[]> {
  const rows = (await sql`
    WITH latest AS (
      SELECT DISTINCT ON (external_lock_id) id, external_lock_id FROM payroll_external_hours_pushes
       WHERE company_id = ${companyId}::uuid AND source = ${EXTERNAL_HOURS_SOURCE}
       ORDER BY external_lock_id, version DESC
    ), wanted AS (
      SELECT unnest(${employeeIds}::uuid[]) AS employee_id
      UNION
      SELECT m.employee_id FROM payroll_external_hours_contributions m JOIN latest ml ON ml.id = m.push_id
       WHERE m.company_id = ${companyId}::uuid AND ml.external_lock_id = ${lockId}
    )
    SELECT l.external_lock_id, c.employee_id::text AS employee_id, c.pay_frequency, c.period_start, c.period_end,
           c.run_id::text AS run_id, c.kind, round(c.quantity * 100)::int AS hundredths, c.days
      FROM payroll_external_hours_contributions c JOIN latest l ON l.id = c.push_id
     WHERE c.company_id = ${companyId}::uuid AND c.employee_id IN (SELECT employee_id FROM wanted)
    UNION ALL
    SELECT '+' || r.external_lock_id, r.employee_id::text, r.pay_frequency, r.period_start, r.period_end,
           r.run_id::text, r.kind, round(r.quantity * 100)::int,
           CASE WHEN r.kind LIKE 'overtime%' THEN jsonb_build_object(to_char(r.work_date, 'YYYY-MM-DD'), round(r.quantity * 100)::int)
                ELSE '{}'::jsonb END
      FROM payroll_external_hours_resolutions r
     WHERE r.company_id = ${companyId}::uuid AND r.source = ${EXTERNAL_HOURS_SOURCE} AND r.action = 'added'
       AND r.employee_id IN (SELECT employee_id FROM wanted)
  `) as DbRow[];
  return rows.map((r) => ({
    lockId: String(r.external_lock_id), employeeId: String(r.employee_id), payFrequency: String(r.pay_frequency),
    periodStart: fmtDate(r.period_start as string), periodEnd: fmtDate(r.period_end as string),
    runId: r.run_id == null ? null : String(r.run_id), kind: r.kind as ContributionKind, quantity: Number(r.hundredths),
    days: r.days as Record<string, number>,
  }));
}

export interface PreviousWorker {
  workerRef: string;
  workerName: string;
  payrollCode: string | null;
  employeeId: string | null;
  status: 'sent' | 'held';
  removedHours: number;
  removedDays: number;
}

/** The worker rows of this lock's latest push: who had hours on the run, and what has already come off a held one. */
export async function previousWorkers(companyId: string, lockId: string): Promise<PreviousWorker[]> {
  const rows = (await sql`
    SELECT w.employee_id::text AS employee_id, w.worker_ref, w.worker_name, w.payroll_code, w.status, w.removed_hours, w.removed_days
      FROM payroll_external_hours_workers w
     WHERE w.company_id = ${companyId}::uuid
       AND w.push_id = (SELECT p.id FROM payroll_external_hours_pushes p
                         WHERE p.company_id = ${companyId}::uuid AND p.source = ${EXTERNAL_HOURS_SOURCE} AND p.external_lock_id = ${lockId}
                         ORDER BY p.version DESC LIMIT 1)
  `) as DbRow[];
  return rows.map((r) => ({
    workerRef: String(r.worker_ref), workerName: String(r.worker_name), payrollCode: r.payroll_code == null ? null : String(r.payroll_code),
    employeeId: r.employee_id == null ? null : String(r.employee_id), status: r.status as PreviousWorker['status'],
    removedHours: Number(r.removed_hours), removedDays: Number(r.removed_days),
  }));
}

export interface StoredWorker extends WorkerResult {
  totals: HourTotals | null;
  /** Hours and days taken off the draft run because this worker is held; repeated while they stay held. */
  removedHours: number;
  removedDays: number;
  /** Written lines whose pay rests on the company schedule (a shift or flexible worker). */
  onCompanySchedule: number;
  /** Written lines that rest on full-time assumed for want of weekly hours. */
  onAssumedFullTime: number;
  /** What comparing the sent ID or passport number gave (externalHoursMatch), for "link again". */
  idKind: 'id' | 'passport' | null;
  idMatches: string[];
}

/** What this push leaves on a cell; `carried` when it is the previous version's, kept because it could not be taken back. */
export interface NewContribution extends Omit<Contribution, 'lockId'> { carried: boolean }

/** The push, its workers and its contributions, under the id the result already names (no row is ever updated). */
export async function insertPush(args: {
  companyId: string; periodStart: string; periodEnd: string; sha256: string; createdBy: string;
  result: PushResult; workers: readonly StoredWorker[]; contributions: readonly NewContribution[];
}): Promise<void> {
  const { companyId, result } = args;
  const id = result.pushId;
  await sql`
    INSERT INTO payroll_external_hours_pushes (id, company_id, source, external_lock_id, version, period_start, period_end, payload_sha256, result, created_by)
    VALUES (${id}::uuid, ${companyId}::uuid, ${EXTERNAL_HOURS_SOURCE}, ${result.lockId}, ${result.version}, ${args.periodStart}::date,
            ${args.periodEnd}::date, ${args.sha256}, ${JSON.stringify(result)}::jsonb, ${args.createdBy})
  `;
  for (const w of args.workers) {
    const t = w.totals;
    const hours = (k: keyof HourTotals) => (t?.[k] ?? 0) / 100;
    await sql`
      INSERT INTO payroll_external_hours_workers (push_id, company_id, worker_ref, worker_name, payroll_code, employee_id, status, reason,
        ordinary_hours, overtime_hours, sunday_hours, public_holiday_hours, leave_hours, sick_hours, unpaid_hours, public_holiday_off_hours, held_lines,
        removed_hours, removed_days, company_schedule_lines,
        full_time_assumed_lines, id_kind, id_matches)
      VALUES (${id}::uuid, ${companyId}::uuid, ${w.workerRef}, ${w.workerName}, ${w.payrollCode}, ${w.employeeId}::uuid, ${w.status}, ${w.reason},
        ${hours('ordinary')}, ${hours('overtime')}, ${hours('sunday')}, ${hours('public_holiday')}, ${hours('leave')}, ${hours('sick')}, ${hours('unpaid')},
        ${hours('public_holiday_off')}, ${JSON.stringify(w.heldLines)}::jsonb, ${w.removedHours}, ${w.removedDays}, ${w.onCompanySchedule},
        ${w.onAssumedFullTime}, ${w.idKind}, ${w.idMatches}::uuid[])
    `;
  }
  for (const c of args.contributions) {
    await sql`
      INSERT INTO payroll_external_hours_contributions (push_id, company_id, employee_id, pay_frequency, period_start, period_end, run_id, kind, quantity, carried, days)
      VALUES (${id}::uuid, ${companyId}::uuid, ${c.employeeId}::uuid, ${c.payFrequency}, ${c.periodStart}::date, ${c.periodEnd}::date,
              ${c.runId}::uuid, ${c.kind}, ${c.quantity / 100}, ${c.carried}, ${JSON.stringify(c.days)}::jsonb)
    `;
  }
}
