/**
 * The pay-run grid's public holiday work (payrollHolidayPay; the write is payrollRunHolidayInput): the run period's public
 * holidays, the salaried employees on the run with what a preview needs, and the rows captured. It is captured on MONTHLY
 * runs only; rows already stored are listed whatever has become of the terms they were captured under, so they can be removed.
 */
import { sql } from '@/lib/neon';
import type { DbRow, TxSql } from '@/lib/neon';
import { fmtDate } from '@/lib/fmtDate';
import { formatDisplayDate } from '@/utils/dateFormat';
import { getEmployeeComponents } from './payrollComponentService';
import { publicHolidaysBetween, type HolidayWork } from './payrollHolidayPay';
import { bceaThresholdAt, exactHourlyRate, PERIODS_A_YEAR, regularAnnualEarnings } from './payrollRunInputUnits';
import { normaliseSarsCode } from './payeAnnualPayment';
import { isBasicSalary, standInProblem } from './payrollBasicStandIn';
import { hoursComponentOf } from './payrollRunHoursRead';
import { monthBounds, type RunPeriod } from './payrollRunPeriodInputsRead';
import { payrollRunReadDate } from './payrollRunReadDate';
import type { PayrollEmployee } from './payrollTypes';

export interface RunHolidayEmployee {
  employeeId: string;
  /** Their salary's ordinary hourly rate on each holiday of the period, unrounded; null: it cannot be told. */
  hourlyRates: Record<string, number | null>;
  /** Their ordinary hours a day; null: not recorded, so nothing can be captured. */
  dayHours: number | null;
  startDate: string;
  endDate: string | null;
  /** Their regular earnings a year pass the BCEA s6(3) threshold: s18(3) does not apply. */
  aboveThreshold: boolean;
}
export interface RunHolidayRow extends HolidayWork { employeeId: string; employeeName: string; hoursOnTop: number; amount: number }
export interface RunHolidayInputs {
  /** Whether holiday work can be captured on this run: monthly runs only. */
  offered: boolean;
  /** The overtime (3607) earning holiday work is recorded on; null: none or several. */
  componentId: string | null;
  /** The public holidays inside the run's period. */
  dates: string[];
  employees: RunHolidayEmployee[];
  rows: RunHolidayRow[];
}

/** A fixed salary: the pay basis that already holds the holiday's ordinary day, at any pay frequency. */
export const isSalaried = (e: Pick<PayrollEmployee, 'payBasis'>): boolean => e.payBasis === 'monthly';

/**
 * A run's own holiday rows: the LIVE ones (not cancelled, not replaced) dated in its window, which is what it reads. With
 * `date` (the write): whatever row of those employees holds that holiday, live or not and wherever it sits; `live` says
 * which, `in_run` whether it is this run's, `on_key` whether it sits on the run's row key.
 */
export async function holidayRows(db: TxSql, companyId: string, period: RunPeriod, employeeIds: string[] | null, date: string | null = null): Promise<DbRow[]> {
  const key = monthBounds(period);
  return (await db`
    SELECT pec.id, pec.employee_id, pec.quantity, pec.amount, pec.holiday_date, pec.holiday_hours_worked, pec.holiday_day_hours, pec.holiday_ordinary_day,
           pec.effective_from, pec.effective_to, pec.is_recurring, pec.superseded_at, e.first_name, e.last_name,
           (pec.effective_to IS NULL OR pec.effective_to >= pec.effective_from) AS live,
           (pec.effective_from >= ${key.from}::date AND pec.effective_from <= ${key.to}::date) AS in_run,
           (pec.effective_from = ${key.from}::date AND pec.effective_to = ${key.to}::date AND pec.is_recurring = FALSE) AS on_key
      FROM payroll_employees e
      JOIN payroll_employee_components pec ON pec.employee_id = e.id
     WHERE e.company_id = ${companyId}::uuid AND (${employeeIds}::uuid[] IS NULL OR pec.employee_id = ANY(${employeeIds}::uuid[])) AND pec.superseded_at IS NULL
       AND (pec.holiday_date = ${date}::date OR (${date}::date IS NULL AND pec.holiday_date IS NOT NULL
         AND pec.effective_from >= ${key.from}::date AND pec.effective_from <= ${key.to}::date
         AND (pec.effective_to IS NULL OR pec.effective_to >= pec.effective_from)))
     ORDER BY pec.holiday_date, pec.employee_id
  `) as DbRow[];
}

/** `standIn`: the name of the earning priced on as the salary, where it is not called "Basic Salary". */
export type HolidayRate = { rate: number; standIn?: string } | { problem: string };

/** An earning cannot be renamed: the way out is one called "Basic Salary" with the salary moved to it. */
const SEVERAL_BASICS = 'this pay period has more than one 3601 earning of this employee and not exactly one called "Basic Salary". '
  + 'Put the salary under an earning called "Basic Salary" (create it if the company has none): end its present earning before this pay '
  + 'period, or use Cancel where it only starts in this period, and add the amount there.';

/**
 * The ordinary hourly rate of a salary on one day: the basic in force that day over the period's hours, unrounded. WHICH
 * earning is the basic is judged over every recurring one in force at any time in the run's period, so another 3601 earning
 * (a shift allowance) never stands in for a salary that has ended or not yet started. `problem` says why none can be told.
 */
export async function holidayRateOn(companyId: string, employee: PayrollEmployee, period: RunPeriod, date: string): Promise<HolidayRate> {
  const { from, to } = monthBounds(period);
  const inPeriod = (await sql`
    SELECT DISTINCT pc.id, pc.name, pc.sars_source_code AS "sarsSourceCode", pc.component_type AS "componentType"
      FROM payroll_employee_components pec
      JOIN payroll_components pc ON pc.id = pec.component_id AND pc.is_active = TRUE
      JOIN payroll_employees e ON e.id = pec.employee_id AND e.company_id = ${companyId}::uuid
     WHERE pec.employee_id = ${employee.id}::uuid AND pec.is_recurring IS NOT FALSE AND pec.effective_from <= ${to}::date
       AND (pec.effective_to IS NULL OR (pec.effective_to >= ${from}::date AND pec.effective_to >= pec.effective_from))
  `) as Array<{ id: string; name: string; sarsSourceCode: string; componentType: string }>;
  const basics = inPeriod.filter((r) => r.componentType === 'earning' && normaliseSarsCode(r.sarsSourceCode) === '3601');
  if (basics.length === 0) return { problem: 'the employee has no Basic Salary (3601) in this pay period.' };
  const found = hoursComponentOf(basics);
  if (!('component' in found)) return { problem: SEVERAL_BASICS };
  const standIn = await standInProblem(companyId, employee.id, found.component.name, to);
  if (standIn) return { problem: standIn };
  const held = (await getEmployeeComponents(employee.id, companyId, date, date))
    .filter((c) => c.isRecurring !== false && c.component.id === found.component.id);
  if (held.length === 0) {
    return { problem: `${found.component.name} is not in force on ${formatDisplayDate(date)}; enter the salary as Basic Salary, or correct its dates.` };
  }
  const rate = exactHourlyRate(employee, held.reduce((t, c) => t + c.amount, 0));
  if (rate == null) return { problem: 'set the employee\'s hours a week and a Basic Salary amount on the employee page.' };
  return isBasicSalary(found.component.name) ? { rate } : { rate, standIn: found.component.name };
}

export async function readRunHoliday(
  companyId: string, period: RunPeriod, frequency: string, employees: PayrollEmployee[], componentId: string | null,
): Promise<RunHolidayInputs> {
  const { from, to } = monthBounds(period);
  const dates = publicHolidaysBetween(from, to);
  const offered = frequency === 'monthly';
  const salaried = offered && dates.length > 0 ? employees.filter(isSalaried) : [];
  const threshold = bceaThresholdAt(to);
  const out: RunHolidayEmployee[] = [];
  // One after another: under withAuth these share the request's one connection.
  for (const e of salaried) {
    const recurring = (await getEmployeeComponents(e.id, companyId, payrollRunReadDate(period), period.start)).filter((c) => c.isRecurring !== false);
    const hourlyRates: Record<string, number | null> = {};
    for (const date of dates) {
      const priced = await holidayRateOn(companyId, e, period, date);
      hourlyRates[date] = 'rate' in priced ? priced.rate : null;
    }
    out.push({
      employeeId: e.id,
      hourlyRates,
      dayHours: e.hoursPerDay != null && Number(e.hoursPerDay) > 0 ? Number(e.hoursPerDay) : null,
      startDate: fmtDate(e.startDate),
      endDate: e.endDate ? fmtDate(e.endDate) : null,
      aboveThreshold: threshold != null && regularAnnualEarnings(recurring, PERIODS_A_YEAR[e.payFrequency] ?? 12) > threshold,
    });
  }
  // A monthly run lists every row of its month, whether or not the employee is on it, so none is paid or dropped unseen.
  const rows = (await holidayRows(sql, companyId, period, offered ? null : employees.map((e) => e.id))).map((r) => ({
    employeeId: String(r.employee_id), employeeName: `${String(r.first_name)} ${String(r.last_name)}`,
    date: fmtDate(r.holiday_date as Date | string), hoursWorked: Number(r.holiday_hours_worked),
    dayHours: Number(r.holiday_day_hours), ordinaryDay: r.holiday_ordinary_day === true, hoursOnTop: Number(r.quantity), amount: Number(r.amount),
  }));
  return { offered, componentId, dates, employees: out, rows };
}
