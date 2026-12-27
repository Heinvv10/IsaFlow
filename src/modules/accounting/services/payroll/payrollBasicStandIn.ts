/**
 * The only 3601 earning of a pay period is taken as the salary (hoursComponentOf), which is wrong where the salary ended before
 * the period and an allowance is what is left in it. An earning not called "Basic Salary" therefore never stands in for an
 * employee whose "Basic Salary" began by the period's end. One that only starts later says nothing about this period (the line
 * warns which earning was used). Only a recurring row that was not cancelled counts.
 */
import { sql } from '@/lib/neon';
import { normaliseSarsCode } from './payeAnnualPayment';

export const isBasicSalary = (name: string) => name.trim().toLowerCase() === 'basic salary';

/** Why `name`, the one 3601 earning of the period, is not taken as this employee's salary; null: it is. */
export async function standInProblem(companyId: string, employeeId: string, name: string, periodEnd: string): Promise<string | null> {
  if (isBasicSalary(name)) return null;
  const earnings = (await sql`
    SELECT DISTINCT pc.name, pc.sars_source_code AS "sarsSourceCode"
      FROM payroll_employee_components pec
      JOIN payroll_components pc ON pc.id = pec.component_id AND pc.component_type = 'earning'
      JOIN payroll_employees e ON e.id = pec.employee_id AND e.company_id = ${companyId}::uuid
     WHERE pec.employee_id = ${employeeId}::uuid AND pec.is_recurring IS NOT FALSE AND pec.effective_from <= ${periodEnd}::date
       AND (pec.effective_to IS NULL OR pec.effective_to >= pec.effective_from)
  `) as Array<{ name: string; sarsSourceCode: string }>;
  if (!earnings.some((r) => isBasicSalary(r.name) && normaliseSarsCode(r.sarsSourceCode) === '3601')) return null;
  return `${name} is not taken as the salary, because the employee has a "Basic Salary" at another time. On the employee page, put `
    + `this period's salary under "Basic Salary". If ${name} is that salary, end it before this pay period, or use Cancel where it only `
    + 'starts in this period, and add its amount there.';
}
