/**
 * The rows a weekly or fortnightly run leaves out because a FINAL run at the employee's old frequency already paid them to
 * their last day (wave 7 FW2, review round 2): a monthly row ended on 28 February, paid by February's run, is not due again
 * in the week of 28 February to 6 March. The readers and the pay-frequency guard leave them out by one predicate
 * (payrollRunRowsSql.paidAtOldFrequencySql); here they are listed, so the line says so and the pro-rata guard does not flag
 * them as unpaid.
 */
import { sql } from '@/lib/neon';
import type { DbRow } from '@/lib/neon';
import { dateColumnOf } from './payrollFrequency';
import { formatDay } from './payrollPayWeek';
import { leftOutRowSql } from './payrollRunRowsSql';
import type { ValidationResult } from './payrollTypes';

export const COMPONENT_PAID_AT_OLD_FREQUENCY = 'COMPONENT_PAID_AT_OLD_FREQUENCY';

export interface LeftOutRow { assignmentId: string; name: string; lastDay: string; frequency: string }

/** By employee: the rows the run starting on `periodStart` leaves out. */
export async function rowsPaidAtOldFrequency(companyId: string, employeeIds: string[], periodStart: string): Promise<Map<string, LeftOutRow[]>> {
  const out = new Map<string, LeftOutRow[]>();
  if (employeeIds.length === 0) return out;
  const rows = (await sql`
    SELECT pec.id, pec.employee_id, pc.name, pec.effective_to,
           (SELECT h.pay_frequency FROM payroll_run_headers h JOIN payroll_run_lines l ON l.run_id = h.id
             WHERE h.company_id = ${companyId}::uuid AND l.employee_id = pec.employee_id AND h.run_kind = 'regular'
               AND h.status <> 'cancelled' AND h.pay_frequency <> pe.pay_frequency AND h.period_end >= pec.effective_to
             ORDER BY h.period_start LIMIT 1) AS paid_at
      FROM payroll_employee_components pec
      JOIN payroll_components pc ON pc.id = pec.component_id AND pc.company_id = ${companyId}::uuid
      JOIN payroll_employees pe ON pe.id = pec.employee_id AND pe.company_id = ${companyId}::uuid
     WHERE pec.employee_id = ANY(${employeeIds}::uuid[]) AND ${sql.unsafe(leftOutRowSql(periodStart))}
     ORDER BY pc.name, pec.effective_to
  `) as DbRow[];
  for (const r of rows) {
    const id = String(r.employee_id);
    out.set(id, [...(out.get(id) ?? []), {
      assignmentId: String(r.id), name: String(r.name), lastDay: dateColumnOf(r.effective_to) ?? '', frequency: String(r.paid_at),
    }]);
  }
  return out;
}

/** What the line says of the rows left out; none: nothing. */
export function leftOutWarnings(rows: readonly LeftOutRow[] = []): ValidationResult[] {
  if (rows.length === 0) return [];
  const many = rows.length > 1;
  return [{
    code: COMPONENT_PAID_AT_OLD_FREQUENCY, severity: 'warning',
    message: `${rows.map((r) => `${r.name} (ended ${formatDay(r.lastDay)})`).join(', ')} ${many ? 'are' : 'is'} not on this line: the ${rows[0]!.frequency} run `
      + `already paid ${many ? 'them' : 'it'} to the last day. Do not take ${many ? 'those days' : 'that day'} off again with a once-off.`,
  }];
}
