/**
 * At approval, under the company's payroll lock: a once-off on this run that another run has paid since the run was
 * calculated (two drafts side by side, or an employee whose pay frequency changed). Null when none.
 */
import { sql, type DbRow } from '@/lib/neon';
import { getEmployeeComponents } from './payrollComponentService';
import { holdsAsPaid, onceOffHolders, onceOffRows } from './payrollOnceOffHold';
import { formatDayRange } from './payrollPayWeek';
import { payrollRunReadDate } from './payrollRunReadDate';
import type { ComponentBreakdownItem } from './payrollTypesBreakdown';

export interface OnceOffRefusal { code: string; detail: string }

const refusal = (who: string, item: string, days: { start: string; end: string }): OnceOffRefusal => ({
  code: 'once_off_on_another_run',
  detail: `${who}: ${item} is already paid by the run for ${formatDayRange(days.start, days.end)}. `
    + 'Recalculate this run, then approve it.',
});

/** A weekly or fortnightly line names its assignments: none may be another paid run's. */
async function periodLineRefusal(companyId: string, line: DbRow): Promise<OnceOffRefusal | null> {
  const self = { start: String(line.start), end: String(line.stop) };
  const items = line.component_breakdown as ComponentBreakdownItem[];
  const holders = await onceOffHolders(companyId, String(line.employee_id), self, items.flatMap((i) => (i.assignmentId ? [i.assignmentId] : [])));
  for (const item of items) {
    const other = item.assignmentId ? holders.get(item.assignmentId)?.find(holdsAsPaid) : undefined;
    if (other) return refusal(String(line.employee_number), item.componentName, other);
  }
  return null;
}

/**
 * A monthly line names no assignment: where a weekly or fortnightly run has paid a once-off of a component, the line may
 * not carry more of that component's once-offs than a calculation would read now.
 */
async function monthlyLineRefusal(companyId: string, line: DbRow): Promise<OnceOffRefusal | null> {
  const employeeId = String(line.employee_id);
  const items = (line.component_breakdown as ComponentBreakdownItem[])
    .filter((i) => i.onceOff && i.percentOfRfi === undefined && i.dbMemberCategoryFactor === undefined);
  if (items.length === 0) return null;
  const rows = await onceOffRows(sql, companyId, employeeId);
  const holders = await onceOffHolders(companyId, employeeId, null, rows.map((r) => r.id), sql, true);
  const paid = rows.filter((r) => holders.get(r.id)?.some(holdsAsPaid));
  if (paid.length === 0) return null;
  const readDate = payrollRunReadDate({ year: Number(line.period_year), month: Number(line.period_month) });
  const read = await getEmployeeComponents(employeeId, companyId, readDate);
  for (const row of paid) {
    const cents = (amounts: number[]) => amounts.reduce((t, a) => t + Math.round(a * 100), 0);
    const onLine = items.filter((i) => i.componentId === row.componentId);
    const now = read.filter((c) => !c.isRecurring && c.component.id === row.componentId && c.percentOfRfi == null && c.dbMemberCategoryFactor == null);
    if (cents(onLine.map((i) => i.amount)) > cents(now.map((c) => c.amount))) {
      return refusal(String(line.employee_number), onLine[0]!.componentName, holders.get(row.id)!.find(holdsAsPaid)!);
    }
  }
  return null;
}

export async function onceOffHeldElsewhereRefusal(companyId: string, runId: string): Promise<OnceOffRefusal | null> {
  const lines = (await sql`
    SELECT l.employee_id, e.employee_number, l.component_breakdown, h.pay_frequency, h.period_year, h.period_month,
           to_char(h.period_start, 'YYYY-MM-DD') AS start, to_char(h.period_end, 'YYYY-MM-DD') AS stop
      FROM payroll_run_lines l
      JOIN payroll_run_headers h ON h.id = l.run_id
      JOIN payroll_employees e ON e.id = l.employee_id AND e.company_id = h.company_id
     WHERE h.id = ${runId}::uuid AND h.company_id = ${companyId}::uuid AND h.run_kind = 'regular'
       AND jsonb_path_exists(l.component_breakdown, '$[*] ? (@.onceOff == true)')
     ORDER BY e.employee_number
  `) as DbRow[];
  for (const line of lines) {
    const found = line.pay_frequency === 'monthly' ? await monthlyLineRefusal(companyId, line) : await periodLineRefusal(companyId, line);
    if (found) return found;
  }
  return null;
}
