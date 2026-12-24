/**
 * WHICH 3601 earning is the basic salary a public holiday is priced on: judged over every recurring one in force at any
 * time in the run's month, then that one's amount on the holiday itself. Another 3601 earning never stands in for a salary
 * that has ended or not started. December 2026 (16 and 25 Dec), R20 000 over 45 hours a week. Disposable fixture DB only.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import assignments from '../../pages/api/payroll/employees/[id]/components';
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
  const held = (await fx.get(dec)).body.data as unknown as { inputs: { holiday: { employees: Array<{ hourlyRates: Record<string, number | null> }> } } };
  const of = held.inputs.holiday.employees[0]!.hourlyRates;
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
const UNNAMED = /name exactly one of this employee's 3601 earnings of this period "Basic Salary"/;

beforeAll(fx.setUp);
beforeEach(async () => {
  await fx.freshCompany();
  await pool.query('UPDATE payroll_employees SET hours_per_week = 45, hours_per_day = 8 WHERE id = $1', [state.employee]);
  dec = await calculatedRun(fx.call, 12);
});
afterEach(async () => { await fx.dropCompany(); });
afterAll(fx.tearDown);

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

  it('a year 0000 date is refused, not a fault', async () => {
    // A removal reads the date from the database before any rule on the date.
    const res = await put(dec, { employeeId: state.employee, holiday: { date: '0000-01-01', hoursWorked: null, ordinaryDay: true, expected: null } });
    expect(res.statusCode, JSON.stringify(res.body)).toBe(400);
  });
});
