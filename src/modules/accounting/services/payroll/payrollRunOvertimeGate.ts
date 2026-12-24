/**
 * The ONE check on stored overtime, for the calculation and the approval alike: each of the run's overtime rows against
 * today's salary. A row whose hours are one total in a period whose basic starts, ends or changes, or whose split no longer
 * fits, is a blocking error on its line (overtimeResults) and refuses approval (overtimeRefusal). Nothing is repriced or
 * guessed. A row of a period with one basic and no split is not judged: it is paid as entered.
 */
import { sql } from '@/lib/neon';
import type { DbRow } from '@/lib/neon';
import { OVERTIME_SPLIT_NEEDED } from './payrollHolidayLine';
import { overtimeBasisOf, splitFits, splitHundredths, type SplitHours } from './payrollOvertimeBasis';
import { getPayrollEmployee } from './payrollEmployeeService';
import { runPeriodOf } from './payrollFrequency';
import type { PayrollJournalNote } from './payrollJournalBuilder';
import type { RunPeriod } from './payrollRunPeriodInputsRead';
import { unitRows } from './payrollRunUnitsRead';
import type { PayrollEmployee, ValidationResult } from './payrollTypes';

export interface OvertimeRowCheck { employeeId: string; employeeNumber: string; message: string }

async function problemOf(companyId: string, period: RunPeriod, employee: PayrollEmployee, row: DbRow): Promise<string | null> {
  const basis = await overtimeBasisOf(companyId, employee, period);
  const split = (row.overtime_split ?? null) as SplitHours[] | null;
  const what = `Overtime at ${Number(row.rate_multiplier)}x for ${employee.firstName} ${employee.lastName}`;
  if (basis.split) {
    if (!split) {
      return `${what} is one total, but the basic salary starts, ends or changes in this pay period: on the pay run, enter the `
        + 'hours for each part of the period, then recalculate.';
    }
    if (splitFits(basis, split) && splitHundredths(split) === Math.round(Number(row.quantity) * 100)) return null;
  } else {
    if (basis.problem) return `${what} cannot be priced now: ${basis.problem} Then recalculate, or clear the hours.`;
    if (!split) return null;
  }
  return `${what} no longer fits: the salary changed after the hours were split. On the pay run, enter the hours again, then recalculate.`;
}

/** The run's overtime rows that cannot be paid as stored. */
export async function overtimeRowChecks(
  companyId: string, period: RunPeriod, employeeIds: string[], employeeOf: (id: string) => PayrollEmployee | Promise<PayrollEmployee>,
): Promise<OvertimeRowCheck[]> {
  const rows = (await unitRows(sql, companyId, period, employeeIds, false))
    .filter((r) => r.rate_multiplier != null && r.on_key === true);
  const out: OvertimeRowCheck[] = [];
  // One after another: under withAuth these share the request's one connection.
  for (const row of rows) {
    const employee = await employeeOf(String(row.employee_id));
    const message = await problemOf(companyId, period, employee, row);
    if (message) out.push({ employeeId: employee.id, employeeNumber: employee.employeeNumber, message });
  }
  return out;
}

export function overtimeResults(checks: OvertimeRowCheck[], employeeId: string): ValidationResult[] {
  return checks.filter((c) => c.employeeId === employeeId).map((c) => ({ code: OVERTIME_SPLIT_NEEDED, severity: 'error', message: c.message }));
}

export async function overtimeRefusal(companyId: string, runId: string): Promise<PayrollJournalNote | null> {
  const run = ((await sql`
    SELECT period_year, period_month, period_start, period_end, pay_frequency, run_kind
      FROM payroll_run_headers WHERE id = ${runId}::uuid AND company_id = ${companyId}::uuid
  `) as DbRow[])[0];
  if (!run || run.run_kind === 'off_cycle') return null;
  const lines = (await sql`
    SELECT l.employee_id FROM payroll_run_lines l
      JOIN payroll_run_headers h ON h.id = l.run_id
     WHERE h.id = ${runId}::uuid AND h.company_id = ${companyId}::uuid
  `) as DbRow[];
  const checks = await overtimeRowChecks(companyId, runPeriodOf(run), lines.map((l) => String(l.employee_id)),
    async (id) => (await getPayrollEmployee(id, companyId))!);
  return checks.length === 0 ? null
    : { code: 'overtime_split_needed', detail: checks.map((c) => `${c.employeeNumber}: ${c.message}`).join(' ') };
}
