/**
 * The safety net of a weekly or fortnightly run: the once-offs of employees of that frequency, dated in the run's month
 * or the one before and up to its last day (or after a leaver's last day), that no run has on a line and this run does
 * not pay. A warning on the calculated run and at approval; it blocks nothing.
 */
import { sql, type DbRow, type TxSql } from '@/lib/neon';
import { fmtDate } from '@/lib/fmtDate';
import { formatMoney } from '@/lib/money/formatMoney';
import { onceOffHolders, type RunDays } from './payrollOnceOffHold';
import { formatDay, type PeriodFrequency } from './payrollPayWeek';
import type { LineInsert } from './payrollRunLineWriter';
import type { ComponentBreakdownItem } from './payrollTypesBreakdown';
import type { ValidationResult } from './payrollTypes';
import { RUNS_TO_COME, stillReadAt } from './payrollCancelledOnceOff';

export const ONCE_OFF_NOT_PAID = 'ONCE_OFF_NOT_PAID';
const ADVICE = 'Not paid by any run: give it a date in an open pay period.';
/** An employee whose last day is on or before the run's end has no later pay period to date it in. */
const leaverAdvice = (name: string): string =>
  `Not paid by any run: ${name} has left, so a later run leaves them out. Contact support before you pay them outside a pay run.`;

export interface UnpaidOnceOff { employeeId: string; employee: string; item: string; from: string; amount: number; advice: string }

const describe = (u: UnpaidOnceOff): string => `${u.employee}: ${u.item}, ${formatMoney(u.amount)}, dated ${formatDay(u.from)}`;

/** `paidHere`: the assignments on this run's own lines. */
export async function unpaidOnceOffs(
  companyId: string, frequency: PeriodFrequency, run: RunDays, paidHere: Set<string>, db: TxSql = sql,
): Promise<UnpaidOnceOff[]> {
  const rows = (await db`
    SELECT pec.id, pec.employee_id, pec.amount, pec.effective_from, e.employee_number, e.first_name, e.last_name, pc.name,
           COALESCE(e.end_date <= ${run.end}::date, FALSE) AS left_by_then
      FROM payroll_employee_components pec
      JOIN payroll_employees e ON e.id = pec.employee_id AND e.company_id = ${companyId}::uuid
      JOIN payroll_components pc ON pc.id = pec.component_id
     WHERE e.pay_frequency = ${frequency} AND pec.is_recurring = FALSE AND pec.superseded_at IS NULL AND ${stillReadAt('pec', RUNS_TO_COME)}
       AND (pec.effective_to IS NULL OR pec.effective_to >= pec.effective_from)
       AND (pec.amount <> 0 OR pec.percent_of_rfi IS NOT NULL OR pec.db_member_category_factor IS NOT NULL)
       AND pec.effective_from >= (date_trunc('month', ${run.end}::date) - INTERVAL '1 month')::date
       AND (pec.effective_from <= ${run.end}::date OR (e.end_date <= ${run.end}::date AND pec.effective_from > e.end_date))
     ORDER BY e.employee_number, pec.effective_from, pec.id
  `) as DbRow[];
  const open = rows.filter((r) => !paidHere.has(String(r.id)));
  const onARun = new Set<string>();
  for (const employeeId of new Set(open.map((r) => String(r.employee_id)))) {
    const ids = open.filter((r) => String(r.employee_id) === employeeId).map((r) => String(r.id));
    for (const [id, holders] of await onceOffHolders(companyId, employeeId, run, ids, db)) {
      if (holders.some((h) => h.final || h.posted || h.draft)) onARun.add(id);
    }
  }
  return open.filter((r) => !onARun.has(String(r.id))).map((r) => ({
    employeeId: String(r.employee_id), employee: `${String(r.first_name)} ${String(r.last_name)} (${String(r.employee_number)})`,
    item: String(r.name), from: fmtDate(r.effective_from), amount: Number(r.amount),
    advice: r.left_by_then === true ? leaverAdvice(`${String(r.first_name)} ${String(r.last_name)}`) : ADVICE,
  }));
}

const assignmentIds = (items: ComponentBreakdownItem[]): string[] => items.flatMap((i) => (i.assignmentId ? [i.assignmentId] : []));

/** At calculation: the list on the run's line warnings, on the employee's own line when the run has one. */
export async function warnUnpaidOnceOffs(
  companyId: string, frequency: PeriodFrequency, run: RunDays, lines: LineInsert[],
): Promise<void> {
  if (lines.length === 0) return;
  const paidHere = new Set(lines.flatMap((l) => assignmentIds(JSON.parse(l.componentBreakdown) as ComponentBreakdownItem[])));
  for (const u of await unpaidOnceOffs(companyId, frequency, run, paidHere)) {
    const line = lines.find((l) => l.employeeId === u.employeeId) ?? lines[0]!;
    const warning: ValidationResult = {
      code: ONCE_OFF_NOT_PAID, severity: 'warning', message: `${describe(u)}. ${u.advice}`,
      subject: { id: u.employeeId, name: u.employee }, deepLink: `/payroll/employees/${u.employeeId}`,
    };
    line.validationResults = JSON.stringify([...(JSON.parse(line.validationResults) as ValidationResult[]), warning]);
  }
}

/** At approval: the same list, as it stands now, as one advisory of the journal plan. */
export async function unpaidOnceOffAdvisories(companyId: string, runId: string): Promise<Array<{ code: string; detail: string }>> {
  const rows = (await sql`
    SELECT h.pay_frequency, to_char(h.period_start, 'YYYY-MM-DD') AS start, to_char(h.period_end, 'YYYY-MM-DD') AS stop, l.component_breakdown
      FROM payroll_run_headers h
      LEFT JOIN payroll_run_lines l ON l.run_id = h.id
     WHERE h.id = ${runId}::uuid AND h.company_id = ${companyId}::uuid AND h.run_kind = 'regular' AND h.pay_frequency <> 'monthly'
  `) as DbRow[];
  if (rows.length === 0) return [];
  const paidHere = new Set(rows.flatMap((r) => assignmentIds((r.component_breakdown ?? []) as ComponentBreakdownItem[])));
  const head = rows[0]!;
  const unpaid = await unpaidOnceOffs(companyId, head.pay_frequency as PeriodFrequency,
    { start: String(head.start), end: String(head.stop) }, paidHere);
  if (unpaid.length === 0) return [];
  const listed = [...new Set(unpaid.map((u) => u.advice))]
    .map((advice) => `${advice} ${unpaid.filter((u) => u.advice === advice).map(describe).join('; ')}.`);
  return [{ code: 'once_off_not_paid', detail: listed.join(' ') }];
}
