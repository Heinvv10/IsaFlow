/**
 * FibreFlow overtime into a pay period whose basic salary changes (#1662, migration 1086): the dates of the lines fill the
 * parts themselves. A monthly salary of R20 000 over 40 hours a week on the November 2026 run, raised to R25 000 from the
 * 5th. Fixture: payroll-external-hours.helpers.ts. Disposable DB only.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { externalHoursFixture } from './payroll-external-hours.helpers';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
const h = externalHoursFixture(pool);
const { state, line, body, post, cells } = h;

const ok = (res: Awaited<ReturnType<typeof post>>) => { expect(res.statusCode, JSON.stringify(res.body)).toBe(200); return res.body.data!; };
const basicId = async () => (await pool.query(
  "SELECT id FROM payroll_components WHERE company_id = $1 AND name = 'Basic Salary'", [state.coA])).rows[0]!.id as string;
const salary = async (amount: number, from: string, to: string | null) => h.fx.addRow(await basicId(), amount, from, to, true);
const raise = async () => {
  await pool.query(`UPDATE payroll_employee_components SET effective_to = '2026-11-04' WHERE employee_id = $1 AND is_recurring`, [state.employee]);
  await salary(25000, '2026-11-05', null);
  await h.fx.recalculate(state.nov);
};
const split = async () => (await pool.query(
  `SELECT overtime_split FROM payroll_employee_components WHERE employee_id = $1 AND rate_multiplier = 1.5`, [state.employee])).rows[0]?.overtime_split;
const hoursOfParts = async () => ((await split()) as Array<{ from: string; hours: number }>).map((p) => [p.from, p.hours]);
const week = () => [line('2026-11-03', 'overtime', 2), line('2026-11-06', 'overtime', 1)];

beforeAll(h.fx.setUp);
beforeEach(async () => {
  await h.each();
  await pool.query(`UPDATE payroll_employees SET pay_basis = 'monthly', hourly_rate = NULL WHERE id = $1`, [state.employee]);
  await salary(20000, '2020-01-01', null);
  await h.fx.recalculate(state.nov);
});
afterEach(h.drop);
afterAll(h.fx.tearDown);

describe('overtime from FibreFlow where the basic changes in the period', () => {
  it('is split by the dates of the lines, each part at its own rate', async () => {
    await raise();
    expect(ok(await post(body(week()))).sent).toBe(1);
    expect(await hoursOfParts()).toEqual([['2026-11-01', 2], ['2026-11-05', 1]]);
    // 2 x 115.38 x 1.5 = 346.14; 1 x 144.23 x 1.5 = 216.35 (to the cent, half up)
    expect(await cells()).toEqual([{ code: '3607', quantity: 3, amount: 562.49, multiplier: 1.5 }]);
  });

  it('a raise captured after the push blocks the run until the week is locked again, which fills the parts', async () => {
    ok(await post(body(week())));
    expect(await split()).toBeNull();
    await raise();
    expect(JSON.stringify((await h.fx.line(state.nov)).validation_results)).toContain('OVERTIME_SPLIT_NEEDED');
    ok(await post(body(week(), 2)));
    expect(await hoursOfParts()).toEqual([['2026-11-01', 2], ['2026-11-05', 1]]);
    expect(JSON.stringify((await h.fx.line(state.nov)).validation_results)).not.toContain('OVERTIME_SPLIT_NEEDED');
  });

  it('a day with no basic holds the worker with the reason, and nothing of theirs is priced on anything else', async () => {
    await pool.query(`UPDATE payroll_employee_components SET effective_to = '2026-11-04' WHERE employee_id = $1 AND is_recurring`, [state.employee]);
    await h.fx.recalculate(state.nov);
    const data = ok(await post(body(week())));
    expect(data.held).toBe(1);
    expect(String(data.workers![0]!.reason)).toMatch(/on \d+ \S+ 2026 cannot be priced: Basic Salary is not in force on/);
    expect(await cells()).toEqual([]);
  });
});
