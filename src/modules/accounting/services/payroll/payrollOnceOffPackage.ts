/**
 * A pay package's once-off on a weekly or fortnightly employee: the package is not applied a second time in a month
 * while the first once-off still stands. A replaced once-off can still be paid by an earlier run, beside the new one.
 */
import type { DbRow, TxSql } from '@/lib/neon';
import { fmtDate } from '@/lib/fmtDate';
import { periodEmployeeOf } from './payrollOnceOffRun';
import { formatDay } from './payrollPayWeek';
import { RUNS_TO_COME, stillReadAt } from './payrollCancelledOnceOff';

export async function secondPackageOnceOffRefusal(
  tx: TxSql, companyId: string, packageId: string, employeeId: string, effectiveFrom: string,
): Promise<string | null> {
  if (!await periodEmployeeOf(tx, companyId, employeeId)) return null;
  const standing = ((await tx`
    SELECT pec.effective_from
      FROM payroll_employee_components pec
      JOIN payroll_employees e ON e.id = pec.employee_id AND e.company_id = ${companyId}::uuid
      JOIN pay_package_components line ON line.component_id = pec.component_id AND line.package_id = ${packageId}::uuid AND line.is_recurring = FALSE
     WHERE pec.employee_id = ${employeeId}::uuid AND pec.is_recurring = FALSE AND pec.superseded_at IS NULL AND ${stillReadAt('pec', RUNS_TO_COME)}
       AND (pec.effective_to IS NULL OR pec.effective_to >= pec.effective_from)
       AND date_trunc('month', pec.effective_from) = date_trunc('month', ${effectiveFrom}::date)
       AND EXISTS (SELECT 1 FROM audit_log a
                    WHERE a.company_id = ${companyId}::uuid AND a.entity_type = 'payroll_employee_component' AND a.action = 'create'
                      AND a.entity_id = pec.id AND a.changes->'metadata'->>'kind' = 'package_assign'
                      AND a.changes->'metadata'->>'packageId' = ${packageId})
     ORDER BY pec.effective_from LIMIT 1
  `) as DbRow[])[0];
  return standing
    ? `This package's once-off is already on this employee for that month (dated ${formatDay(fmtDate(standing.effective_from))}). `
      + 'Enter a second amount by hand on the employee, or cancel the first once-off and apply the package again.'
    : null;
}
