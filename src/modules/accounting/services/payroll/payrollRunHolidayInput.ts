/**
 * The write of a salaried employee's work on a public holiday (payrollHolidayPay), one once-off row a holiday date on the
 * run's key, on the overtime (3607) earning; the hours owed and the amount are worked out here, never sent. Lock order and
 * savepoint as every pay-run grid writer (payrollRunPeriodInputs); everything that can refuse does so before the first write.
 */
import { assertNotImpersonating } from '@/lib/auth/impersonationGuard';
import { fmtDate } from '@/lib/fmtDate';
import { formatDisplayDate } from '@/utils/dateFormat';
import { log } from '@/lib/logger';
import { sql, withTransaction } from '@/lib/neon';
import type { DbRow } from '@/lib/neon';
import type { ComponentChangeActor } from './payrollComponentAudit';
import { assignmentReadInPeriod, paidPeriodsOf, periodLabel, windowOf } from './payrollComponentPaidMonths';
import { listPayrollRunEmployees } from './payrollEmployeeService';
import { payFrequencyOf, runPeriodOf } from './payrollFrequency';
import { HOLIDAY_WORK_MULTIPLIER, publicHolidaysBetween, salariedHolidayPay } from './payrollHolidayPay';
import { PayrollRunInputRefusedError } from './payrollRunInputRefused';
import { holidayRateOn, holidayRows, isSalaried } from './payrollRunHolidayRead';
import { lockCompanyPayrollApprovals, lockPayrollRunHeader, withBoundedLockWait } from './payrollRunLock';
import { assertRunEditable, CHANGED, getRunInputs, type RunInputsState } from './payrollRunPeriodInputs';
import { monthBounds, type RunPeriod } from './payrollRunPeriodInputsRead';
import { writeRunRow } from './payrollRunRowWrite';
import { unitComponents } from './payrollRunUnitsRead';

const refuse = (message: string) => new PayrollRunInputRefusedError(400, message);
const hundredths = (n: number) => Math.round(n * 100);
const ELSEWHERE = 'This holiday is recorded on a different pay period for this employee: remove it on the pay run that lists it, then record it again.';

export interface HolidayEntry {
  date: string;
  /** Hours worked on the holiday; null removes the row. */
  hoursWorked: number | null;
  /** A day they would ordinarily work. */
  ordinaryDay: boolean;
  /** What the grid last showed for this employee and date; null: nothing. */
  expected: { hoursWorked: number; ordinaryDay: boolean } | null;
}

export async function setRunHolidayWork(companyId: string, runId: string, employeeId: string, entry: HolidayEntry, actor: ComponentChangeActor): Promise<RunInputsState> {
  await assertNotImpersonating(); // R-032 L5: first, before any read or write
  const { date, hoursWorked, ordinaryDay, expected } = entry;
  if (hoursWorked !== null && !(hoursWorked > 0 && hoursWorked <= 24 && Math.abs(hoursWorked * 100 - hundredths(hoursWorked)) <= 1e-6)) {
    throw refuse('Enter the hours worked on the holiday: above 0, at most 24, to two decimals.');
  }
  const calendar = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(calendar.getTime()) || calendar.toISOString().slice(0, 10) !== date) throw refuse('That is not a date in the calendar.');
  await lockCompanyPayrollApprovals(runId, companyId);
  const run = await lockPayrollRunHeader(runId, companyId);
  if (!run) throw new PayrollRunInputRefusedError(404, 'Payroll run not found');
  const period = runPeriodOf(run);
  await assertRunEditable(companyId, runId, run, period);
  const capture = hoursWorked === null ? null : await captureFor(companyId, run, period, employeeId, date);

  const rows = await withBoundedLockWait(runId, async (tx) => {
    const found = await holidayRows(tx, companyId, period, [employeeId], date);
    if (found.length > 0) await tx`SELECT id FROM payroll_employee_components WHERE id = ANY(${found.map((r) => String(r.id))}::uuid[]) FOR UPDATE`;
    return found;
  });
  const stored = rows[0]; // one row an employee and date (uq_payroll_component_holiday_date), a cancelled one included
  const row = stored?.live === true ? stored : undefined;
  if (row && capture && row.on_key !== true) throw new PayrollRunInputRefusedError(409, ELSEWHERE);
  const held = row ? { hours: hundredths(Number(row.holiday_hours_worked)), ordinary: row.holiday_ordinary_day === true } : null;
  const seen = expected ? { hours: hundredths(expected.hoursWorked), ordinary: expected.ordinaryDay } : null;
  if (held?.hours !== seen?.hours || held?.ordinary !== seen?.ordinary) throw new PayrollRunInputRefusedError(409, CHANGED);

  let pay = { hoursOnTop: 0, amountCents: 0 };
  let componentId = '';
  let dayHours = 0;
  if (hoursWorked === null) {
    if (!row) return await stateOf(companyId, runId);
    if (row.in_run !== true) throw refuse('That holiday work is not on this run: remove it on the pay run that lists it.');
    await refusePaidRow(companyId, employeeId, row);
  } else {
    const { employee } = capture!;
    if (date < fmtDate(employee.startDate) || (employee.endDate && date > fmtDate(employee.endDate))) {
      throw refuse(`This employee was not employed on ${formatDisplayDate(date)}.`);
    }
    componentId = await taxedOvertimeEarning(companyId);
    dayHours = Number(employee.hoursPerDay ?? 0);
    if (!(dayHours > 0)) throw refuse('Set the employee\'s hours a day on the employee page first: it is the length of the day their salary already pays.');
    const rate = await holidayRateOn(companyId, employee, period, date);
    if (rate == null) {
      throw refuse(`Set the employee's hours a week and one earning named "Basic Salary" in force on ${formatDisplayDate(date)} (when there are several `
        + '3601 earnings, name one "Basic Salary") first.');
    }
    pay = salariedHolidayPay({ hoursWorked, dayHours, ordinaryDay }, rate);
  }
  const write = { companyId, runId, employeeId, componentType: 'earning' as const, period, actor };
  // One savepoint over both writes: a capture refused after the cancelled row went leaves it where it was.
  await withTransaction(async () => {
    // A cancelled row pays nothing and still holds its date: it goes before the date is captured again.
    if (stored && !row) await writeRunRow({ ...write, componentId, rowId: String(stored.id), amount: 0, clear: true, quantity: null });
    await writeRunRow({
      ...write, componentId, rowId: row ? String(row.id) : null, amount: pay.amountCents / 100, clear: hoursWorked === null,
      quantity: hoursWorked === null ? null : { value: pay.hoursOnTop, unit: 'hour' }, rateMultiplier: HOLIDAY_WORK_MULTIPLIER,
      holiday: hoursWorked === null ? null : { date, hoursWorked, dayHours, ordinaryDay },
    });
  });
  log.info('Payroll run public holiday work set', { companyId, runId, employeeId, date }, 'payrollRunHolidayInput');
  return await stateOf(companyId, runId);
}

/** What only capturing needs (removal is allowed whatever has changed since): a monthly run, a salaried employee on it, a holiday. */
async function captureFor(companyId: string, run: DbRow, period: RunPeriod, employeeId: string, date: string) {
  if (payFrequencyOf(run.pay_frequency) !== 'monthly') throw refuse('Public holiday work can be recorded on monthly pay runs only.');
  const employee = (await listPayrollRunEmployees(companyId, period, 'monthly')).find((e) => e.id === employeeId);
  if (!employee) throw refuse('This employee is not on this run.');
  if (!isSalaried(employee)) throw refuse('This is for staff on a fixed salary. Enter the hours of hourly and daily staff as before.');
  const { from, to } = monthBounds(period);
  if (!publicHolidaysBetween(from, to).includes(date)) throw refuse('That date is not a public holiday inside this pay period.');
  return { employee };
}

/** The 3607 earning, which must be taxed and count for UIF and SDL: holiday pay is pay for work. */
async function taxedOvertimeEarning(companyId: string): Promise<string> {
  const id = (await unitComponents(companyId)).overtime;
  if (!id) throw refuse('Add one active overtime earning (code 3607) to record public holiday work on.');
  const row = ((await sql`
    SELECT name, is_taxable, is_uif_applicable, is_sdl_applicable FROM payroll_components WHERE id = ${id}::uuid AND company_id = ${companyId}::uuid
  `) as DbRow[])[0]!;
  const off = [['Taxable', row.is_taxable], ['UIF', row.is_uif_applicable], ['SDL', row.is_sdl_applicable]].filter(([, on]) => on !== true).map(([n]) => n);
  if (off.length > 0) throw refuse(`Switch on ${off.join(', ')} on the earning "${String(row.name)}" (code 3607) first: public holiday work is pay for work.`);
  return id;
}

/** A row an approved or posted run paid is that run's history. */
async function refusePaidRow(companyId: string, employeeId: string, row: DbRow): Promise<void> {
  const paid = await withTransaction((tx) => paidPeriodsOf(tx, companyId, employeeId));
  const run = paid.find((p) => assignmentReadInPeriod(windowOf(row), p));
  if (run) throw refuse(`${periodLabel(run)} is already paid and that run read this row: reverse it before removing the holiday work.`);
}

async function stateOf(companyId: string, runId: string): Promise<RunInputsState> {
  const state = await getRunInputs(companyId, runId);
  if (!state) throw new Error('Payroll run vanished under its own lock');
  return state;
}
