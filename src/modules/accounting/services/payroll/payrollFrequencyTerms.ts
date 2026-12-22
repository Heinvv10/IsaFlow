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
import { anyRunRowSql, weeklyRunRowSql } from './payrollRunRowsSql';
import { normaliseSarsCode } from './payeAnnualPayment';
import type { EmployeeComponent, ValidationResult } from './payrollTypes';

/** The low-interest loan benefit (3801): costed with loans, on monthly rules only until a per-pay-period loan schedule (wave 8). */
export const LOAN_BENEFIT_CODE = '3801';

export const names = (v: unknown): string => (Array.isArray(v) ? v.map(String).join(', ') : '');

/** The rows judged: those the run for [from, readDate] reads (`runId`: that run, when it exists), or those any run at `to` starting on or after `from` can. */
export type TermsWindow = { from: string; readDate: string; runId?: string } | { from: string; to: 'weekly' | 'fortnightly' };

/** Whether a hand-assigned component is a fringe benefit the engine would pay out as cash (unsupportedTerms.cash_benefit, the same rule). */
export const isCashFringeEarning = (code: string, componentType: string): boolean =>
  componentType === 'earning' && /^38\d\d$/.test(code) && !NON_CASH_WHEN_ASSIGNED.includes(code);

/**
 * The employees (of `employeeIds`, this company's) with terms a weekly or fortnightly run cannot cost, in the window:
 * by kind, their employee numbers. Also the pay-frequency writer's terms check (wave 6 FQd, coordinator ruling: the
 * writer refuses exactly what calculate refuses). The rows are the run's own (payrollRunRowsSql, its readers' predicate).
 */
export async function unsupportedTerms(companyId: string, employeeIds: string[], window: TermsWindow): Promise<DbRow> {
  const read = 'readDate' in window ? weeklyRunRowSql(window.from, window.readDate) : anyRunRowSql(window.from, window.to);
  const runId = 'readDate' in window ? window.runId ?? null : null;
  const rows = (await sql`
    WITH people AS (
      SELECT e.id, e.employee_number FROM payroll_employees e
       WHERE e.company_id = ${companyId}::uuid AND e.id = ANY(${employeeIds}::uuid[])
    ), held AS (
      SELECT p.id, p.employee_number, pc.id AS component_id, pc.component_type, regexp_replace(pc.sars_source_code, '\\s', '', 'g') AS code,
             -- A run approved before (engine 23 and older paid such a row as cash) and reopened: the line that paid the row pays it
             -- again at the same amount (paidAsCashMoved), so it can be corrected without touching later months; the line warns.
             EXISTS (
               SELECT 1 FROM payroll_run_headers h JOIN payroll_run_lines l ON l.run_id = h.id,
                      jsonb_array_elements(CASE WHEN jsonb_typeof(l.component_breakdown) = 'array' THEN l.component_breakdown ELSE '[]'::jsonb END) i
                WHERE h.id = ${runId}::uuid AND h.company_id = ${companyId}::uuid AND ${everApprovedSql()} AND l.employee_id = p.id
                  AND i->>'componentId' = pc.id::text AND i->'isNonCash' IS DISTINCT FROM 'true'::jsonb
             ) AS paid_before
        FROM people p
        JOIN payroll_employees pe ON pe.id = p.id AND pe.company_id = ${companyId}::uuid
        JOIN payroll_employee_components pec ON pec.employee_id = p.id
        JOIN payroll_components pc ON pc.id = pec.component_id AND pc.company_id = ${companyId}::uuid
       WHERE ${sql.unsafe(read)}
    )
    SELECT
      -- FW1 lifted the fringe clause, FW2 the directives clause; a 3801 component is the loan benefit, refused with loans.
      (SELECT array_agg(DISTINCT employee_number) FROM held WHERE code = '3801') AS loan_benefit,
      -- FW2: a 38xx earning the engine does not mark non-cash would be paid out as cash (isCashFringeEarning, the same rule).
      (SELECT array_agg(DISTINCT employee_number) FROM held
        WHERE NOT paid_before AND component_type = 'earning' AND code ~ '^38[0-9]{2}$' AND code <> ALL(${[LOAN_BENEFIT_CODE, ...NON_CASH_WHEN_ASSIGNED]}::text[])
      ) AS cash_benefit,
      (SELECT array_agg(DISTINCT employee_number) FROM held WHERE NOT paid_before AND component_type = 'earning' AND code = ${VEHICLE_CODE}) AS vehicle_benefit,
      -- Employees whose old frequency's final run paid such a row in days of this run: by number, the last day it paid.
      (SELECT jsonb_object_agg(x.employee_number, x.paid_to) FROM (
        SELECT p.employee_number, to_char(max(h.period_end), 'YYYY-MM-DD') AS paid_to
          FROM people p JOIN payroll_employees e ON e.id = p.id AND e.company_id = ${companyId}::uuid
          JOIN payroll_run_lines l ON l.employee_id = p.id
          JOIN payroll_run_headers h ON h.id = l.run_id AND h.company_id = ${companyId}::uuid
         WHERE h.run_kind = 'regular' AND h.pay_frequency <> e.pay_frequency AND h.period_end >= ${window.from}::date AND ${sql.unsafe(payRunFinalSql('h'))}
           AND EXISTS (SELECT 1 FROM held k WHERE k.id = p.id AND k.code ~ '^38[0-9]{2}$'
             AND l.component_breakdown @> jsonb_build_array(jsonb_build_object('componentId', k.component_id::text)))
         GROUP BY p.employee_number) x) AS paid_to,
      (SELECT array_agg(DISTINCT p.employee_number) FROM people p JOIN payroll_loans pl
          ON pl.employee_id = p.id AND pl.company_id = ${companyId}::uuid AND pl.status = 'active') AS loans
  `) as DbRow[];
  return rows[0] ?? {};
}

/** Every refusal of a loan term for a weekly or fortnightly employee says this (Hein ruling C, wave 7 FW2). */
export const LOANS_NOT_SUPPORTED = "loans aren't supported for weekly or fortnightly pay yet";
/** Every refusal of a hand-entered 38xx the engine would pay out as cash says this (wave 7 FW2). */
export const CASH_BENEFIT_NOT_SUPPORTED = "would be paid out as cash, so it can't be given on weekly or fortnightly pay yet";

export function termsReasons(row: DbRow, periodStart: string): RunKindReason[] {
  const reasons: RunKindReason[] = [];
  const say = (what: string, v: unknown) => {
    if (names(v)) reasons.push({ clause: 'frequency_terms', detail: `employees ${names(v)} have ${what}, and ${LOANS_NOT_SUPPORTED}` });
  };
  say('a 3801 low-interest loan benefit component', row.loan_benefit);
  say('an active loan', row.loans);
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
 * A reopened run repeats a hand-entered 38xx as cash only at the amount its line paid when it was approved (coordinator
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

/** On a weekly or fortnightly line that still pays a hand-entered 38xx as cash: only a run approved before with it does (paid_before). */
export function paidAsCashWarnings(components: readonly EmployeeComponent[]): ValidationResult[] {
  return cashFringe(components).map((c) => ({
    code: FRINGE_BENEFIT_PAID_AS_CASH, severity: 'warning',
    message: `${c.component.name} (code ${c.component.sarsSourceCode}) is a fringe benefit, but it was paid as cash when this run was approved, so it is `
      + 'paid as cash again here. New weekly and fortnightly runs refuse it: end it for later periods, and correct the cash already paid.',
  }));
}
