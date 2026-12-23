/**
 * The pay-run grid's public holiday work (payrollHolidayPay; the write is payrollRunHolidayInput): the run period's public
 * holidays, the salaried employees on the run with what a preview needs, and the rows captured. It is captured on MONTHLY
 * runs only; rows already stored are listed whatever has become of the terms they were captured under, so they can be removed.
 */
import { sql } from '@/lib/neon';
import type { DbRow, TxSql } from '@/lib/neon';
import { fmtDate } from '@/lib/fmtDate';
import { getEmployeeComponents } from './payrollComponentService';
import { publicHolidaysBetween, type HolidayWork } from './payrollHolidayPay';
import { bceaThresholdAt, exactHourlyRate, PERIODS_A_YEAR, regularAnnualEarnings } from './payrollRunInputUnits';
import { monthlyBasicOf } from './payrollRunUnitsRead';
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

/** The dates whose stored rows a run lists and may remove: its calendar month, and its own days where they reach past it. */
export function holidayListRange(period: RunPeriod): { from: string; to: string } {
  const run = monthBounds(period);
  const month = monthBounds({ year: period.year, month: period.month });
  return { from: run.from < month.from ? run.from : month.from, to: run.to > month.to ? run.to : month.to };
}

/**
 * The live holiday rows of the company's employees (all of them when `employeeIds` is null) dated from `from` to `to`, each
 * with whether it sits on the run's key.
 */
export async function holidayRows(db: TxSql, companyId: string, period: RunPeriod, employeeIds: string[] | null, from: string, to: string): Promise<DbRow[]> {
  const key = monthBounds(period);
  return (await db`
    SELECT pec.id, pec.employee_id, pec.quantity, pec.amount, pec.holiday_date, pec.holiday_hours_worked, pec.holiday_day_hours, pec.holiday_ordinary_day,
           pec.effective_from, pec.effective_to, pec.is_recurring, pec.superseded_at, e.first_name, e.last_name,
           (pec.effective_from = ${key.from}::date AND pec.effective_to = ${key.to}::date AND pec.is_recurring = FALSE) AS on_key
      FROM payroll_employee_components pec
      JOIN payroll_employees e ON e.id = pec.employee_id AND e.company_id = ${companyId}::uuid
     WHERE (${employeeIds}::uuid[] IS NULL OR pec.employee_id = ANY(${employeeIds}::uuid[])) AND pec.superseded_at IS NULL
       AND pec.holiday_date BETWEEN ${from}::date AND ${to}::date
     ORDER BY pec.holiday_date, pec.employee_id
  `) as DbRow[];
}

/** The ordinary hourly rate of a salary on one day: the basic in force that day over the period's hours, unrounded. */
export async function holidayRateOn(companyId: string, employee: PayrollEmployee, period: RunPeriod, date: string): Promise<number | null> {
  return exactHourlyRate(employee, await monthlyBasicOf(companyId, employee, period, date));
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
    for (const date of dates) hourlyRates[date] = await holidayRateOn(companyId, e, period, date);
    out.push({
      employeeId: e.id,
      hourlyRates,
      dayHours: e.hoursPerDay != null && Number(e.hoursPerDay) > 0 ? Number(e.hoursPerDay) : null,
      startDate: fmtDate(e.startDate),
      endDate: e.endDate ? fmtDate(e.endDate) : null,
      aboveThreshold: threshold != null && regularAnnualEarnings(recurring, PERIODS_A_YEAR[e.payFrequency] ?? 12) > threshold,
    });
  }
  // A monthly run lists every row of its month, on it or not, so none is paid or dropped unseen.
  const range = holidayListRange(period);
  const rows = (await holidayRows(sql, companyId, period, offered ? null : employees.map((e) => e.id), range.from, range.to)).map((r) => ({
    employeeId: String(r.employee_id), employeeName: `${String(r.first_name)} ${String(r.last_name)}`,
    date: fmtDate(r.holiday_date as Date | string), hoursWorked: Number(r.holiday_hours_worked),
    dayHours: Number(r.holiday_day_hours), ordinaryDay: r.holiday_ordinary_day === true, hoursOnTop: Number(r.quantity), amount: Number(r.amount),
  }));
  return { offered, componentId, dates, employees: out, rows };
}
