/**
 * The write of a salaried employee's work on a public holiday (payrollHolidayPay), one once-off row a holiday date on the
 * run's key, on the overtime (3607) earning; the hours owed and the amount are worked out here, never sent. Lock order and
 * savepoint as every pay-run grid writer (payrollRunPeriodInputs); everything that can refuse does so before the first write.
 */
import { assertNotImpersonating } from '@/lib/auth/impersonationGuard';
import { fmtDate } from '@/lib/fmtDate';
import { formatDisplayDate } from '@/utils/dateFormat';
import { log } from '@/lib/logger';
import type { ComponentChangeActor } from './payrollComponentAudit';
import { listPayrollRunEmployees } from './payrollEmployeeService';
import { payFrequencyOf, runPeriodOf } from './payrollFrequency';
import { HOLIDAY_WORK_MULTIPLIER, publicHolidaysBetween, salariedHolidayPay } from './payrollHolidayPay';
import { overtimeHourlyRate } from './payrollRunInputUnits';
import { PayrollRunInputRefusedError } from './payrollRunInputRefused';
import { holidayRows, isSalaried } from './payrollRunHolidayRead';
import { lockCompanyPayrollApprovals, lockPayrollRunHeader, withBoundedLockWait } from './payrollRunLock';
import { assertRunEditable, CHANGED, getRunInputs, type RunInputsState } from './payrollRunPeriodInputs';
import { monthBounds } from './payrollRunPeriodInputsRead';
import { writeRunRow } from './payrollRunRowWrite';
import { monthlyBasicOf, unitComponents } from './payrollRunUnitsRead';

const refuse = (message: string) => new PayrollRunInputRefusedError(400, message);
const hundredths = (n: number) => Math.round(n * 100);
const ELSEWHERE = 'This holiday is already recorded on a different pay period for this employee: remove it on the employee page first.';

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
  await lockCompanyPayrollApprovals(runId, companyId);
  const run = await lockPayrollRunHeader(runId, companyId);
  if (!run) throw new PayrollRunInputRefusedError(404, 'Payroll run not found');
  const period = runPeriodOf(run);
  await assertRunEditable(companyId, runId, run, period);
  const employee = (await listPayrollRunEmployees(companyId, period, payFrequencyOf(run.pay_frequency))).find((e) => e.id === employeeId);
  if (!employee) throw refuse('This employee is not on this run.');
  if (!isSalaried(employee)) throw refuse('This is for staff on a fixed salary. Enter the hours of hourly and daily staff as before.');
  const { from, to } = monthBounds(period);
  if (!publicHolidaysBetween(from, to).includes(date)) throw refuse('That date is not a public holiday inside this pay period.');

  const rows = await withBoundedLockWait(runId, async (tx) => {
    const found = await holidayRows(tx, companyId, period, [employeeId], date, date);
    if (found.length > 0) await tx`SELECT id FROM payroll_employee_components WHERE id = ANY(${found.map((r) => String(r.id))}::uuid[]) FOR UPDATE`;
    return found;
  });
  const row = rows[0];
  if (row && (rows.length > 1 || row.on_key !== true)) throw new PayrollRunInputRefusedError(409, ELSEWHERE);
  const held = row ? { hours: hundredths(Number(row.holiday_hours_worked)), ordinary: row.holiday_ordinary_day === true } : null;
  const seen = expected ? { hours: hundredths(expected.hoursWorked), ordinary: expected.ordinaryDay } : null;
  if (held?.hours !== seen?.hours || held?.ordinary !== seen?.ordinary) throw new PayrollRunInputRefusedError(409, CHANGED);
  if (hoursWorked === null && !row) return await stateOf(companyId, runId);

  let componentId = '';
  let pay = { hoursOnTop: 0, amountCents: 0 };
  let dayHours = 0;
  if (hoursWorked !== null) {
    if (date < fmtDate(employee.startDate) || (employee.endDate && date > fmtDate(employee.endDate))) {
      throw refuse(`This employee was not employed on ${formatDisplayDate(date)}.`);
    }
    const found = (await unitComponents(companyId)).overtime;
    if (!found) throw refuse('Add one active overtime earning (code 3607) to record public holiday work on.');
    componentId = found;
    dayHours = Number(employee.hoursPerDay ?? 0);
    if (!(dayHours > 0)) throw refuse('Set the employee\'s hours a day on the employee page first: it is the length of the day their salary already pays.');
    const rate = overtimeHourlyRate(employee, await monthlyBasicOf(companyId, employee, period));
    if (rate == null) throw refuse('Set the employee\'s hours a week and one earning named "Basic Salary" (when there are several 3601 earnings, name one "Basic Salary") first.');
    pay = salariedHolidayPay({ hoursWorked, dayHours, ordinaryDay }, rate);
  }
  await writeRunRow({
    companyId, runId, employeeId, componentId, componentType: 'earning', period, rowId: row ? String(row.id) : null,
    amount: pay.amountCents / 100, clear: hoursWorked === null, actor,
    quantity: hoursWorked === null ? null : { value: pay.hoursOnTop, unit: 'hour' }, rateMultiplier: HOLIDAY_WORK_MULTIPLIER,
    holiday: hoursWorked === null ? null : { date, hoursWorked, dayHours, ordinaryDay },
  });
  log.info('Payroll run public holiday work set', { companyId, runId, employeeId, date }, 'payrollRunHolidayInput');
  return await stateOf(companyId, runId);
}

async function stateOf(companyId: string, runId: string): Promise<RunInputsState> {
  const state = await getRunInputs(companyId, runId);
  if (!state) throw new Error('Payroll run vanished under its own lock');
  return state;
}
