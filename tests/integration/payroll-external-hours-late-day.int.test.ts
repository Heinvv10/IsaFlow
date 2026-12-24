/**
 * A held December day added to January's run for a salaried worker (#1662, B4): priced on the salary in force on that day, as
 * a part of its own beside January's, and nothing in the approved December run changes. Fixture:
 * payroll-external-hours.helpers.ts, the employee made salaried (40 hours a week) with dated Basic Salary rows.
 * Disposable DB only.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import calculate from '../../pages/api/payroll/runs/[id]/calculate';
import createRun from '../../pages/api/payroll/runs/index';
import runHeld from '../../pages/api/payroll/runs/[id]/external-hours';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { externalHoursFixture } from './payroll-external-hours.helpers';
import type { Route } from './w3-01-payroll.helpers';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
const h = externalHoursFixture(pool);
const { state, line, body, post } = h;

const PERIOD = { start: '2026-12-28', end: '2027-01-03' };
const LOCK = `ff-week:${PERIOD.start}`;
const DEC_DAY = '2026-12-30';
const dec30 = { from: DEC_DAY, to: DEC_DAY, basic: 20000, hours: 2 };
type Salary = Array<[amount: number, from: string, to: string | null]>;

async function salaried(rows: Salary) {
  await pool.query(`UPDATE payroll_employees SET pay_basis = 'monthly', hourly_rate = NULL, hours_per_week = 40 WHERE id = $1`, [state.employee]);
  const basic = (await pool.query(`SELECT id FROM payroll_components WHERE company_id = $1 AND sars_source_code = '3601' AND name = 'Basic Salary'`,
    [state.coA])).rows[0]!.id;
  await pool.query('DELETE FROM payroll_employee_components WHERE employee_id = $1 AND component_id = $2', [state.employee, basic]);
  for (const [amount, from, to] of rows) await h.fx.addRow(basic, amount, from, to, true);
}

async function calculatedRun(year: number, month: number): Promise<string> {
  const made = await h.fx.call(createRun as Route, 'POST', '/api/payroll/runs', undefined, { body: { month, year } });
  expect(made.statusCode, JSON.stringify(made.body)).toBe(201);
  const id = String(made.body.data!.id);
  expect((await h.fx.call(calculate as Route, 'POST', `/api/payroll/runs/${id}/calculate`, id)).statusCode).toBe(200);
  return id;
}

/** December approved, January open, the week pushed: the December day is held. `janHours` 0 sends no January line. */
async function heldFromApprovedDecember(salary: Salary, janHours: number) {
  await salaried(salary);
  const december = await calculatedRun(2026, 12);
  expect((await h.fx.doApprove(december, (await h.fx.preview(december)).body.data!.planHash)).statusCode).toBe(200);
  const january = await calculatedRun(2027, 1);
  const lines = [line(DEC_DAY, 'overtime', 2), ...(janHours > 0 ? [line('2027-01-02', 'overtime', janHours)] : [])];
  expect((await post(body(lines, 1, LOCK, PERIOD))).statusCode).toBe(200);
  return { december, january };
}

const add = (run: string) => h.fx.call(runHeld as Route, 'POST', `/api/payroll/runs/${run}/external-hours`, run, {
  body: { day: { lockId: LOCK, version: 1, employeeId: state.employee, workDate: DEC_DAY, hourType: 'overtime', hours: 2, action: 'add' } },
});
const januaryRow = async () => (await pool.query(
  `SELECT quantity::float8 AS quantity, amount::float8 AS amount, overtime_split AS split FROM payroll_employee_components
    WHERE employee_id = $1 AND rate_multiplier = 1.5 AND effective_from = '2027-01-01'`, [state.employee])).rows;
const decemberAsStored = async (run: string) => ({
  rows: (await pool.query(
    `SELECT id, quantity, amount, overtime_split FROM payroll_employee_components
      WHERE employee_id = $1 AND NOT is_recurring AND effective_from <= '2026-12-31' ORDER BY id`, [state.employee])).rows,
  lines: (await pool.query('SELECT * FROM payroll_run_lines WHERE run_id = $1 ORDER BY id', [run])).rows,
});
const overtimeErrors = async (run: string) => JSON.stringify((await pool.query(
  'SELECT validation_results FROM payroll_run_lines WHERE run_id = $1 AND employee_id = $2', [run, state.employee])).rows)
  .includes('OVERTIME_SPLIT_NEEDED');

async function addsAndLeavesDecember(december: string, january: string) {
  const closed = await decemberAsStored(december);
  const res = await add(january);
  expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
  expect(await decemberAsStored(december)).toEqual(closed);
  expect(await overtimeErrors(january)).toBe(false);
  return januaryRow();
}

beforeAll(h.fx.setUp);
beforeEach(h.each);
afterEach(h.drop);
afterAll(h.fx.tearDown);

describe('a December day of a salaried worker added to January', () => {
  it('a raise on 1 January: December\'s salary for the day, January\'s for January, in one row', async () => {
    const { december, january } = await heldFromApprovedDecember([[20000, '2020-01-01', '2026-12-31'], [25000, '2027-01-01', null]], 2);
    // 20 000 and 25 000 over 40 hours a week: R115.38 and R144.23 an hour, at 1.5x.
    expect(await addsAndLeavesDecember(december, january)).toEqual([{ quantity: 4, amount: 778.83, split: [
      dec30, { from: '2027-01-01', to: '2027-01-31', basic: 25000, hours: 2 },
    ] }]);
  });

  it('a raise mid-January: the day keeps its own part beside January\'s two', async () => {
    const { december, january } = await heldFromApprovedDecember([[20000, '2020-01-01', '2027-01-14'], [25000, '2027-01-15', null]], 1);
    expect((await addsAndLeavesDecember(december, january))[0]!.split).toEqual([
      dec30, { from: '2027-01-01', to: '2027-01-14', basic: 20000, hours: 1 }, { from: '2027-01-15', to: '2027-01-31', basic: 25000, hours: 0 },
    ]);
  });

  it('a basic that ended on 31 December still prices the December day', async () => {
    const { december, january } = await heldFromApprovedDecember([[20000, '2020-01-01', '2026-12-31']], 0);
    expect(await addsAndLeavesDecember(december, january)).toEqual([{ quantity: 2, amount: 346.14, split: [dec30] }]);
  });
});
