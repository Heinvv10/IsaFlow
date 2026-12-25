/**
 * The ONE check on stored overtime, for the calculation and the approval alike: every overtime row the run pays, wherever its
 * dates sit, against today's salary. Blocking errors on the line (overtimeResults) and at approval (overtimeRefusal): a total
 * in a period whose basic starts, ends or changes, a split that no longer fits, either of those on dates that are not the
 * pay period's, and a salaried row with no basic to price it on. Nothing is repriced or guessed. A total in a period with one
 * basic is paid as entered.
 */
import { sql } from '@/lib/neon';
import type { DbRow } from '@/lib/neon';
import { OVERTIME_SPLIT_NEEDED, overtimeEarningWarning } from './payrollHolidayLine';
import { overtimeBasisOf, splitFits, splitHundredths, type OvertimeBasis, type SplitHours } from './payrollOvertimeBasis';
import { getPayrollEmployee } from './payrollEmployeeService';
import { runPeriodOf } from './payrollFrequency';
import type { PayrollJournalNote } from './payrollJournalBuilder';
import { readRunComponents } from './payrollRecurringShareRead';
import { monthBounds, type RunPeriod } from './payrollRunPeriodInputsRead';
import { payrollRunReadDate } from './payrollRunReadDate';
import type { PayrollEmployee, ValidationResult } from './payrollTypes';

/** `message`: why the row cannot be paid as stored. `standIn`: the earning it is priced on, where not called "Basic Salary". */
export interface OvertimeRowCheck { employeeId: string; employeeNumber: string; message: string | null; standIn?: string }

function problemOf(basis: OvertimeBasis, employee: PayrollEmployee, row: DbRow): string | null {
  const split = (row.overtime_split ?? null) as SplitHours[] | null;
  const what = `Overtime at ${Number(row.rate_multiplier)}x for ${employee.firstName} ${employee.lastName}`;
  if (row.on_key !== true && (basis.split || split)) {
    return `${what}: its dates are not the pay period's; clear it on the employee page, enter the hours on the pay run, then recalculate.`;
  }
  if (basis.split) {
    if (!split) {
      return `${what} is one total, but the basic salary starts, ends or changes in this pay period: on the pay run, enter the `
        + 'hours for each part of the period, then recalculate.';
    }
    if (splitFits(basis, split) && splitHundredths(split) === Math.round(Number(row.quantity) * 100)) return null;
  } else {
    if (basis.blocks) return `${what} cannot be priced now: ${basis.problem} ${basis.wayOut ?? 'Then recalculate, or clear the hours.'}`;
    if (!split) return null;
  }
  return `${what} no longer fits: the salary changed after the hours were split. On the pay run, enter the hours again, then recalculate.`;
}

/** The overtime rows the run pays that cannot be paid as stored. */
export async function overtimeRowChecks(
  companyId: string, period: RunPeriod, employeeIds: string[], employeeOf: (id: string) => PayrollEmployee | Promise<PayrollEmployee>,
): Promise<OvertimeRowCheck[]> {
  const { from, to } = monthBounds(period);
  // Every overtime row whose dates touch the period, on the run's key or not; the run's own reader says which it pays.
  const rows = (await sql`
    SELECT pec.id, pec.employee_id, pec.quantity, pec.rate_multiplier, pec.overtime_split,
           (pec.effective_from = ${from}::date AND pec.effective_to = ${to}::date AND pec.is_recurring = FALSE) AS on_key
      FROM payroll_employee_components pec
      JOIN payroll_employees e ON e.id = pec.employee_id AND e.company_id = ${companyId}::uuid
     WHERE pec.employee_id = ANY(${employeeIds}::uuid[]) AND pec.rate_multiplier IS NOT NULL AND pec.holiday_date IS NULL
       AND pec.effective_from <= ${to}::date
       AND (pec.effective_to IS NULL OR (pec.effective_to >= ${from}::date AND pec.effective_to >= pec.effective_from))
     ORDER BY pec.employee_id, pec.rate_multiplier, pec.id
  `) as DbRow[];
  const out: OvertimeRowCheck[] = [];
  const paid = new Map<string, { employee: PayrollEmployee; ids: Set<string | undefined> }>();
  // One after another: under withAuth these share the request's one connection.
  for (const row of rows) {
    const id = String(row.employee_id);
    let of = paid.get(id);
    if (!of) {
      const employee = await employeeOf(id);
      const read = await readRunComponents(employee, companyId, period, payrollRunReadDate(period));
      of = { employee, ids: new Set(read.map((c) => c.assignmentId)) };
      paid.set(id, of);
    }
    if (!of.ids.has(String(row.id))) continue;
    // The row's split says which earlier days it pays: each is priced on the salary of that day.
    const split = (row.overtime_split ?? null) as SplitHours[] | null;
    const basis = await overtimeBasisOf(companyId, of.employee, period, split?.map((s) => s.from));
    const message = problemOf(basis, of.employee, row);
    if (message || basis.standIn) out.push({ employeeId: id, employeeNumber: of.employee.employeeNumber, message, standIn: basis.standIn });
  }
  return out;
}

export function overtimeResults(checks: OvertimeRowCheck[], employeeId: string): ValidationResult[] {
  const own = checks.filter((c) => c.employeeId === employeeId);
  const errors = own.flatMap((c): ValidationResult[] => (c.message ? [{ code: OVERTIME_SPLIT_NEEDED, severity: 'error', message: c.message }] : []));
  return [...errors, ...[...new Set(own.flatMap((c) => (c.standIn ? [c.standIn] : [])))].map(overtimeEarningWarning)];
}

export async function overtimeRefusal(companyId: string, runId: string): Promise<PayrollJournalNote | null> {
  const run = ((await sql`
    SELECT period_year, period_month, period_start, period_end, pay_frequency, run_kind
      FROM payroll_run_headers WHERE id = ${runId}::uuid AND company_id = ${companyId}::uuid
  `) as DbRow[])[0];
  if (!run || run.run_kind === 'off_cycle') return null;
  const lines = (await sql`
    SELECT l.employee_id, e.employee_number,
           jsonb_path_exists(l.validation_results, ${`$[*] ? (@.code == "${OVERTIME_SPLIT_NEEDED}")`}::jsonpath) AS flagged
      FROM payroll_run_lines l
      JOIN payroll_run_headers h ON h.id = l.run_id
      JOIN payroll_employees e ON e.id = l.employee_id AND e.company_id = h.company_id
     WHERE h.id = ${runId}::uuid AND h.company_id = ${companyId}::uuid
     ORDER BY e.employee_number
  `) as DbRow[];
  const checks = (await overtimeRowChecks(companyId, runPeriodOf(run), lines.map((l) => String(l.employee_id)),
    async (id) => (await getPayrollEmployee(id, companyId))!)).filter((c) => c.message);
  const said = checks.map((c) => `${c.employeeNumber}: ${c.message}`);
  // A line that was calculated with the error stays refused until it is calculated again, as for holiday work.
  const named = new Set(checks.map((c) => c.employeeId));
  for (const l of lines) {
    if (l.flagged === true && !named.has(String(l.employee_id))) {
      said.push(`${String(l.employee_number)}: the pay line was calculated while their overtime could not be paid: recalculate this run.`);
    }
  }
  return said.length === 0 ? null : { code: 'overtime_split_needed', detail: said.join(' ') };
}
