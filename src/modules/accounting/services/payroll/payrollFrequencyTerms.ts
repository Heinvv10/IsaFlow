/**
 * The terms a weekly or fortnightly run cannot cost, and what the refusal says (wave 6 FQc, wave 7 FW2; split from
 * payrollFrequencyGuard, file-size cap; its header states the rules).
 */
import { sql } from '@/lib/neon';
import { payRunFinalSql } from './payRunFinalSql';
import type { DbRow } from '@/lib/neon';
import type { RunKindReason } from './payrollRunKindGuard';
import { NON_CASH_WHEN_ASSIGNED } from './employerContributions';
import { VEHICLE_CODE } from './fringeBenefits';
import { formatMoney } from '@/lib/money/formatMoney';
import { formatDay } from './payrollPayWeek';
import { everApprovedSql } from './payrollRunRegularDirective';
import { runPeriodLabel } from './payrollRunPeriodLabel';
import { anyRunRowSql, paidAtOldFrequencySql, reopenedOldRunsSql, weeklyRunRowSql } from './payrollRunRowsSql';
import { normaliseSarsCode } from './payeAnnualPayment';
import type { EmployeeComponent, ValidationResult } from './payrollTypes';

/** The low-interest loan benefit (3801): costed with loans, on monthly rules only until a per-pay-period loan schedule (wave 8). */
export const LOAN_BENEFIT_CODE = '3801';

export const names = (v: unknown): string => (Array.isArray(v) ? v.map(String).join(', ') : '');

/** The rows judged: those the run for [from, readDate] reads (`runId`: that run, when it exists), or those any run at `to` starting on or after `from` can. */
export type TermsWindow = { from: string; readDate: string; runId?: string } | { from: string; to: 'weekly' | 'fortnightly' };

/** A hand-assigned 38xx earning outside NON_CASH_WHEN_ASSIGNED: not costed at these frequencies (unsupportedTerms.cash_benefit, the same rule). */
export const isCashFringeEarning = (code: string, componentType: string): boolean =>
  componentType === 'earning' && /^38\d\d$/.test(code) && !NON_CASH_WHEN_ASSIGNED.includes(code);

/**
 * The employees (of `employeeIds`, this company's) with terms a weekly or fortnightly run cannot cost, in the window:
 * by kind, their employee numbers. Also the pay-frequency writer's terms check (wave 6 FQd, coordinator ruling: the
 * writer refuses exactly what calculate refuses). The rows are the run's own (payrollRunRowsSql, its readers' predicate).
 * `awaiting`: such rows that are due only because the old frequency's run that paid them is reopened, with those runs.
 */
export async function unsupportedTerms(companyId: string, employeeIds: string[], window: TermsWindow): Promise<DbRow> {
  const read = 'readDate' in window ? weeklyRunRowSql(window.from, window.readDate) : anyRunRowSql(window.from, window.to);
  const reopened = reopenedOldRunsSql(window.from, 'to' in window ? `'${window.to}'` : undefined);
  const runId = 'readDate' in window ? window.runId ?? null : null;
  const otherwise = [LOAN_BENEFIT_CODE, ...NON_CASH_WHEN_ASSIGNED];
  const rows = (await sql`
    WITH people AS (
      SELECT e.id, e.employee_number FROM payroll_employees e
       WHERE e.company_id = ${companyId}::uuid AND e.id = ANY(${employeeIds}::uuid[])
    ), held AS (
      SELECT p.id, p.employee_number, pc.id AS component_id, pc.name, pc.component_type, regexp_replace(pc.sars_source_code, '\\s', '', 'g') AS code,
             -- A reopened run keeps a row its approved line carried, at the same amount only (paidAsCashMoved), so it can be
             -- corrected without touching later months; the line warns.
             EXISTS (
               SELECT 1 FROM payroll_run_headers h JOIN payroll_run_lines l ON l.run_id = h.id,
                      jsonb_array_elements(CASE WHEN jsonb_typeof(l.component_breakdown) = 'array' THEN l.component_breakdown ELSE '[]'::jsonb END) i
                WHERE h.id = ${runId}::uuid AND h.company_id = ${companyId}::uuid AND ${everApprovedSql()} AND l.employee_id = p.id
                  AND i->>'componentId' = pc.id::text AND i->'isNonCash' IS DISTINCT FROM 'true'::jsonb
             ) AS paid_before,
             EXISTS (
               SELECT 1 FROM payroll_run_headers h JOIN payroll_run_lines l ON l.run_id = h.id
                WHERE h.id = ${runId}::uuid AND h.company_id = ${companyId}::uuid AND NOT ${everApprovedSql()} AND l.employee_id = p.id
             ) AS calculated,
             ${sql.unsafe(reopened)} AS awaiting
        FROM people p
        JOIN payroll_employees pe ON pe.id = p.id AND pe.company_id = ${companyId}::uuid
        JOIN payroll_employee_components pec ON pec.employee_id = p.id
        JOIN payroll_components pc ON pc.id = pec.component_id AND pc.company_id = ${companyId}::uuid
       WHERE ${sql.unsafe(read)}
    ), refused AS (
      -- FW2: a 3801, and a 38xx earning outside NON_CASH_WHEN_ASSIGNED (isCashFringeEarning, the same rule).
      SELECT * FROM held WHERE code = ${LOAN_BENEFIT_CODE}
          OR (NOT paid_before AND component_type = 'earning' AND code ~ '^38[0-9]{2}$' AND code <> ALL(${otherwise}::text[]))
    )
    SELECT
      -- FW1 lifted the fringe clause, FW2 the directives clause; a 3801 component is the loan benefit, refused with loans.
      (SELECT array_agg(DISTINCT employee_number) FROM refused WHERE awaiting IS NULL AND code = ${LOAN_BENEFIT_CODE}) AS loan_benefit,
      (SELECT array_agg(DISTINCT employee_number) FROM refused WHERE awaiting IS NULL AND code <> ${LOAN_BENEFIT_CODE}) AS cash_benefit,
      (SELECT array_agg(DISTINCT employee_number) FROM refused WHERE awaiting IS NULL AND code = ${VEHICLE_CODE}) AS vehicle_benefit,
      (SELECT jsonb_agg(DISTINCT jsonb_build_object('employee', employee_number, 'component', name, 'runs', awaiting, 'calculated', calculated)) FROM refused WHERE awaiting IS NOT NULL) AS awaiting,
      -- Employees whose old frequency's final runs paid such a row in days of this run: by number, the last day they paid, when
      -- they cover every day up to it (else ending the row there would not take it off this run: paidAtOldFrequencySql).
      (SELECT jsonb_object_agg(x.employee_number, x.paid_to) FROM (
        SELECT p.employee_number, to_char(max(h.period_end), 'YYYY-MM-DD') AS paid_to
          FROM people p JOIN payroll_employees e ON e.id = p.id AND e.company_id = ${companyId}::uuid
          JOIN payroll_run_lines l ON l.employee_id = p.id
          JOIN payroll_run_headers h ON h.id = l.run_id AND h.company_id = ${companyId}::uuid
         WHERE h.run_kind = 'regular' AND h.pay_frequency <> e.pay_frequency AND h.period_end >= ${window.from}::date AND ${sql.unsafe(payRunFinalSql('h'))}
           AND EXISTS (SELECT 1 FROM held k WHERE k.id = p.id AND k.code ~ '^38[0-9]{2}$'
             AND l.component_breakdown @> jsonb_build_array(jsonb_build_object('componentId', k.component_id::text)))
         GROUP BY p.employee_number
        HAVING range_agg(daterange(h.period_start, h.period_end, '[]')) @> daterange(${window.from}::date, max(h.period_end), '[]')) x) AS paid_to,
      (SELECT array_agg(DISTINCT p.employee_number) FROM people p JOIN payroll_loans pl
          ON pl.employee_id = p.id AND pl.company_id = ${companyId}::uuid AND pl.status = 'active') AS loans
  `) as DbRow[];
  return rows[0] ?? {};
}

/** Every refusal of a loan term for a weekly or fortnightly employee says this (Hein ruling C, wave 7 FW2). */
export const LOANS_NOT_SUPPORTED = "loans aren't supported for weekly or fortnightly pay yet";
/** Every refusal of a hand-entered 38xx outside NON_CASH_WHEN_ASSIGNED says this (wave 7 FW2). */
export const CASH_BENEFIT_NOT_SUPPORTED = "would be paid out as cash, so it can't be given on weekly or fortnightly pay yet";

/** `calculated`: the run judged already pays the employee and was never approved, so it can be cancelled. */
export interface AwaitingRow { employee: string; component: string; runs: DbRow[]; calculated?: boolean }
export const awaitingRows = (terms: DbRow): AwaitingRow[] => (Array.isArray(terms.awaiting) ? terms.awaiting as AwaitingRow[] : []);
/** 'Meals was paid by the monthly run for 2026-02 until that run was reopened'. */
export const awaitingWords = ({ component, runs }: AwaitingRow): string => {
  const many = runs.length > 1;
  return `${component} was paid by the ${String(runs[0]!.pay_frequency)} run${many ? 's' : ''} for ${runs.map(runPeriodLabel).join(' and ')} until ${many ? 'those runs were' : 'that run was'} reopened`;
};

/**
 * What calculate and approval say of such a row: how to get both runs approved. A run is approved, and pays, only employees at its
 * own frequency (payrollRunKindGuard, listPayrollRunEmployees), and an employee on a calculated run cannot change frequency
 * (payrollFrequencyChange), so that run is cancelled first.
 */
function awaitingReason(a: AwaitingRow): RunKindReason {
  return { clause: 'frequency_terms', detail: `employee ${a.employee}'s ${awaitingWords(a)}: ${a.calculated ? 'cancel this run, ' : ''}`
    + `change the employee back to ${String(a.runs[0]!.pay_frequency)} pay, approve ${a.runs.length > 1 ? 'those runs' : 'that run'} again, `
    + `then change the pay frequency once more and ${a.calculated ? 'create and calculate this run again' : 'calculate this run'}` };
}

/**
 * At approval (runLinesRefusal): a row this weekly or fortnightly run's line left out as already paid (`assignments` on the
 * line's COMPONENT_..._AT_OLD_FREQUENCY result) must still be paid by the final runs at the old frequency (paidAtOldFrequencySql,
 * the rule it was left out by), else nobody pays it. A run that paid it is reopened: the steps, since approved now, the employee
 * could not go back to the old frequency, nor that run be approved with them on it. Otherwise (that run was calculated again
 * without them): recalculate, which pays the row for this run's own days. Not for a run approved before: it cannot be cancelled.
 */
export async function leftOutRowsRefusal(
  companyId: string, runId: string, frequency: string, periodStart: string,
): Promise<{ code: string; detail: string } | null> {
  if (frequency !== 'weekly' && frequency !== 'fortnightly') return null;
  const rows = (await sql`
    SELECT x.* FROM (
      SELECT DISTINCT pe.employee_number AS employee, pc.name AS component, ${sql.unsafe(reopenedOldRunsSql(periodStart, `'${frequency}'`))} AS runs, TRUE AS calculated,
             ${sql.unsafe(paidAtOldFrequencySql(periodStart, `'${frequency}'`))} AS still_paid
        FROM payroll_run_headers h
        JOIN payroll_run_lines l ON l.run_id = h.id
        JOIN payroll_employees pe ON pe.id = l.employee_id AND pe.company_id = h.company_id
        CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(l.validation_results) = 'array' THEN l.validation_results ELSE '[]'::jsonb END) v
        CROSS JOIN LATERAL jsonb_array_elements_text(COALESCE(v->'assignments', '[]'::jsonb)) left_out
        JOIN payroll_employee_components pec ON pec.id::text = left_out AND pec.employee_id = l.employee_id
        JOIN payroll_components pc ON pc.id = pec.component_id AND pc.company_id = h.company_id
       WHERE h.id = ${runId}::uuid AND h.company_id = ${companyId}::uuid AND NOT ${everApprovedSql()}) x
     WHERE NOT x.still_paid
     ORDER BY x.employee, x.component
  `) as DbRow[];
  if (rows.length === 0) return null;
  const reopened = rows.filter((r) => r.runs != null) as unknown as AwaitingRow[];
  if (reopened.length > 0) return { code: 'old_frequency_run_reopened', detail: `Refused: ${reopened.map((r) => awaitingReason(r).detail).join('; ')}.` };
  return { code: 'left_out_row_not_paid', detail: `This run left out ${rows.map((r) => `${String(r.employee)}'s ${String(r.component)}`).join(', ')} because a run at the old pay frequency `
    + 'had paid it, and no approved run pays it to its last day any more. Recalculate this run, then approve it.' };
}

export function termsReasons(row: DbRow, periodStart: string): RunKindReason[] {
  const reasons: RunKindReason[] = [];
  const say = (what: string, v: unknown) => {
    if (names(v)) reasons.push({ clause: 'frequency_terms', detail: `employees ${names(v)} have ${what}, and ${LOANS_NOT_SUPPORTED}` });
  };
  say('a 3801 low-interest loan benefit component', row.loan_benefit);
  say('an active loan', row.loans);
  reasons.push(...awaitingRows(row).map(awaitingReason));
  const paidTo = (row.paid_to ?? {}) as Record<string, string>;
  if (names(row.cash_benefit)) {
    reasons.push({ clause: 'frequency_terms', detail: `employees ${names(row.cash_benefit)} have a hand-entered fringe benefit (a 38xx code) that `
      + `${CASH_BENEFIT_NOT_SUPPORTED}: end it before this pay period starts on ${formatDay(periodStart)}`
      // Their old frequency already paid the period's first days: that day is the one a row it paid can end on.
      + (row.cash_benefit as unknown[]).map(String).filter((n) => paidTo[n]).map((n) => ` (${n}: on ${formatDay(paidTo[n]!)}, the last day already paid)`).join('')
      + (names(row.vehicle_benefit) ? `, and record the company vehicle (${VEHICLE_CODE}) of ${names(row.vehicle_benefit)} on the employee profile` : '') });
  }
  return reasons;
}

export const FRINGE_BENEFIT_PAID_AS_CASH = 'FRINGE_BENEFIT_PAID_AS_CASH';

const cashFringe = (components: readonly EmployeeComponent[]): EmployeeComponent[] =>
  components.filter((c) => c.isNonCash !== true && isCashFringeEarning(normaliseSarsCode(c.component.sarsSourceCode) ?? '', c.component.componentType));

/**
 * A reopened run keeps a hand-entered 38xx only at the amount its line had when it was approved (coordinator
 * ruling, review round 2): the reasons for `employeeNumber`'s, comparing what this run would now pay with the stored line.
 * Judged on the rows as read, a share of the period included, before anything is written.
 */
export async function paidAsCashMoved(
  companyId: string, runId: string, employee: { id: string; employeeNumber: string }, components: readonly EmployeeComponent[],
): Promise<RunKindReason[]> {
  const cash = cashFringe(components);
  const employeeId = employee.id;
  if (cash.length === 0) return [];
  const stored = (await sql`
    SELECT i->>'componentId' AS component_id, sum((i->>'amount')::numeric)::float8 AS amount
      FROM payroll_run_lines l JOIN payroll_run_headers h ON h.id = l.run_id AND h.company_id = ${companyId}::uuid,
           jsonb_array_elements(CASE WHEN jsonb_typeof(l.component_breakdown) = 'array' THEN l.component_breakdown ELSE '[]'::jsonb END) i
     WHERE h.id = ${runId}::uuid AND l.employee_id = ${employeeId}::uuid
     GROUP BY 1
  `) as DbRow[];
  return [...new Set(cash.map((c) => c.component.id))].flatMap((id) => {
    const now = cash.filter((c) => c.component.id === id).reduce((sum, c) => sum + c.amount, 0);
    const before = Number(stored.find((r) => String(r.component_id) === id)?.amount ?? 0);
    if (Math.abs(now - before) < 0.005) return [];
    return [{ clause: 'frequency_terms' as const, detail: `employee ${employee.employeeNumber} has ${cash.find((c) => c.component.id === id)!.component.name}, `
      + `a hand-entered fringe benefit (a 38xx code) this run paid as cash at ${formatMoney(before)} when it was approved and would now pay at ${formatMoney(now)}. `
      + 'It can only be paid again at the same amount: put the amount back, or end it before this pay period starts' }];
  });
}

/** On a weekly or fortnightly line that keeps a hand-entered 38xx: only a reopened run whose approved line carried it does (paid_before). */
export function paidAsCashWarnings(components: readonly EmployeeComponent[]): ValidationResult[] {
  return cashFringe(components).map((c) => ({
    code: FRINGE_BENEFIT_PAID_AS_CASH, severity: 'warning',
    message: `${c.component.name} (code ${c.component.sarsSourceCode}) is a fringe benefit, but it was paid as cash when this run was approved, so it is `
      + 'paid as cash again here. New weekly and fortnightly runs refuse it: end it for later periods, and correct the cash already paid.',
  }));
}
