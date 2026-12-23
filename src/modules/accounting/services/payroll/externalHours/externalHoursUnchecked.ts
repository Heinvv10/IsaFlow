/**
 * The workers linked again with no ID or passport number to compare (externalHoursRelink) who are on this run's dates: named
 * on the run's banner and grid after every push, until a push since the link sends a number the linked employee has.
 */
import { sql } from '@/lib/neon';
import type { DbRow } from '@/lib/neon';
import { EXTERNAL_HOURS_SOURCE } from './externalHoursTypes';

export interface UncheckedWorker { workerRef: string; workerName: string; employeeId: string; employeeNumber: string }

export async function uncheckedWorkersOf(companyId: string, run: DbRow): Promise<UncheckedWorker[]> {
  const rows = (await sql`
    SELECT DISTINCT ON (k.external_ref) k.external_ref, w.worker_name, e.id::text AS employee_id, e.employee_number
      FROM payroll_external_employee_links k
      JOIN payroll_employees e ON e.id = k.employee_id AND e.company_id = k.company_id
      JOIN payroll_external_hours_workers w ON w.company_id = k.company_id AND w.worker_ref = k.external_ref
      JOIN payroll_external_hours_pushes p ON p.id = w.push_id AND p.company_id = w.company_id AND p.source = k.source
     WHERE k.company_id = ${companyId}::uuid AND k.source = ${EXTERNAL_HOURS_SOURCE} AND k.id_unchecked
       AND p.period_start <= ${run.period_end as string}::date AND p.period_end >= ${run.period_start as string}::date
       AND e.pay_frequency = ${String(run.pay_frequency)}
       AND NOT EXISTS (
         SELECT 1 FROM payroll_external_hours_workers v
           JOIN payroll_external_hours_pushes q ON q.id = v.push_id AND q.company_id = v.company_id
          WHERE v.company_id = k.company_id AND v.worker_ref = k.external_ref AND q.created_at > k.created_at
            AND v.employee_id = k.employee_id AND k.employee_id = ANY(v.id_matches))
     ORDER BY k.external_ref, p.created_at DESC
  `) as DbRow[];
  return rows.map((r) => ({
    workerRef: String(r.external_ref), workerName: String(r.worker_name), employeeId: String(r.employee_id), employeeNumber: String(r.employee_number),
  }));
}
