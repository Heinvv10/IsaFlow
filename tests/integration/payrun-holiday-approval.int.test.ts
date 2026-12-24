/**
 * The one check on public holiday work (payrollRunHolidayCheck): at approval every live holiday row of the month must be on
 * its employee's stored line with exactly the amount today's data gives, and a calculation says the same on the line. Also the
 * basic salary a holiday is priced on, recapture and removal. December 2026; R20 000 basic. Disposable fixture DB only.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { runLinesRefusal } from '../../src/modules/accounting/services/payroll/payrollRunRecalcGate';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { inputsFixture } from './payrun-period-inputs.helpers';
import { calculatedRun } from './w3-01-payroll.helpers';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
const fx = inputsFixture(pool);
const { state, put, line } = fx;
let dec = '';

const DATE = '2026-12-25';
type Held = { hoursWorked: number; ordinaryDay: boolean } | null;
const eightHours = { hoursWorked: 8, ordinaryDay: true };
const holiday = (hoursWorked: number | null, expected: Held = null, date = DATE) =>
  put(dec, { employeeId: state.employee, holiday: { date, hoursWorked, ordinaryDay: true, expected } });
const capture = async (date = DATE) => {
  const res = await holiday(8, null, date);
  expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
};
const captureAgain = async () => {
  const gone = await holiday(null, eightHours);
  expect(gone.statusCode, JSON.stringify(gone.body)).toBe(200);
  await capture();
};
const stored = async () => (await pool.query(
  `SELECT amount::float8 AS amount, effective_from::text AS "from", effective_to::text AS "to"
     FROM payroll_employee_components WHERE employee_id = $1 AND holiday_date IS NOT NULL ORDER BY holiday_date`, [state.employee])).rows;
const refusal = () => runLinesRefusal(state.coA, dec);
const onLine = async () => ((await line(dec)).validation_results as Array<{ code: string; severity: string; message: string }>)
  .filter((v) => v.code === 'HOLIDAY_TERMS_CHANGED').map((v) => v.message).join(' ');
const employee = (set: string) => pool.query(`UPDATE payroll_employees SET ${set} WHERE id = $1`, [state.employee]);
const basic = (set: string) => pool.query(`UPDATE payroll_employee_components SET ${set} WHERE employee_id = $1 AND is_recurring`, [state.employee]);
const recalculate = async () => expect((await fx.recalculate(dec)).statusCode).toBe(200);
const overtime = (active: boolean) => pool.query('UPDATE payroll_components SET is_active = $2 WHERE id = $1', [state.comp.overtime, active]);

beforeAll(fx.setUp);
beforeEach(async () => {
  await fx.freshCompany();
  await employee('hours_per_week = 40, hours_per_day = 8');
  dec = await calculatedRun(fx.call, 12);
});
afterEach(fx.dropCompany);
afterAll(fx.tearDown);

describe('the stored amount against today\'s data', () => {
  it.each([
    ['the working week was corrected', () => employee('hours_per_week = 45')],
    ['the length of the day changed', () => employee('hours_per_day = 9')],
    ['the pay went up after the hours were entered', () => basic('amount = 26000')],
  ])('refuses the approval and marks the line when %s, until the holiday is captured again', async (_case, change) => {
    await capture();
    expect(await refusal()).toBeNull();
    await change();
    // Before any recalculation too: an audited change of the employee's terms asks for one first.
    expect((await refusal())?.detail).toMatch(/capture the holiday again|recalculate this run/i);
    await recalculate();
    expect(await onLine()).toMatch(/capture the holiday again/i);
    expect((await refusal())?.code).toBe('holiday_terms_changed');
    await captureAgain();
    expect(await onLine()).toBe('');
    expect(await refusal()).toBeNull();
  });

  it('a raised salary is paid at the new rate once captured again', async () => {
    await capture();
    await basic('amount = 26000');
    await recalculate();
    await captureAgain();
    expect((await stored()).map((r) => r.amount)).toEqual([1200]);
  });

  it('R20 000 raised to R26 000 after capture: R923.08 is held where R1 200.00 is due, and the recalculation says so', async () => {
    await capture();
    await basic('amount = 26000');
    await recalculate();
    expect((await line(dec)).gross).toBe(26923.08);
    expect((await onLine()).replace(/\s/g, '')).toMatch(/capturedatR923[.,]08andtoday'sfiguresgiveR1200[.,]00/);
    expect((await refusal())?.code).toBe('holiday_terms_changed');
    await captureAgain();
    expect((await line(dec)).gross).toBe(27200);
    expect(await refusal()).toBeNull();
  });

  it('an earning switched off for a calculation and on again: recalculate before approving', async () => {
    await capture();
    await overtime(false);
    await recalculate(); // the run reads no row of an inactive earning
    await overtime(true);
    expect((await refusal())?.detail).toMatch(/recalculate this run/i);
    await recalculate();
    expect(await refusal()).toBeNull();
    expect((await line(dec)).gross).toBe(20923.08);
  });
});

describe('the stored line against the live rows', () => {
  it('refuses a row that came back after the calculation until the run is recalculated', async () => {
    await capture();
    const rows = 'UPDATE payroll_employee_components SET effective_to = $2 WHERE employee_id = $1 AND holiday_date IS NOT NULL';
    await pool.query(rows, [state.employee, '2026-11-30']); // cancelled
    await recalculate();
    await pool.query(rows, [state.employee, '2026-12-31']); // live again, unseen by the stored line
    expect((await refusal())?.detail).toMatch(/recalculate this run/i);
    await recalculate();
    expect(await refusal()).toBeNull();
  });
});

describe('the basic salary a holiday is priced on', () => {
  it('is the run\'s own component on that date: none in force then is refused, never another 3601 earning', async () => {
    const allowance = await fx.addComponent(state.coA, 'Shift allowance', '3601', 'earning', true);
    await basic(`effective_from = '2026-12-20'`);
    await fx.addRow(allowance, 1950, '2020-01-01', null, true);
    await recalculate();
    const res = await holiday(8, null, '2026-12-16');
    expect([res.statusCode, /Basic Salary/.test(JSON.stringify(res.body))], JSON.stringify(res.body)).toEqual([400, true]);
    expect(await stored()).toEqual([]);
    await capture(); // the 25th: the salary is in force
    expect((await stored()).map((r) => r.amount)).toEqual([923.08]);
  });
});

describe('capture and removal', () => {
  it('a capture that is refused after the cancelled row was removed changes nothing', async () => {
    await capture();
    await pool.query(`UPDATE payroll_employee_components SET effective_to = effective_from - 1 WHERE employee_id = $1 AND holiday_date IS NOT NULL`, [state.employee]);
    await recalculate();
    await pool.query(
      `INSERT INTO payroll_run_headers (company_id, period_year, period_month, period_start, period_end, pay_frequency, status)
       VALUES ($1, 2026, 12, '2026-12-07', '2026-12-13', 'weekly', 'approved')`, [state.coA]);
    const before = await stored();
    const res = await holiday(8);
    expect([res.statusCode, /already paid/.test(JSON.stringify(res.body))], JSON.stringify(res.body)).toEqual([400, true]);
    expect(await stored()).toEqual(before);
  });

  it('a date that is not in the calendar is a 400, not a database error', async () => {
    const res = await holiday(null, null, '2026-02-31');
    expect(res.statusCode, JSON.stringify(res.body)).toBe(400);
  });

  it('a run left with no lines still lists the row and removes it', async () => {
    await capture();
    await employee(`end_date = '2026-11-30'`);
    await recalculate();
    const read = (await fx.get(dec)).body.data as unknown as { inputs: { holiday: { rows: unknown[] } } };
    expect(read.inputs.holiday.rows).toHaveLength(1);
    const gone = await holiday(null, eightHours);
    expect(gone.statusCode, JSON.stringify(gone.body)).toBe(200);
    expect(await stored()).toEqual([]);
  });
});
