/**
 * A salaried employee's work on a public holiday (migration 1082) through the real chain: PUT /api/payroll/runs/[id]/inputs
 * with { employeeId, holiday }. BCEA s18(2)(b), s18(3): what is owed on top of the salary is worked out on the server and
 * stored one row a holiday date. December 2026: 16 Dec (Wednesday), 25 Dec (Friday), 26 Dec (Saturday).
 * R20 000 over 40 hours a week = R115.3846... an hour. Disposable fixture DB only.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { inputsFixture } from './payrun-period-inputs.helpers';
import { calculatedRun } from './w3-01-payroll.helpers';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
const fx = inputsFixture(pool);
const { state, put, line } = fx;
let dec = '';

type Held = { hoursWorked: number; ordinaryDay: boolean } | null;
const holiday = (date: string, hoursWorked: number | null, ordinaryDay = true, expected: Held = null, employeeId = state.employee, run = dec) =>
  put(run, { employeeId, holiday: { date, hoursWorked, ordinaryDay, expected } });
const stored = async () => (await pool.query(
  `SELECT holiday_date::text AS date, holiday_hours_worked::float8 AS worked, holiday_day_hours::float8 AS day, holiday_ordinary_day AS ordinary,
          quantity::float8 AS quantity, rate_multiplier::float8 AS multiplier, amount::float8 AS amount
     FROM payroll_employee_components WHERE employee_id = $1 AND holiday_date IS NOT NULL ORDER BY holiday_date`, [state.employee])).rows;

beforeAll(fx.setUp);
beforeEach(async () => {
  await fx.freshCompany();
  await pool.query('UPDATE payroll_employees SET hours_per_week = 40, hours_per_day = 8 WHERE id = $1', [state.employee]);
  dec = await calculatedRun(fx.call, 12);
});
afterEach(fx.dropCompany);
afterAll(fx.tearDown);

describe('public holiday work of a salaried employee', () => {
  it('a full ordinary day adds one day; a Saturday holiday adds a day and the hours worked; each date is its own row', async () => {
    expect((await holiday('2026-12-25', 8)).statusCode).toBe(200);
    const res = await holiday('2026-12-26', 6, false);
    expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
    expect(await stored()).toEqual([
      { date: '2026-12-25', worked: 8, day: 8, ordinary: true, quantity: 8, multiplier: 1, amount: 923.08 },
      { date: '2026-12-26', worked: 6, day: 8, ordinary: false, quantity: 14, multiplier: 1, amount: 1615.38 },
    ]);
    expect((await line(dec)).gross).toBe(22538.46);
    const inputs = (res.body.data as unknown as { inputs: { holiday: { dates: string[]; rows: unknown[] }; units: { rows: unknown[]; conflicts: unknown[] } } }).inputs;
    expect(inputs.holiday.dates).toEqual(['2026-12-16', '2026-12-25', '2026-12-26']);
    expect(inputs.holiday.rows).toHaveLength(2);
    expect([inputs.units.rows, inputs.units.conflicts]).toEqual([[], []]);
  });

  it('changes and removes only what the grid last showed', async () => {
    await holiday('2026-12-25', 8);
    expect((await holiday('2026-12-25', 9)).statusCode).toBe(409);
    expect((await holiday('2026-12-25', 10, true, { hoursWorked: 8, ordinaryDay: false })).statusCode).toBe(409);
    expect((await stored())[0]).toMatchObject({ worked: 8, amount: 923.08 });
    expect((await holiday('2026-12-25', 10, true, { hoursWorked: 8, ordinaryDay: true })).statusCode).toBe(200);
    expect((await stored())[0]).toMatchObject({ worked: 10, quantity: 10, amount: 1153.85 });
    expect((await holiday('2026-12-25', null, true, { hoursWorked: 10, ordinaryDay: true })).statusCode).toBe(200);
    expect(await stored()).toEqual([]);
    expect((await line(dec)).gross).toBe(20000);
  });

  it('refuses before any write: not a holiday, outside the period, another company, no hours a day, paid by the hour', async () => {
    expect((await holiday('2026-12-24', 8)).statusCode).toBe(400);
    expect((await holiday('2026-09-24', 8)).statusCode).toBe(400);
    expect((await holiday('2026-12-25', 8, true, null, state.employeeB)).statusCode).toBe(400);
    expect((await holiday('2026-12-25', 8, true, null, state.employeeB, state.runB)).statusCode).toBe(404);
    expect((await holiday('2026-12-25', 25)).statusCode).toBe(400);
    await pool.query('UPDATE payroll_employees SET hours_per_day = NULL WHERE id = $1', [state.employee]);
    const noDay = await holiday('2026-12-25', 8);
    expect([noDay.statusCode, JSON.stringify(noDay.body).includes('hours a day')]).toEqual([400, true]);
    await pool.query(`UPDATE payroll_employees SET pay_basis = 'hourly', hourly_rate = 100, hours_per_day = 8 WHERE id = $1`, [state.employee]);
    expect((await holiday('2026-12-25', 8)).statusCode).toBe(400);
    expect(await stored()).toEqual([]);
  });

  it('the database allows a 1x multiplier only on a holiday row, and one live row an employee and date', async () => {
    await holiday('2026-12-25', 8);
    const insert = (cols: string, values: string) => pool.query(
      `INSERT INTO payroll_employee_components (employee_id, component_id, amount, quantity, quantity_unit, effective_from, effective_to, is_recurring${cols})
       VALUES ($1, $2, 1, 1, 'hour', '2026-12-01', '2026-12-31', FALSE${values})`, [state.employee, state.comp.overtime]);
    await expect(insert(', rate_multiplier', ', 1.0')).rejects.toThrow(/payroll_employee_components_holiday_work/);
    await expect(insert(', rate_multiplier, holiday_date', `, 1.5, '2026-12-16'`)).rejects.toThrow(/payroll_employee_components_holiday_work/);
    await expect(insert(', rate_multiplier, holiday_date, holiday_hours_worked, holiday_day_hours, holiday_ordinary_day', `, 1.0, '2026-12-25', 8, 8, TRUE`))
      .rejects.toThrow(/uq_payroll_component_holiday_date/);
  });

  // The calculation reads the stored row back: these fail if its query drops the holiday columns, which mocked rows cannot show.
  it('the calculated line carries the holiday, and warns above the earnings threshold on a day not ordinarily worked', async () => {
    await pool.query(`UPDATE payroll_employee_components SET amount = 30000 WHERE employee_id = $1 AND is_recurring`, [state.employee]);
    expect((await holiday('2026-12-26', 6, false)).statusCode).toBe(200);
    const l = await line(dec);
    expect(l.component_breakdown.find((i: { sarsSourceCode: string }) => i.sarsSourceCode === '3607')).toMatchObject({
      componentName: 'Overtime: public holiday worked 26 Dec 2026', quantity: 14, rateMultiplier: 1,
      holiday: { date: '2026-12-26', hoursWorked: 6, dayHours: 8, ordinaryDay: false },
    });
    const codes = l.validation_results.map((v: { code: string }) => v.code);
    expect(codes).toContain('HOLIDAY_ABOVE_BCEA_THRESHOLD');
    expect(codes).not.toContain('OVERTIME_ABOVE_BCEA_THRESHOLD');
  });

  it('ETI counts the hours worked beyond the day, not the hours paid on top (ETI Act s7(5))', async () => {
    // Born 2005, employed from June 2026, R4 000 over 30 hours a week (130 a month): 10 hours on an ordinary 8 hour day are
    // 2 extra hours, 132 in all. The R1 500 flat band of the first 12 months is apportioned: 1500 x 132 / 160.
    await pool.query(`UPDATE payroll_employees SET date_of_birth = '2005-03-01', start_date = '2026-06-01', id_number = '0503015009080', hours_per_week = 30 WHERE id = $1`, [state.employee]);
    await pool.query(`UPDATE payroll_employee_components SET amount = 4000 WHERE employee_id = $1 AND is_recurring`, [state.employee]);
    expect((await holiday('2026-12-25', 10)).statusCode).toBe(200);
    expect(Number((await pool.query('SELECT eti FROM payroll_run_lines WHERE run_id = $1 AND employee_id = $2', [dec, state.employee])).rows[0]!.eti)).toBe(1237.5);
  });

  // R21 000 basic and R3 000 more: R288 000 a year where the R3 000 is pay (above R269 600.90), R252 000 where it is an
  // employer's contribution, which the earnings threshold leaves out.
  const withExtra = async (code: string) => {
    const extra = await fx.addComponent(state.coA, `Extra ${code}`, code, 'earning', true);
    await pool.query(`UPDATE payroll_employee_components SET amount = 21000 WHERE employee_id = $1 AND is_recurring`, [state.employee]);
    await fx.addRow(extra, 3000, '2026-01-01', null, true);
  };
  const codesOnLine = async () => (await line(dec)).validation_results.map((v: { code: string }) => v.code);
  const EXTRAS: Array<[string, boolean]> = [['3810', false], ['3817', false], ['3825', false], ['3828', false], ['3606', true]];

  it.each(EXTRAS)('with R3 000 of %s, the panel and the holiday line say above the threshold: %s', async (code, above) => {
    await withExtra(code);
    const res = await holiday('2026-12-26', 6, false);
    expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
    const inputs = (res.body.data as unknown as { inputs: { holiday: { employees: Array<{ aboveThreshold: boolean }> } } }).inputs;
    expect([inputs.holiday.employees[0]!.aboveThreshold, (await codesOnLine()).includes('HOLIDAY_ABOVE_BCEA_THRESHOLD')]).toEqual([above, above]);
  });

  it.each(EXTRAS)('with R3 000 of %s, the overtime warning says above the threshold: %s', async (code, above) => {
    await withExtra(code);
    const res = await put(dec, { employeeId: state.employee, units: { kind: 'overtime', multiplier: 1.5, quantity: 8, ratePerKm: null, expectedQuantity: null } });
    expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
    expect((await codesOnLine()).includes('OVERTIME_ABOVE_BCEA_THRESHOLD')).toBe(above);
  });

  it('2x hours in a period with a public holiday warn on the line', async () => {
    const res = await put(dec, { employeeId: state.employee, units: { kind: 'overtime', multiplier: 2, quantity: 8, ratePerKm: null, expectedQuantity: null } });
    expect(res.statusCode).toBe(200);
    expect((await line(dec)).validation_results.map((v: { code: string }) => v.code)).toContain('DOUBLE_TIME_IN_HOLIDAY_PERIOD');
  });
});
