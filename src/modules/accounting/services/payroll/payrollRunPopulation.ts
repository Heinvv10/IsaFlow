/**
 * A regular run's employees as calculatePayrollRun reads them: its own dates and pay frequency (a weekly or fortnightly
 * run, wave 6 FQc), else its calendar month. For the read-only views that must agree with calculate (the MCP dry run's
 * loan work and withheld loans; wave 7 FW2). Company-scoped.
 */
import { sql } from '@/lib/neon';
import type { DbRow } from '@/lib/neon';
import { listPayrollRunEmployees } from './payrollEmployeeService';
import { payFrequencyOf, runPeriodOf } from './payrollFrequency';
import type { PayrollEmployee } from './payrollTypes';

/** `fallback`: the period read when the run is not this company's (a monthly population, as before). */
export async function runPopulation(
  companyId: string, runId: string, fallback: { year: number; month: number },
): Promise<PayrollEmployee[]> {
  const row = ((await sql`
    SELECT period_year, period_month, pay_frequency, period_start, period_end
      FROM payroll_run_headers WHERE id = ${runId}::uuid AND company_id = ${companyId}::uuid
  `) as DbRow[])[0];
  if (!row) return listPayrollRunEmployees(companyId, fallback);
  return listPayrollRunEmployees(companyId, runPeriodOf(row), payFrequencyOf(row.pay_frequency));
}
