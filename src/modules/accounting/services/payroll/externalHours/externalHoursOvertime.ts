/**
 * Whether an overtime cell FibreFlow holds at an unchanged total must be written again: the run's row still carries those
 * hours, but its split (migration 1086) no longer fits the salary, or a split has become necessary since. Reads only.
 */
import { sql } from '@/lib/neon';
import { overtimeBasisOf, splitFits, type SplitHours } from '../payrollOvertimeBasis';
import { getPayrollEmployee } from '../payrollEmployeeService';
import { splitByDates } from '../payrollRunOvertimePrice';
import { unitRows } from '../payrollRunUnitsRead';
import type { CellWrite } from './externalHoursPlan';

export async function needsRefill(companyId: string, w: CellWrite, multiplier: number): Promise<boolean> {
  const period = { year: Number(w.periodStart.slice(0, 4)), month: Number(w.periodStart.slice(5, 7)), start: w.periodStart, end: w.periodEnd };
  const row = (await unitRows(sql, companyId, period, [w.employeeId], false))
    .find((r) => Number(r.rate_multiplier) === multiplier && r.on_key === true);
  // Changed or removed by hand since: theirs, not rewritten.
  if (!row || Math.round(Number(row.quantity) * 100) !== w.target) return false;
  const employee = (await getPayrollEmployee(w.employeeId, companyId))!;
  const basis = await overtimeBasisOf(companyId, employee, period, Object.keys(w.days));
  const stored = (row.overtime_split ?? null) as SplitHours[] | null;
  if (!basis.split) return stored != null;
  if (!stored || !splitFits(basis, stored)) return true;
  return splitByDates(basis, employee, w.days).some((s, i) => s.hours !== stored[i]!.hours);
}
