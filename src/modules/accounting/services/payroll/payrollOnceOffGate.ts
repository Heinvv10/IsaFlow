/**
 * At approval, under the company's payroll lock: a once-off on this run that another run has paid since the run was
 * calculated (two drafts side by side, or an employee whose pay frequency changed), or one this run would pay where an
 * earlier run may already have (payrollOnceOffMatch). Null when neither.
 */
import { sql, type DbRow } from '@/lib/neon';
import { formatMoney } from '@/lib/money/formatMoney';
import { componentsBeforeHolds, getEmployeeComponents } from './payrollComponentService';
import { holdsAsPaid, onceOffHolders, onceOffRows } from './payrollOnceOffHold';
import { formatDay, formatDayRange } from './payrollPayWeek';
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

/** A once-off this run could read and does not pay, because an earlier run may have: the user says which. */
async function unclearRefusal(companyId: string, line: DbRow): Promise<OnceOffRefusal | null> {
  const employeeId = String(line.employee_id);
  const monthly = line.pay_frequency === 'monthly';
  const self = monthly ? null : { start: String(line.start), end: String(line.stop) };
  const rows = await onceOffRows(sql, companyId, employeeId);
  const holders = await onceOffHolders(companyId, employeeId, self, rows.map((r) => r.id), sql, monthly);
  const asked = new Map(rows.flatMap((r) => {
    const of = holders.get(r.id) ?? [];
    const open = of.find((h) => (h.final || h.posted) && h.unclear && !h.unclear.enteredAgain);
    return open && !of.some(holdsAsPaid) ? [[r.id, open.unclear!.dates] as const] : [];
  }));
  if (asked.size === 0) return null;
  const readDate = payrollRunReadDate({ year: Number(line.period_year), month: Number(line.period_month), end: self?.end });
  const read = await componentsBeforeHolds(employeeId, companyId, readDate, self?.start);
  const found = read.find((c) => asked.has(c.assignmentId!));
  if (!found) return null;
  return {
    code: 'once_off_unclear',
    detail: `${String(line.first_name)} ${String(line.last_name)} (${String(line.employee_number)}): ${found.component.name}, `
      + `${formatMoney(found.amount)}, dated ${asked.get(found.assignmentId!)!.map(formatDay).join(' and ')}. `
      + 'It is not clear whether this was already paid. Cancel it, or enter it again with a new date.',
  };
}

export async function onceOffHeldElsewhereRefusal(companyId: string, runId: string): Promise<OnceOffRefusal | null> {
  const lines = (await sql`
    SELECT l.employee_id, e.employee_number, e.first_name, e.last_name, l.component_breakdown, h.pay_frequency, h.period_year, h.period_month,
           EXISTS (SELECT 1 FROM payroll_employee_components pec WHERE pec.employee_id = e.id AND pec.is_recurring = FALSE) AS has_once_offs,
           to_char(h.period_start, 'YYYY-MM-DD') AS start, to_char(h.period_end, 'YYYY-MM-DD') AS stop
      FROM payroll_run_lines l
      JOIN payroll_run_headers h ON h.id = l.run_id
      JOIN payroll_employees e ON e.id = l.employee_id AND e.company_id = h.company_id
     WHERE h.id = ${runId}::uuid AND h.company_id = ${companyId}::uuid AND h.run_kind = 'regular'
     ORDER BY e.employee_number
  `) as DbRow[];
  for (const line of lines) {
    const found = (line.pay_frequency === 'monthly' ? await monthlyLineRefusal(companyId, line) : await periodLineRefusal(companyId, line))
      ?? (line.has_once_offs ? await unclearRefusal(companyId, line) : null);
    if (found) return found;
  }
  return null;
}
