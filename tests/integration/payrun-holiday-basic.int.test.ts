/**
 * WHICH 3601 earning is the basic salary a public holiday is priced on: judged over every recurring one in force at any
 * time in the run's month, then that one's amount on the holiday itself. Another 3601 earning never stands in for a salary
 * that has ended or not started. December 2026 (16 and 25 Dec), R20 000 over 45 hours a week. Disposable fixture DB only.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import assignments from '../../pages/api/payroll/employees/[id]/components';
import { runLinesRefusal } from '../../src/modules/accounting/services/payroll/payrollRunRecalcGate';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { inputsFixture } from './payrun-period-inputs.helpers';
import { calculatedRun, type Route } from './w3-01-payroll.helpers';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
const fx = inputsFixture(pool);
const { state, put } = fx;
let dec = '';

const capture = (date: string) => put(dec, { employeeId: state.employee, holiday: { date, hoursWorked: 8, ordinaryDay: true, expected: null } });
const rates = async () => {
  const held = (await fx.get(dec)).body.data as unknown as {
    inputs: { holiday: { employees: Array<{ employeeId: string; hourlyRates: Record<string, number | null> }> } };
  };
  const of = held.inputs.holiday.employees.find((e) => e.employeeId === state.employee)!.hourlyRates;
  return ['2026-12-16', '2026-12-25'].map((d) => (of[d] == null ? null : Number(of[d]!.toFixed(4))));
};
const salary = (set: string) => pool.query(
  `UPDATE payroll_employee_components SET ${set} WHERE employee_id = $1 AND is_recurring`, [state.employee]);
/** A second recurring 3601 earning on the employee. */
const earning = async (name: string, amount: number, from = '2020-01-01') => {
  const id = await fx.addComponent(state.coA, name, '3601', 'earning', true);
  await fx.addRow(id, amount, from, null, true);
};
const rename = (name: string) => pool.query(
  `UPDATE payroll_components SET name = $2 WHERE company_id = $1 AND name = 'Basic Salary'`, [state.coA, name]);
const refused = async (date: string, says: RegExp) => {
  const res = await capture(date);
  expect([res.statusCode, says.test((res.body as { error?: { message?: string } }).error?.message ?? '')], JSON.stringify(res.body)).toEqual([400, true]);
};
/** 45 hours a week is 195 a month. */
const BASIC = Number((20000 / 195).toFixed(4));
const NOT_IN_FORCE = /Public holiday work for \S+ \S+ on \d+ \S+ 2026 cannot be priced: Basic Salary is not in force on \d+ \S+ 2026; enter the salary as Basic Salary, or correct its dates\./;
const UNNAMED = /has more than one 3601 earning of this employee and not exactly one called "Basic Salary"/;
const STAND_IN = /Shift allowance is not taken as the salary, because the employee has a "Basic Salary" at another time/;

beforeAll(fx.setUp);
beforeEach(async () => {
  await fx.freshCompany();
  await pool.query('UPDATE payroll_employees SET hours_per_week = 45, hours_per_day = 8 WHERE id = $1', [state.employee]);
  dec = await calculatedRun(fx.call, 12);
});
afterEach(async () => { await fx.dropCompany(); });
afterAll(fx.tearDown);

/** The run's warnings naming the earning priced on, after a recalculation. */
const warned = async () => {
  await fx.recalculate(dec);
  return ((await fx.line(dec)).validation_results as Array<{ code: string; severity: string; message: string }>)
    .filter((v) => v.code === 'HOLIDAY_SALARY_EARNING');
};

describe('the basic salary of a public holiday', () => {
  it('a salary that ends mid-month beside a shift allowance: no price after it, never the allowance\'s', async () => {
    await salary(`effective_to = '2026-12-15'`);
    await earning('Shift allowance', 1950);
    expect(await rates()).toEqual([null, null]);
    await refused('2026-12-16', NOT_IN_FORCE);
  });

  it('a salary that starts mid-month: refused before it, priced from it after', async () => {
    await salary(`effective_from = '2026-12-20'`);
    await earning('Shift allowance', 1950);
    expect(await rates()).toEqual([null, BASIC]);
    await refused('2026-12-16', NOT_IN_FORCE);
    expect((await capture('2026-12-25')).statusCode).toBe(200);
  });

  it('a salary that moves to another 3601 earning mid-month is priced only where "Basic Salary" is in force', async () => {
    await salary(`effective_to = '2026-12-19'`);
    await earning('Salary from the 20th', 30000, '2026-12-20');
    expect(await rates()).toEqual([BASIC, null]);
    await refused('2026-12-25', NOT_IN_FORCE);
  });

  it('two 3601 earnings and none named "Basic Salary": refused, also on a date only one of them is in force', async () => {
    await rename('Salary');
    await salary(`effective_to = '2026-12-15'`);
    await earning('Shift allowance', 1950);
    expect(await rates()).toEqual([null, null]);
    await refused('2026-12-16', UNNAMED);
  });

  it('a leaver\'s salary ending on their last day still prices the holidays before it', async () => {
    await pool.query(`UPDATE payroll_employees SET end_date = '2026-12-28' WHERE id = $1`, [state.employee]);
    await salary(`effective_to = '2026-12-28'`);
    await earning('Shift allowance', 1950);
    expect(await rates()).toEqual([BASIC, BASIC]);
  });

  it('a holiday already on the run stops being approvable once the salary ends before it, and says why', async () => {
    await earning('Shift allowance', 1950);
    expect((await capture('2026-12-16')).statusCode).toBe(200);
    await pool.query(
      `UPDATE payroll_employee_components pec SET effective_to = '2026-12-15' FROM payroll_components c
        WHERE c.id = pec.component_id AND c.name = 'Basic Salary' AND pec.employee_id = $1`, [state.employee]);
    await fx.recalculate(dec);
    expect(JSON.stringify((await fx.line(dec)).validation_results)).toMatch(/Public holiday work for [^"]+ on 16 [^"]+ cannot be priced now: Basic Salary is not in force on 16 [^"]+; enter the salary as Basic Salary, or correct its dates\./);
  });

  // The refusal's two ways out, followed through the employee page's own route.
  const onPage = (method: string, body: unknown, aid?: string) => fx.call(assignments as Route, method,
    `/api/payroll/employees/${state.employee}/components`, state.employee, { body, query: aid ? { aid } : {} });
  const assignment = async (name: string) => (await pool.query(
    `SELECT pec.id, pec.component_id, pec.effective_from::text AS "from" FROM payroll_employee_components pec
       JOIN payroll_components c ON c.id = pec.component_id WHERE pec.employee_id = $1 AND c.name = $2 AND pec.is_recurring`,
    [state.employee, name])).rows[0]!;

  it('"correct its dates": opening the ended salary again clears the refusal and the blocked run', async () => {
    await earning('Shift allowance', 1950);
    expect((await capture('2026-12-16')).statusCode).toBe(200);
    const basic = await assignment('Basic Salary');
    const end = (to: string | null) => onPage('PATCH', { effectiveFrom: basic.from, effectiveTo: to }, basic.id);
    expect((await end('2026-12-15')).statusCode).toBe(200);
    await fx.recalculate(dec);
    expect(JSON.stringify((await fx.line(dec)).validation_results)).toContain('Basic Salary is not in force on');
    expect((await end(null)).statusCode).toBe(200);
    await fx.recalculate(dec);
    expect(JSON.stringify((await fx.line(dec)).validation_results)).not.toContain('cannot be priced');
    expect(await rates()).toEqual([BASIC, BASIC]);
  });

  it('"enter the salary as Basic Salary": the moved amount entered as Basic Salary prices the refused day', async () => {
    const basic = await assignment('Basic Salary');
    expect((await onPage('PATCH', { effectiveFrom: basic.from, effectiveTo: '2026-12-19' }, basic.id)).statusCode).toBe(200);
    await earning('Salary from the 20th', 30000, '2026-12-20');
    await refused('2026-12-25', NOT_IN_FORCE);
    const moved = await assignment('Salary from the 20th');
    expect((await onPage('DELETE', { effectiveTo: '2026-12-20', cancel: true }, moved.id)).statusCode).toBe(200);
    const entered = await onPage('POST', { componentId: basic.component_id, amount: 30000, effectiveFrom: '2026-12-20', isRecurring: true });
    expect(entered.statusCode, JSON.stringify(entered.body)).toBeLessThan(300);
    expect(await rates()).toEqual([BASIC, Number((30000 / 195).toFixed(4))]);
    expect((await capture('2026-12-25')).statusCode).toBe(200);
  });

  it('a salary that ended before the month is not replaced by the allowance left in it', async () => {
    await salary(`effective_to = '2026-11-30'`);
    await earning('Shift allowance', 1950);
    expect(await rates()).toEqual([null, null]);
    await refused('2026-12-16', STAND_IN);
  });

  it('a "Basic Salary" that only starts after the month does not block it: priced on the earning there is, with the warning', async () => {
    await salary(`effective_from = '2027-01-01'`);
    await earning('Monthly pay', 20000);
    expect(await rates()).toEqual([BASIC, BASIC]);
    expect((await capture('2026-12-16')).statusCode).toBe(200);
    expect(await warned()).toEqual([expect.objectContaining({ message: expect.stringContaining('is priced on "Monthly pay"') })]);
  });

  it('a captured holiday whose salary then ends before the month is refused, never re-priced on the allowance', async () => {
    await earning('Shift allowance', 1950);
    expect((await capture('2026-12-16')).statusCode).toBe(200);
    await pool.query(
      `UPDATE payroll_employee_components pec SET effective_to = '2026-11-30' FROM payroll_components c
        WHERE c.id = pec.component_id AND c.name = 'Basic Salary' AND pec.employee_id = $1`, [state.employee]);
    await fx.recalculate(dec);
    const said = JSON.stringify((await fx.line(dec)).validation_results);
    expect(said).toContain('cannot be priced now: Shift allowance is not taken as the salary');
    expect(said).not.toContain('Update holiday work');
  });

  it('the stand-in refusal\'s way out: the salary of the month entered as "Basic Salary" prices the day', async () => {
    const basic = await assignment('Basic Salary');
    expect((await onPage('PATCH', { effectiveFrom: basic.from, effectiveTo: '2026-11-30' }, basic.id)).statusCode).toBe(200);
    await earning('Shift allowance', 1950);
    await refused('2026-12-16', STAND_IN);
    const entered = await onPage('POST', { componentId: basic.component_id, amount: 20000, effectiveFrom: '2026-12-01', isRecurring: true });
    expect(entered.statusCode, JSON.stringify(entered.body)).toBeLessThan(300);
    expect(await rates()).toEqual([BASIC, BASIC]);
  });

  it('the several-earnings way out: the salary moved to a new "Basic Salary" prices the day', async () => {
    await rename('Salary');
    await earning('Shift allowance', 1950);
    await refused('2026-12-16', UNNAMED);
    const old = await assignment('Salary');
    expect((await onPage('PATCH', { effectiveFrom: old.from, effectiveTo: '2026-11-30' }, old.id)).statusCode).toBe(200);
    await earning('Basic Salary', 20000, '2026-12-01');
    expect(await rates()).toEqual([BASIC, BASIC]);
  });

  // Beside an only salary earning called "Salary", none of these is a second salary of the month.
  it.each([
    ['a once-off', { from: '2026-12-01', to: '2026-12-31', recurring: false, active: true }],
    ['a cancelled row', { from: '2026-12-10', to: '2026-12-09', recurring: true, active: true }],
    ['a switched-off earning', { from: '2020-01-01', to: null, recurring: true, active: false }],
    ['an earning of earlier months', { from: '2020-01-01', to: '2026-11-30', recurring: true, active: true }],
  ])('%s under the salary code does not count', async (_what, other) => {
    await rename('Salary');
    const id = await fx.addComponent(state.coA, 'Other pay', '3601', 'earning', true, other.active);
    await fx.addRow(id, 500, other.from, other.to, other.recurring);
    expect(await rates()).toEqual([BASIC, BASIC]);
  });

  // A "Basic Salary" that was never a salary of theirs does not turn their only salary earning into a stand-in.
  it.each([
    ['once-off', '2026-10-01', '2026-10-31', false],
    ['cancelled', '2026-10-10', '2026-10-09', true],
  ])('a %s "Basic Salary" elsewhere does not refuse the salary', async (_what, from, to, recurring) => {
    await rename('Salary');
    const id = await fx.addComponent(state.coA, 'Basic Salary', '3601', 'earning', true);
    await fx.addRow(id, 500, from, to, recurring);
    expect(await rates()).toEqual([BASIC, BASIC]);
  });

  it('priced on an earning not called "Basic Salary": the run warns, naming it, and can still be approved', async () => {
    await rename('Monthly pay');
    expect((await capture('2026-12-16')).statusCode).toBe(200);
    expect(await warned()).toEqual([expect.objectContaining({ severity: 'warning', message: expect.stringMatching(/on 16 \S+ 2026 is priced on "Monthly pay" as the basic salary/) })]);
    expect(await runLinesRefusal(state.coA, dec)).toBeNull();
  });

  it('priced on "Basic Salary": no such warning', async () => {
    expect((await capture('2026-12-16')).statusCode).toBe(200);
    expect(await warned()).toEqual([]);
  });

  it('another employee\'s "Basic Salary" says nothing about this one', async () => {
    await rename('Salary');
    const other = await fx.addEmployee('E-OTHER');
    const id = await fx.addComponent(state.coA, 'Basic Salary', '3601', 'earning', true);
    await fx.addRow(id, 15000, '2020-01-01', null, true, other);
    expect(await rates()).toEqual([BASIC, BASIC]);
  });

  it('a "Basic Salary" under another code is no salary elsewhere', async () => {
    await rename('Salary');
    const id = await fx.addComponent(state.coA, 'Basic Salary', '3606', 'earning', true);
    await fx.addRow(id, 500, '2026-10-01', '2026-10-31', true);
    expect(await rates()).toEqual([BASIC, BASIC]);
  });

  it('the name is read without regard to case or surrounding spaces', async () => {
    await rename('Salary');
    const id = await fx.addComponent(state.coA, ' basic salary ', '3601', 'earning', true);
    await fx.addRow(id, 500, '2026-10-01', '2026-10-31', true);
    await refused('2026-12-16', /Salary is not taken as the salary/);
  });

  it('only an earning of another code in the month: told there is no Basic Salary, not that there are several', async () => {
    await salary(`effective_to = '2026-11-30'`);
    const id = await fx.addComponent(state.coA, 'Travel allowance', '3713', 'earning', true);
    await fx.addRow(id, 1500, '2020-01-01', null, true);
    await refused('2026-12-16', /has no Basic Salary \(3601\) in this pay period/);
  });

  it('a salary that only starts in the month is cancelled, not ended, and the day is then priced on "Basic Salary"', async () => {
    const basic = await assignment('Basic Salary');
    expect((await onPage('PATCH', { effectiveFrom: basic.from, effectiveTo: '2026-11-30' }, basic.id)).statusCode).toBe(200);
    await earning('Monthly pay', 20000, '2026-12-01');
    await refused('2026-12-16', /use Cancel where it only starts in this period/);
    const moved = await assignment('Monthly pay');
    expect((await onPage('DELETE', { effectiveTo: '2026-12-01', cancel: true }, moved.id)).statusCode).toBe(200);
    const entered = await onPage('POST', { componentId: basic.component_id, amount: 20000, effectiveFrom: '2026-12-01', isRecurring: true });
    expect(entered.statusCode, JSON.stringify(entered.body)).toBeLessThan(300);
    expect(await rates()).toEqual([BASIC, BASIC]);
  });

  it('a salary moved past the month after capture: the changed figure says to check the salary first, and names the earning', async () => {
    await earning('Shift allowance', 1950);
    expect((await capture('2026-12-16')).statusCode).toBe(200);
    await pool.query(
      `UPDATE payroll_employee_components pec SET effective_from = '2027-01-01' FROM payroll_components c
        WHERE c.id = pec.component_id AND c.name = 'Basic Salary' AND pec.employee_id = $1`, [state.employee]);
    expect(await warned()).toEqual([expect.objectContaining({ message: expect.stringContaining('is priced on "Shift allowance"') })]);
    const said = (await fx.line(dec)).validation_results as Array<{ code: string; message: string }>;
    const error = said.find((v) => v.code === 'HOLIDAY_TERMS_CHANGED')!.message;
    expect(error).toMatch(/priced on "Shift allowance", which is not called "Basic Salary"\. Check the salary on the employee page before anything else/);
    expect(error.indexOf('Check the salary')).toBeLessThan(error.indexOf('Update holiday work'));
  });

  it('a year 0000 date is refused, not a fault', async () => {
    // A removal reads the date from the database before any rule on the date.
    const res = await put(dec, { employeeId: state.employee, holiday: { date: '0000-01-01', hoursWorked: null, ordinaryDay: true, expected: null } });
    expect(res.statusCode, JSON.stringify(res.body)).toBe(400);
  });
});
