/**
 * Overtime of a salaried employee is priced on the basic of the days worked (migration 1086): a total while one basic holds
 * on every day, the hours of each part where it starts, ends or changes, and a blocking error where what is stored no longer
 * fits. December 2026, R20 000 over 45 hours a week: R102.56 an hour. Disposable fixture DB only.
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

interface Part { from: string; to: string; basic: number; hours: number; expectedHours: number | null }
const part = (from: string, to: string, basic: number, hours: number): Part =>
  ({ from: `2026-12-${from}`, to: `2026-12-${to}`, basic, hours, expectedHours: null });
const overtime = (quantity: number | null, split?: Part[], expectedQuantity: number | null = null) => put(dec, {
  employeeId: state.employee,
  units: { kind: 'overtime', multiplier: 1.5, quantity, ratePerKm: null, expectedQuantity, ...(split ? { split } : {}) },
});
const stored = async () => (await pool.query(
  `SELECT amount::float8 AS amount, quantity::float8 AS quantity, overtime_split FROM payroll_employee_components
    WHERE employee_id = $1 AND rate_multiplier IS NOT NULL`, [state.employee])).rows;
const basic = (set: string) => pool.query(
  `UPDATE payroll_employee_components SET ${set} WHERE employee_id = $1 AND is_recurring`, [state.employee]);
/** A second recurring 3601 earning on the employee. */
const earning = async (name: string, amount: number, from = '2020-01-01', to: string | null = null) => {
  const id = await fx.addComponent(state.coA, name, '3601', 'earning', true);
  await fx.addRow(id, amount, from, to, true);
};
/** The basic ends on the 14th and R25 000 takes over on the same component from the 15th. */
const raise = async () => {
  await pool.query(
    `INSERT INTO payroll_employee_components (employee_id, component_id, amount, effective_from, is_recurring)
     SELECT employee_id, component_id, 25000, '2026-12-15', TRUE FROM payroll_employee_components WHERE employee_id = $1 AND is_recurring`,
    [state.employee]);
  await pool.query(`UPDATE payroll_employee_components SET effective_to = '2026-12-14' WHERE employee_id = $1 AND is_recurring AND amount = 20000`, [state.employee]);
};
const refusedWith = (res: { statusCode: number; body: unknown }, status: number, says: RegExp) =>
  expect([res.statusCode, says.test((res.body as { error?: { message?: string } }).error?.message ?? '')], JSON.stringify(res.body)).toEqual([status, true]);
const recalculate = async () => expect((await fx.recalculate(dec)).statusCode).toBe(200);
const lineErrors = async () => ((await fx.line(dec)).validation_results as Array<{ code: string; message: string }>)
  .filter((v) => v.code === 'OVERTIME_SPLIT_NEEDED').map((v) => v.message).join(' ');
const approval = () => runLinesRefusal(state.coA, dec);
const earningWarnings = async () => ((await fx.line(dec)).validation_results as Array<{ code: string; severity: string; message: string }>)
  .filter((v) => v.code === 'OVERTIME_SALARY_EARNING').map((v) => `${v.severity}: ${v.message}`);

beforeAll(fx.setUp);
beforeEach(async () => {
  await fx.freshCompany();
  await pool.query('UPDATE payroll_employees SET hours_per_week = 45, hours_per_day = 8 WHERE id = $1', [state.employee]);
  dec = await calculatedRun(fx.call, 12);
});
afterEach(async () => { await fx.dropCompany(); });
afterAll(fx.tearDown);

describe('the basic salary of overtime', () => {
  it('a month with one unchanged basic is priced from a total, to the cent, and stores no split', async () => {
    expect((await overtime(10)).statusCode).toBe(200);
    expect(await stored()).toEqual([{ amount: 1538.4, quantity: 10, overtime_split: null }]);
    await recalculate();
    expect(await lineErrors()).toBe('');
    expect(await earningWarnings()).toEqual([]);
    expect(await approval()).toBeNull();
  });

  it('a basic that ends mid-month beside a longer allowance: a total is refused, the part it was in force is priced on it', async () => {
    await basic(`effective_to = '2026-12-15'`);
    await earning('Shift allowance', 1950);
    refusedWith(await overtime(10), 400, /enter the overtime hours for each part/);
    expect(await stored()).toEqual([]);
    expect((await overtime(10, [part('01', '15', 20000, 10)])).statusCode).toBe(200);
    expect(await stored()).toMatchObject([{ amount: 1538.4, quantity: 10 }]);
  });

  it('a basic that starts mid-month prices the days it was in force', async () => {
    await basic(`effective_from = '2026-12-16'`);
    await earning('Shift allowance', 1950);
    expect((await overtime(4, [part('16', '31', 20000, 4)])).statusCode).toBe(200);
    expect(await stored()).toMatchObject([{ amount: 615.36, quantity: 4 }]);
  });

  it('a raise with overtime on both sides prices each side at its own rate, and the line holds it', async () => {
    await raise();
    await recalculate();
    const before = Number((await fx.line(dec)).gross);
    expect((await overtime(10, [part('01', '14', 20000, 6), part('15', '31', 25000, 4)])).statusCode).toBe(200);
    // 6 x 102.56 x 1.5 = 923.04; 4 x 128.21 x 1.5 = 769.26
    expect(await stored()).toMatchObject([{ amount: 1692.3, quantity: 10 }]);
    expect(Number((await fx.line(dec)).gross)).toBeCloseTo(before + 1692.3, 2);
    expect(await lineErrors()).toBe('');
    expect(await approval()).toBeNull();
  });

  it('a total already on the run is not repriced once the basic changes inside the month: it blocks until it is split', async () => {
    expect((await overtime(10)).statusCode).toBe(200);
    await raise();
    await recalculate();
    expect(await lineErrors()).toMatch(/is one total, but the basic salary starts, ends or changes/);
    expect(await stored()).toMatchObject([{ amount: 1538.4 }]);
    expect((await approval())?.code).toBe('overtime_split_needed');
    expect((await overtime(10, [part('01', '14', 20000, 6), part('15', '31', 25000, 4)], 10)).statusCode).toBe(200);
    expect(await lineErrors()).toBe('');
    expect(await approval()).toBeNull();
  });

  it('a split stops fitting when the salary changes after it was entered, and the old figures are refused', async () => {
    await raise();
    const parts = [part('01', '14', 20000, 6), part('15', '31', 25000, 4)];
    expect((await overtime(10, parts)).statusCode).toBe(200);
    await pool.query('UPDATE payroll_employee_components SET amount = 26000 WHERE employee_id = $1 AND is_recurring AND amount = 25000', [state.employee]);
    await recalculate();
    expect(await lineErrors()).toMatch(/the salary changed after the hours were split/);
    expect((await approval())?.code).toBe('overtime_split_needed');
    refusedWith(await overtime(10, parts, 10), 409, /salary changed/i);
  });

  it('refuses when the basic is not in force on any day worked, naming the person and the reason', async () => {
    await pool.query(`UPDATE payroll_employees SET end_date = '2026-12-15' WHERE id = $1`, [state.employee]);
    await basic(`effective_from = '2026-12-20'`);
    await earning('Shift allowance', 1950);
    refusedWith(await overtime(1), 400, /Overtime for \S+ \S+ cannot be priced: Basic Salary is not in force on/);
  });

  it('a row whose dates were moved off the period is still judged, cannot be re-dated on the page, and is cleared by cancelling', async () => {
    expect((await overtime(10)).statusCode).toBe(200);
    await raise();
    await pool.query(`UPDATE payroll_employee_components SET effective_from = '2026-12-02' WHERE employee_id = $1 AND rate_multiplier IS NOT NULL`, [state.employee]);
    await recalculate();
    expect(await lineErrors()).toMatch(/its dates are not the pay period's/);
    expect((await approval())?.code).toBe('overtime_split_needed');
    const id = (await pool.query('SELECT id FROM payroll_employee_components WHERE employee_id = $1 AND rate_multiplier IS NOT NULL', [state.employee])).rows[0]!.id;
    const onPage = (method: string, body: unknown) => fx.call(assignments as Route, method,
      `/api/payroll/employees/${state.employee}/components`, state.employee, { body, query: { aid: id } });
    refusedWith(await onPage('PATCH', { effectiveFrom: '2026-12-01', effectiveTo: '2026-12-31' }), 400, /dates cannot be changed/);
    expect((await onPage('DELETE', { effectiveTo: '2026-12-02', cancel: true })).statusCode).toBe(200);
    // The cancelled row holds no cell: the hours go in again.
    expect((await overtime(10, [part('01', '14', 20000, 6), part('15', '31', 25000, 4)])).statusCode).toBe(200);
  });

  it('a joiner whose basic starts later than the employment does is asked for a split', async () => {
    await pool.query(`UPDATE payroll_employees SET start_date = '2026-12-05' WHERE id = $1`, [state.employee]);
    await basic(`effective_from = '2026-12-10'`);
    refusedWith(await overtime(1), 400, /starts, ends or changes/);
    expect((await overtime(1, [part('10', '31', 20000, 1)])).statusCode).toBe(200);
  });

  it.each(['Salary', 'Monthly pay'])('the only salary earning, named "%s", is paid as before', async (name) => {
    await pool.query(`UPDATE payroll_components SET name = $2 WHERE company_id = $1 AND name = 'Basic Salary'`, [state.coA, name]);
    expect((await overtime(10)).statusCode).toBe(200);
    await recalculate();
    expect(await stored()).toMatchObject([{ amount: 1538.4, overtime_split: null }]);
    expect(await earningWarnings()).toEqual([expect.stringContaining(`warning: Overtime is priced on "${name}" as the basic salary`)]);
    expect(await approval()).toBeNull();
  });

  it('staff paid by the hour from the employee record are paid as before, with no salary earning', async () => {
    await pool.query(`UPDATE payroll_employees SET pay_basis = 'hourly', hourly_rate = 80 WHERE id = $1`, [state.employee]);
    await pool.query('DELETE FROM payroll_employee_components WHERE employee_id = $1 AND is_recurring', [state.employee]);
    await recalculate();
    expect((await overtime(10)).statusCode).toBe(200);
    expect(await stored()).toMatchObject([{ amount: 1200, overtime_split: null }]);
    expect(await lineErrors()).toBe('');
    expect(await approval()).toBeNull();
  });

  it('a salary that ended before the month is not replaced by the allowance left in it: refused, and a stored total blocks', async () => {
    expect((await overtime(10)).statusCode).toBe(200);
    await basic(`effective_to = '2026-11-30'`);
    await earning('Shift allowance', 1950);
    await recalculate();
    expect(await lineErrors()).toMatch(/Shift allowance is not taken as the salary/);
    expect((await approval())?.code).toBe('overtime_split_needed');
    refusedWith(await overtime(12, undefined, 10), 400, /Shift allowance is not taken as the salary/);
    expect(await stored()).toMatchObject([{ amount: 1538.4, quantity: 10 }]);
  });

  it('two salary earnings with no "Basic Salary", one ending inside the month: blocked until the salary is under it, then split', async () => {
    expect((await overtime(10)).statusCode).toBe(200);
    const name = (to: string) => pool.query(`UPDATE payroll_components SET name = $3 WHERE company_id = $1 AND name = $2`, [state.coA, 'Basic Salary', to]);
    await name('Salary');
    await basic(`effective_to = '2026-12-15'`);
    await earning('Shift allowance', 1950);
    await recalculate();
    expect(await lineErrors()).toMatch(/Put the salary under an earning called "Basic Salary"/);
    expect((await approval())?.code).toBe('overtime_split_needed');
    // An earning cannot be renamed: the present one ends before the period, and the salary is added under "Basic Salary".
    await pool.query(`UPDATE payroll_employee_components pec SET effective_to = '2026-11-30' FROM payroll_components c
      WHERE c.id = pec.component_id AND c.name = 'Salary' AND pec.employee_id = $1`, [state.employee]);
    await earning('Basic Salary', 20000, '2026-12-01', '2026-12-15');
    expect((await overtime(10, [part('01', '15', 20000, 10)], 10)).statusCode).toBe(200);
    expect(await lineErrors()).toBe('');
    expect(await approval()).toBeNull();
  });
});

