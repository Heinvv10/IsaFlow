/**
 * A weekly or fortnightly run pays a once-off only when its date falls in the run's days (payrollComponentService), so
 * each once-off has one run. Two things follow: a writer refuses a once-off that no run can pay, and a once-off that an
 * approved run's line already holds is not paid by a second run.
 */
import { sql, type DbRow, type TxSql } from '@/lib/neon';
import { ONCE_OFF_MARKER_VERSION, ONCE_OFF_ONE_RUN_VERSION } from './payrollCalculationVersion';
import { EmployeeComponentRefused } from './payrollEmployeeComponentRefused';
import { dateColumnOf } from './payrollFrequency';
import { formatDay, formatDayRange, periodsAround, type PeriodFrequency } from './payrollPayWeek';
import { readPayWeekSettings } from './payrollPayWeekSettings';
import { paidNote, type PaidPeriod } from './payrollComponentPaidMonths';

/**
 * Of these once-off assignments, those on the line of an approved or paid run of a later period, costed before
 * ONCE_OFF_ONE_RUN_VERSION. A reopened run does not count: it is recalculated under the rule.
 */
export async function onceOffsPaidByAnEarlierRule(companyId: string, employeeId: string, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = (await sql`
    SELECT DISTINCT pec.id
      FROM payroll_employee_components pec
      JOIN payroll_run_headers h ON h.company_id = ${companyId}::uuid
       AND h.pay_frequency <> 'monthly' AND h.status IN ('approved', 'paid') AND h.calculation_version < ${ONCE_OFF_ONE_RUN_VERSION}
       AND h.period_start > pec.effective_from AND (pec.effective_to IS NULL OR h.period_end <= pec.effective_to)
       AND h.calculated_at >= pec.created_at
      JOIN payroll_run_lines l ON l.run_id = h.id AND l.employee_id = pec.employee_id
     WHERE pec.id = ANY(${ids}::uuid[]) AND pec.employee_id = ${employeeId}::uuid
       AND EXISTS (SELECT 1 FROM jsonb_array_elements(l.component_breakdown) item
                    WHERE item->>'componentId' = pec.component_id::text AND (item->>'amount')::numeric = pec.amount
                      AND (item->>'onceOff' = 'true' OR h.calculation_version < ${ONCE_OFF_MARKER_VERSION}))
  `) as DbRow[];
  return new Set(rows.map((r) => String(r.id)));
}

export interface PeriodEmployee { frequency: PeriodFrequency; startDate: string | null }

/** The employee as a weekly or fortnightly one, or null (monthly, or not this company's). */
export async function periodEmployeeOf(db: TxSql, companyId: string, employeeId: string): Promise<PeriodEmployee | null> {
  const row = ((await db`
    SELECT pay_frequency, start_date FROM payroll_employees WHERE id = ${employeeId}::uuid AND company_id = ${companyId}::uuid
  `) as DbRow[])[0];
  const frequency = row?.pay_frequency;
  if (frequency !== 'weekly' && frequency !== 'fortnightly') return null;
  return { frequency, startDate: dateColumnOf(row!.start_date) };
}

/**
 * Refuses a once-off dated `from` that no run of the employee's frequency would pay: its run is paid; it has no run
 * and a later one is paid; or its period ends before the employee starts. `before`: the date it has now (Edit dates);
 * a move inside one period changes nothing here.
 */
export async function refuseOnceOffNoRunPays(
  db: TxSql, companyId: string, employee: PeriodEmployee, from: string, before: string | null, paid: PaidPeriod[],
): Promise<void> {
  const { frequency } = employee;
  const run = ((await db`
    SELECT period_start, period_end FROM payroll_run_headers
     WHERE company_id = ${companyId}::uuid AND pay_frequency = ${frequency} AND run_kind = 'regular' AND status <> 'cancelled'
       AND ${from}::date BETWEEN period_start AND period_end
  `) as DbRow[])[0];
  let start = run ? dateColumnOf(run.period_start) : null;
  let end = run ? dateColumnOf(run.period_end) : null;
  if (!run) {
    // No run yet: the pay week's period. A fortnight with no first date set has no period and no runs.
    const period = periodsAround(frequency, await readPayWeekSettings(companyId, db), from, 0, 0)[0];
    start = period?.periodStart ?? null;
    end = period?.periodEnd ?? null;
  }
  if (!start || !end || (before !== null && before >= start && before <= end)) return;
  const unit = frequency === 'weekly' ? 'week' : 'fortnight';
  const days = formatDayRange(start, end);
  const own = paid.find((p) => p.frequency === frequency && p.runStart! <= from && from <= p.runEnd!);
  if (own) {
    throw new EmployeeComponentRefused(`The ${frequency} run for ${days} is already paid ${paidNote(own)}: `
      + `a once-off dated in it would never be paid. Date it in a ${unit} that is not paid.`);
  }
  if (!run && paid.some((p) => p.frequency === frequency && p.runStart! > from)) {
    throw new EmployeeComponentRefused(`There is no ${frequency} run for ${days} and a later one is already paid. `
      + `Date the once-off in a ${unit} that is not paid, or create that ${unit}'s run first.`);
  }
  if (employee.startDate && end < employee.startDate) {
    throw new EmployeeComponentRefused(`The employee starts on ${formatDay(employee.startDate)}, after the ${unit} of ${days}: `
      + 'no run would pay this once-off. Date it from the start date.');
  }
}
