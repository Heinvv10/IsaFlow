/**
 * An off-cycle run works out the month's ETI again over the regular run's stored lines. A holiday item there is the hours
 * OWED on top of the salary; only those worked beyond the day are hours worked (ETI Act s7(5)), so the stored item's own
 * holiday facts must be carried over. December 2026. Disposable fixture DB only.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import offCycle from '../../pages/api/payroll/runs/off-cycle';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { inputsFixture } from './payrun-period-inputs.helpers';
import { calculatedRun, type Route } from './w3-01-payroll.helpers';

// An off-cycle run is paid today or later, in its own month.
vi.useFakeTimers({ now: new Date('2026-12-28T08:00:00Z'), shouldAdvanceTime: true, toFake: ['Date'] });

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
const fx = inputsFixture(pool);
const { state, put } = fx;

beforeAll(async () => {
  await fx.setUp();
  await fx.freshCompany();
});
afterAll(async () => {
  await pool.query('DELETE FROM payroll_off_cycle_employees WHERE company_id = $1', [state.coA]);
  await fx.dropCompany();
  await fx.tearDown();
  vi.useRealTimers();
});

const etiOf = async (run: string) => Number((await pool.query('SELECT eti FROM payroll_run_lines WHERE run_id = $1 AND employee_id = $2', [run, state.employee])).rows[0]!.eti);

describe('ETI on an off-cycle run after holiday work', () => {
  it('counts the holiday hours as the regular run did, so a small bonus adds no ETI', async () => {
    // Born 2005, employed from June 2026, R4 000 over 30 hours a week (130 a month) and 10 hours on an ordinary 8 hour
    // holiday: 132 hours, so R1 500 x 132 / 160. Taken as 10 hours worked on top it would be 140 hours and R1 312.50.
    await pool.query(`UPDATE payroll_employees SET date_of_birth = '2005-03-01', start_date = '2026-06-01', id_number = '0503015009080',
      hours_per_week = 30, hours_per_day = 8 WHERE id = $1`, [state.employee]);
    await pool.query(`UPDATE payroll_employee_components SET amount = 4000 WHERE employee_id = $1 AND is_recurring`, [state.employee]);
    const bonus = await fx.addComponent(state.coA, 'Annual bonus', '3605', 'earning', true);
    const approve = async (run: string) => {
      const plan = await fx.preview(run);
      const done = await fx.doApprove(run, (plan.body.data as { planHash: string }).planHash);
      expect(done.statusCode, JSON.stringify(done.body)).toBe(200);
    };
    // ETI carries forward month by month: the period's earlier months are approved first.
    for (const { id } of (await pool.query(`SELECT id FROM payroll_run_headers WHERE company_id = $1 AND status = 'calculated' ORDER BY period_year, period_month`,
      [state.coA])).rows as Array<{ id: string }>) {
      expect((await fx.recalculate(id)).statusCode).toBe(200); // the employee changed since it was calculated
      await approve(id);
    }
    const dec = await calculatedRun(fx.call, 12);
    const held = await put(dec, { employeeId: state.employee, holiday: { date: '2026-12-25', hoursWorked: 10, ordinaryDay: true, expected: null } });
    expect(held.statusCode, JSON.stringify(held.body)).toBe(200);
    expect(await etiOf(dec)).toBe(1237.5);
    await approve(dec);
    const made = await fx.call(offCycle as Route, 'POST', '/api/payroll/runs/off-cycle', undefined, {
      body: { month: 12, year: 2026, reason: 'bonus', runDate: '2026-12-29', employees: [{ employeeId: state.employee, componentId: bonus, amount: 100 }] },
    });
    expect(made.statusCode, JSON.stringify(made.body)).toBe(201);
    const extra = String(made.body.data!.id);
    const calc = await fx.recalculate(extra);
    expect(calc.statusCode, JSON.stringify(calc.body)).toBe(200);
    expect(await etiOf(extra)).toBe(0);
  });
});
