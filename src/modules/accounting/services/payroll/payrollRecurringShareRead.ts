/**
 * W29 (wave 7 PRA): the run's reading of an employee's components with each recurring earning that starts or ends strictly
 * inside employment at its share of the period (payrollRecurringShare). The last-day reader (getEmployeeComponents) does
 * not read a recurring row that ended before the period's last day, so the earnings that ended inside employment in the
 * period are read here as well: recurring, an earning with a plain amount, ending from the period's first day to the day
 * before its last, not voided, a leaver's row ending after their last day included (payrollComponentService.recurringEarningsEndedInPeriod). A
 * monthly leaver's own row ending on their end date is the last-day reader's in the band and not read before it (option B,
 * #1901); a weekly or fortnightly one is read whole (R3-L3). The two reads are
 * disjoint: the last-day reader takes a recurring row ending before the last day only when it ends on the employee's end date.
 */
import { sql } from '@/lib/neon';
import type { DbRow } from '@/lib/neon';
import { fmtDate } from '@/lib/fmtDate';
import { getEmployeeComponents, recurringEarningsEndedInPeriod } from './payrollComponentService';
import { apportionRecurringRows, isMonthlyPeriod, periodBoundsOf, type ShareEmployee } from './payrollRecurringShare';
import { payFrequencyOf } from './payrollFrequency';
import type { EmployeeComponent, PayFrequency, PayrollPeriod, UnsupportedValue } from './payrollTypes';

export type ShareReadEmployee = ShareEmployee & { id: string; payFrequency: PayFrequency | UnsupportedValue };

/** The run's components for one employee: the last-day reading plus the rows that ended inside employment, apportioned. */
export async function readRunComponents(
  employee: ShareReadEmployee, companyId: string, period: PayrollPeriod, readDate: string,
  /** False: also the rows a run at the employee's old frequency covered (payrollPaidAtOldFrequency). */
  leavesOut = !isMonthlyPeriod(period),
): Promise<EmployeeComponent[]> {
  const read = await getEmployeeComponents(employee.id, companyId, readDate, period.start, leavesOut);
  const ended = await recurringEarningsEndedInPeriod(employee.id, companyId, periodBoundsOf(period).start, readDate, !isMonthlyPeriod(period), leavesOut);
  // One reading of each row (a weekly leaver row can be both readers').
  const seen = new Set(read.map((c) => c.assignmentId));
  const newlyRead = ended.filter((c) => !seen.has(c.assignmentId));
  // Review #1901 R7: every row only the ended-rows reader reads (not on master) carries a share, whole when it covers the window.
  return apportionRecurringRows([...read, ...newlyRead], employee, period, new Set(newlyRead.flatMap((c) => (c.assignmentId ? [c.assignmentId] : []))));
}

/**
 * The share facts of these employees (in this company): start, end and frequency, so a reader outside the run (the
 * pay-run grid, payrollRunPeriodInputsRead) reads their components exactly as the run does (review #1901 M5).
 */
export async function shareEmployeesOf(companyId: string, employeeIds: string[]): Promise<Map<string, ShareReadEmployee>> {
  if (employeeIds.length === 0) return new Map();
  const rows = (await sql`
    SELECT id, start_date, end_date, pay_frequency FROM payroll_employees
    WHERE company_id = ${companyId}::uuid AND id = ANY(${employeeIds}::uuid[])
  `) as DbRow[];
  const utc = (v: unknown) => new Date(`${fmtDate(v)}T00:00:00Z`);
  return new Map(rows.map((r) => [String(r.id), {
    id: String(r.id), startDate: utc(r.start_date), endDate: r.end_date ? utc(r.end_date) : null, payFrequency: payFrequencyOf(r.pay_frequency),
  }]));
}

