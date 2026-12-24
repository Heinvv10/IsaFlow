/**
 * The ONE way of telling what a salary's basic was on a day of a pay period, for public holiday work (payrollRunHolidayRead)
 * and overtime (payrollOvertimeBasis) alike. WHICH earning is the basic is judged over every recurring one in force at any
 * time in the period (hoursComponentOf: the only 3601, else the one named "Basic Salary"), so another 3601 earning (a shift
 * allowance) never stands in for a salary that has ended or not yet started. Its amount is then read day by day.
 */
import { sql } from '@/lib/neon';
import { fmtDate } from '@/lib/fmtDate';
import { addDaysIso } from '@/lib/saPublicHolidays';
import { formatDisplayDate } from '@/utils/dateFormat';
import { normaliseSarsCode } from './payeAnnualPayment';
import { standInProblem } from './payrollBasicStandIn';
import { getEmployeeComponents } from './payrollComponentService';
import { hoursComponentOf } from './payrollRunHoursRead';
import { monthBounds, type RunPeriod } from './payrollRunPeriodInputsRead';

/** Consecutive days of one basic. `cents` null: the basic earning is not in force on them. */
export interface BasicStretch { from: string; to: string; cents: number | null }
/** `candidates`: set when a basic exists but cannot be told apart: the days each of those earnings' rows covers. */
export type PeriodBasic = { name: string; stretches: BasicStretch[] } | { problem: string; candidates?: Array<{ from: string; to: string | null }> };

export const notInForce = (name: string, date: string) =>
  `${name} is not in force on ${formatDisplayDate(date)}; enter the salary as Basic Salary, or correct its dates.`;

/** An earning cannot be renamed: the way out is one called "Basic Salary" with the salary moved to it. */
const SEVERAL_BASICS = 'this pay period has more than one 3601 earning of this employee and not exactly one called "Basic Salary". '
  + 'Put the salary under an earning called "Basic Salary" (create it if the company has none): end its present earning and add the amount there.';

interface Held { id: string; name: string; sarsSourceCode: string; componentType: string; effectiveFrom: Date | string; effectiveTo: Date | string | null }

/** The period cut where the basic starts, ends or changes; together the stretches cover every day of it, in order. */
export async function periodBasicOf(companyId: string, employeeId: string, period: RunPeriod): Promise<PeriodBasic> {
  const { from, to } = monthBounds(period);
  const rows = (await sql`
    SELECT pc.id, pc.name, pc.sars_source_code AS "sarsSourceCode", pc.component_type AS "componentType",
           pec.effective_from AS "effectiveFrom", pec.effective_to AS "effectiveTo"
      FROM payroll_employee_components pec
      JOIN payroll_components pc ON pc.id = pec.component_id AND pc.is_active = TRUE
      JOIN payroll_employees e ON e.id = pec.employee_id AND e.company_id = ${companyId}::uuid
     WHERE pec.employee_id = ${employeeId}::uuid AND pec.is_recurring IS NOT FALSE AND pec.effective_from <= ${to}::date
       AND (pec.effective_to IS NULL OR (pec.effective_to >= ${from}::date AND pec.effective_to >= pec.effective_from))
  `) as Held[];
  const basics = rows.filter((r) => r.componentType === 'earning' && normaliseSarsCode(r.sarsSourceCode) === '3601');
  if (basics.length === 0) return { problem: 'the employee has no Basic Salary (3601) in this pay period.' };
  const found = hoursComponentOf([...new Map(basics.map((r) => [r.id, r])).values()]);
  if (!('component' in found)) {
    return {
      problem: SEVERAL_BASICS,
      candidates: basics.map((r) => ({ from: fmtDate(r.effectiveFrom), to: r.effectiveTo ? fmtDate(r.effectiveTo) : null })),
    };
  }
  const standIn = await standInProblem(companyId, employeeId, found.component.name, to);
  if (standIn) return { problem: standIn };
  // Only a day a row starts, or the day after one ends, can change the amount.
  const starts = new Set([from]);
  for (const r of rows) {
    if (r.id !== found.component.id) continue;
    for (const day of [fmtDate(r.effectiveFrom), r.effectiveTo ? addDaysIso(fmtDate(r.effectiveTo), 1) : from]) {
      if (day > from && day <= to) starts.add(day);
    }
  }
  const cuts = [...starts].sort();
  const stretches: BasicStretch[] = [];
  // One after another: under withAuth these share the request's one connection.
  for (const [i, start] of cuts.entries()) {
    const held = (await getEmployeeComponents(employeeId, companyId, start, start))
      .filter((c) => c.isRecurring !== false && c.component.id === found.component.id);
    const cents = held.length === 0 ? null : Math.round(held.reduce((t, c) => t + c.amount, 0) * 100);
    const end = i + 1 < cuts.length ? addDaysIso(cuts[i + 1]!, -1) : to;
    const last = stretches[stretches.length - 1];
    if (last && last.cents === cents) last.to = end;
    else stretches.push({ from: start, to: end, cents });
  }
  return { name: found.component.name, stretches };
}
