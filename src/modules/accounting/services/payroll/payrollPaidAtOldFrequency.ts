/**
 * The rows a weekly or fortnightly run leaves out because the FINAL runs at the employee's old frequency already covered them to
 * their last day (wave 7 FW2, review round 2): a monthly row ended on 28 February, paid by February's run, is not due again
 * in the week of 28 February to 6 March; nor is a weekly row two approved weeks paid, in the fortnight over both. The readers and the pay-frequency guard leave them out by one predicate
 * (payrollRunRowsSql.paidAtOldFrequencySql); here they are listed, so the line says so and the pro-rata guard does not flag
 * them as unpaid.
 *
 * What those runs together paid for the component is compared with what its rows come to for them now, read as each run reads
 * them (readRunComponents). Equal: the line says it was paid. Different (coordinator ruling): it is still left out, because the
 * row may have been changed after they were final and paying the difference could overpay; the line gives both amounts and
 * how to pay the rest if it is owed: a once-off dated after the last one's last day, which a weekly or fortnightly run reads in
 * its own days. When they paid nothing for the component the row is still due (the predicate).
 */
import { sql } from '@/lib/neon';
import type { DbRow } from '@/lib/neon';
import { formatMoney } from '@/lib/money/formatMoney';
import { dayNumber, isoOfDay } from './payFrequencyPeriods';
import { dateColumnOf, payFrequencyOf } from './payrollFrequency';
import { isCashFringeEarning, LOAN_BENEFIT_CODE } from './payrollFrequencyTerms';
import { formatDay, formatDayRange } from './payrollPayWeek';
import { readRunComponents, type ShareReadEmployee } from './payrollRecurringShareRead';
import { payrollRunReadDate } from './payrollRunReadDate';
import { leftOutRowSql, leftOutRunsSql } from './payrollRunRowsSql';
import { normaliseSarsCode } from './payeAnnualPayment';
import type { EmployeeComponent, PayrollPeriod, ValidationResult } from './payrollTypes';

export const COMPONENT_PAID_AT_OLD_FREQUENCY = 'COMPONENT_PAID_AT_OLD_FREQUENCY';
export const COMPONENT_PART_PAID_AT_OLD_FREQUENCY = 'COMPONENT_PART_PAID_AT_OLD_FREQUENCY';

/** A run that covered days of the row: its frequency, month and days, and what its line paid for the row's component. */
export interface CoveringRun { frequency: string; year: number; month: number; start: string; end: string; paid: number }
export interface LeftOutRow { assignmentId: string; componentId: string; name: string; code: string; componentType: string; lastDay: string; runs: CoveringRun[] }

/** By employee: the rows the run starting on `periodStart` leaves out. */
export async function rowsPaidAtOldFrequency(companyId: string, employeeIds: string[], periodStart: string): Promise<Map<string, LeftOutRow[]>> {
  const out = new Map<string, LeftOutRow[]>();
  if (employeeIds.length === 0) return out;
  const rows = (await sql`
    SELECT pec.id, pec.employee_id, pec.component_id, pc.name, pc.sars_source_code, pc.component_type, pec.effective_to,
           r.pay_frequency, r.period_year, r.period_month, r.run_start, r.run_end, r.paid
      FROM payroll_employee_components pec
      JOIN payroll_components pc ON pc.id = pec.component_id AND pc.company_id = ${companyId}::uuid
      JOIN payroll_employees pe ON pe.id = pec.employee_id AND pe.company_id = ${companyId}::uuid
      CROSS JOIN LATERAL (${sql.unsafe(leftOutRunsSql(periodStart))}) r
     WHERE pec.employee_id = ANY(${employeeIds}::uuid[]) AND ${sql.unsafe(leftOutRowSql(periodStart))}
     ORDER BY pc.name, pec.effective_to, pec.id, r.run_start, r.run_end
  `) as DbRow[];
  for (const r of rows) {
    const run = { frequency: String(r.pay_frequency), year: Number(r.period_year), month: Number(r.period_month), start: String(r.run_start), end: String(r.run_end), paid: Number(r.paid) };
    const mine = out.get(String(r.employee_id)) ?? [];
    const row = mine.find((x) => x.assignmentId === String(r.id));
    if (row) { row.runs.push(run); continue; }
    out.set(String(r.employee_id), [...mine, {
      assignmentId: String(r.id), componentId: String(r.component_id), name: String(r.name), code: normaliseSarsCode(String(r.sars_source_code)) ?? '',
      componentType: String(r.component_type), lastDay: dateColumnOf(r.effective_to) ?? '', runs: [run],
    }]);
  }
  return out;
}

const daysOf = (run: CoveringRun): string => `${run.start} ${run.end}`;
/** The runs that covered any of the rows, each once, in date order. */
function runsOf(rows: readonly LeftOutRow[]): CoveringRun[] {
  const byDays = new Map(rows.flatMap((r) => r.runs).map((run) => [daysOf(run), run]));
  return [...byDays.values()].sort((a, b) => a.start.localeCompare(b.start) || a.end.localeCompare(b.end));
}
const ofComponent = (rows: readonly LeftOutRow[], componentId: string): LeftOutRow[] => rows.filter((r) => r.componentId === componentId);

/** What the line says of the rows left out, with what their components' rows come to for the runs that covered them; none: nothing. */
export async function leftOutResults(companyId: string, employee: ShareReadEmployee, rows: readonly LeftOutRow[] = []): Promise<ValidationResult[]> {
  const read = new Map<string, EmployeeComponent[]>();
  const readFor = async (run: CoveringRun): Promise<EmployeeComponent[]> => {
    const period: PayrollPeriod = { year: run.year, month: run.month, ...(run.frequency === 'monthly' ? {} : { start: run.start, end: run.end }) };
    return readRunComponents({ ...employee, payFrequency: payFrequencyOf(run.frequency) }, companyId, period, payrollRunReadDate(period), false);
  };
  const due = new Map<string, number | null>();
  for (const id of new Set(rows.map((r) => r.componentId))) {
    let sum: number | null = 0;
    for (const run of runsOf(ofComponent(rows, id))) {
      if (!read.has(daysOf(run))) read.set(daysOf(run), await readFor(run));
      const amount = amountDue(read.get(daysOf(run))!, id);
      sum = sum === null || amount === null ? null : sum + amount;
    }
    due.set(id, sum);
  }
  return leftOutWarnings(rows, due);
}

/** What the component's rows come to, or null when one is costed on the line itself (a percent of RFI, a defined-benefit value). */
export function amountDue(components: readonly EmployeeComponent[], componentId: string): number | null {
  const mine = components.filter((c) => c.component.id === componentId);
  if (mine.some((c) => c.percentOfRfi != null || c.dbMemberCategoryFactor != null)) return null;
  return mine.reduce((sum, c) => sum + c.amount, 0);
}

const runWords = (runs: readonly CoveringRun[]): string =>
  `the ${[...new Set(runs.map((r) => r.frequency))].join(' and ')} run${runs.length > 1 ? 's' : ''}`;

/** `due`: by component id, what its rows come to for the runs that covered them (null: not comparable, taken as paid). */
export function leftOutWarnings(rows: readonly LeftOutRow[], due: ReadonlyMap<string, number | null>): ValidationResult[] {
  const paidFor = (id: string): number => runsOf(ofComponent(rows, id)).reduce((sum, run) => sum + run.paid, 0);
  const differs = (id: string): boolean => {
    const owed = due.get(id) ?? null;
    return owed !== null && Math.abs(owed - paidFor(id)) >= 0.005;
  };
  const listed = (list: readonly LeftOutRow[]): string => list.map((r) => `${r.name} (ended ${formatDay(r.lastDay)})`).join(', ');
  const paid = rows.filter((r) => !differs(r.componentId));
  const out: ValidationResult[] = [];
  if (paid.length > 0) {
    const many = paid.length > 1;
    out.push({
      code: COMPONENT_PAID_AT_OLD_FREQUENCY, severity: 'warning', assignments: paid.map((r) => r.assignmentId),
      message: `${listed(paid)} ${many ? 'are' : 'is'} not on this line: ${runWords(runsOf(paid))} `
        + `already paid ${many ? 'them' : 'it'} to the last day. Do not take ${many ? 'those days' : 'that day'} off again with a once-off.`,
    });
  }
  for (const id of new Set(rows.map((r) => r.componentId).filter(differs))) {
    const mine = ofComponent(rows, id);
    const runs = runsOf(mine);
    const last = runs.map((r) => r.end).sort().at(-1)!;
    const owed = due.get(id)!;
    const many = runs.length > 1;
    out.push({
      code: COMPONENT_PART_PAID_AT_OLD_FREQUENCY, severity: 'warning', assignments: mine.map((r) => r.assignmentId),
      message: `${listed(mine)} ${mine.length > 1 ? 'are' : 'is'} not on this line: ${runWords(runs)} for ${formatDayRange(runs[0]!.start, last)} covered those days. `
        + `${many ? 'Together they' : 'It'} paid ${formatMoney(paidFor(id))} for this component, but its rows now come to ${formatMoney(owed)} for ${many ? 'those runs' : 'that run'}. `
        + remedy(mine[0]!, last, owed - paidFor(id)),
    });
  }
  return out;
}

function remedy(row: LeftOutRow, lastDay: string, rest: number): string {
  if (rest < 0) return 'That is more than the rows now show, so nothing is added here.';
  const changed = 'If a row was only changed after those days were approved, nothing more is due.';
  if (row.code === LOAN_BENEFIT_CODE || isCashFringeEarning(row.code, row.componentType)) {
    return `${changed} This benefit can't be given on weekly or fortnightly pay yet, so the ${formatMoney(rest)} difference can't be added on this run.`;
  }
  return `${changed} If the ${formatMoney(rest)} difference is owed, add it as a once-off of this component dated ${formatDay(isoOfDay(dayNumber(lastDay) + 1))} or later, `
    + 'in a month with no approved run, then calculate the run that holds that day.';
}
