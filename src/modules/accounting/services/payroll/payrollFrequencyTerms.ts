/**
 * The terms a weekly or fortnightly run cannot cost, and what the refusal says (wave 6 FQc, wave 7 FW2; split from
 * payrollFrequencyGuard, file-size cap; its header states the rules).
 */
import { sql } from '@/lib/neon';
import type { DbRow } from '@/lib/neon';
import type { RunKindReason } from './payrollRunKindGuard';
import { NON_CASH_WHEN_ASSIGNED } from './employerContributions';
import { VEHICLE_CODE } from './fringeBenefits';
import { formatDay } from './payrollPayWeek';
import { anyRunRowSql, weeklyRunRowSql } from './payrollRunRowsSql';

/** The low-interest loan benefit (3801): costed with loans, on monthly rules only until a per-pay-period loan schedule (wave 8). */
export const LOAN_BENEFIT_CODE = '3801';

export const names = (v: unknown): string => (Array.isArray(v) ? v.map(String).join(', ') : '');

/** The rows judged: those a run for [from, readDate] reads, or (no readDate) those any run starting on or after `from` can. */
export interface TermsWindow { from: string; readDate?: string }

/**
 * The employees (of `employeeIds`, this company's) with terms a weekly or fortnightly run cannot cost, in the window:
 * by kind, their employee numbers. Also the pay-frequency writer's terms check (wave 6 FQd, coordinator ruling: the
 * writer refuses exactly what calculate refuses). The rows are the run's own (payrollRunRowsSql, its readers' predicate).
 */
export async function unsupportedTerms(companyId: string, employeeIds: string[], window: TermsWindow): Promise<DbRow> {
  const read = window.readDate ? weeklyRunRowSql(window.from, window.readDate) : anyRunRowSql(window.from);
  const rows = (await sql`
    WITH people AS (
      SELECT e.id, e.employee_number FROM payroll_employees e
       WHERE e.company_id = ${companyId}::uuid AND e.id = ANY(${employeeIds}::uuid[])
    ), held AS (
      SELECT p.employee_number, pc.component_type, regexp_replace(pc.sars_source_code, '\\s', '', 'g') AS code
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
        WHERE component_type = 'earning' AND code ~ '^38[0-9]{2}$' AND code <> ALL(${[LOAN_BENEFIT_CODE, ...NON_CASH_WHEN_ASSIGNED]}::text[])
      ) AS cash_benefit,
      (SELECT array_agg(DISTINCT employee_number) FROM held WHERE component_type = 'earning' AND code = ${VEHICLE_CODE}) AS vehicle_benefit,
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
  if (names(row.cash_benefit)) {
    reasons.push({ clause: 'frequency_terms', detail: `employees ${names(row.cash_benefit)} have a hand-entered fringe benefit (a 38xx code) that `
      + `${CASH_BENEFIT_NOT_SUPPORTED}: end it before this pay period starts on ${formatDay(periodStart)}`
      + (names(row.vehicle_benefit) ? `, and record the company vehicle (${VEHICLE_CODE}) of ${names(row.vehicle_benefit)} on the employee profile` : '') });
  }
  return reasons;
}
