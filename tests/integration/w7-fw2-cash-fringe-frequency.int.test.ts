/**
 * Wave 7 FW2, on real Postgres, two tenants: a hand-assigned 38xx earning outside NON_CASH_WHEN_ASSIGNED (employerContributions:
 * 3810, 3817, 3825 and 3828) is refused for a weekly or fortnightly employee:
 *  - calculate: tenant A's weekly run with a stored R100 of 3804 (then of 3802) names the employee and writes no line. So
 *    does a recurring 3804, or 3801, that a pay package cut on the Wednesday (superseded_at): the run would still pay its
 *    share to the cut. A row that starts after the week, a cancelled row, a once-off a package cut and a 38xx deduction do
 *    not refuse it, and none of them is paid;
 *  - tenant B's fortnightly run at 10x, a later window (August), with a R1 000 3810 calculates: gross stays the R60 000 salary (the benefit
 *    is taxed, not paid), and tenant A's 3804 does not refuse it;
 *  - assignment: 3804 and 3802 are refused before the write, a 3810 is written;
 *  - a move from monthly to weekly or fortnightly pay is refused with a 3804, and with a loan benefit beside it names both.
 * Each case runs in its own transaction and rolls back (w6-fqb1.helpers twoRunsInMonth).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool, type PoolClient } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { dropTenants, seedTenant, twoRunsInMonth, type Tenant } from './w6-fqb1.helpers';
import { line, seedWeekly, weeklyRun } from './w6-fqc.helpers';
import { calculatePayrollRun } from '@/modules/accounting/services/payroll/payrollRunService';
import { assignComponentToEmployee } from '@/modules/accounting/services/payroll/payrollEmployeeComponentService';
import { setEmployeePayFrequency } from '@/modules/accounting/services/payroll/payrollEmployeePayFrequency';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
let A: Tenant;
let B: Tenant;
let c: PoolClient;

beforeAll(async () => { A = await seedTenant(pool, 'W7 FW2 cash A'); B = await seedTenant(pool, 'W7 FW2 cash B'); });
afterAll(async () => { try { await dropTenants(pool, [A, B]); } finally { await pool.end(); } });

const actor = (t: Tenant) => ({ userId: t.user, channel: 'rest' as const });
const component = async (t: Tenant, code: string, type = 'earning') => String((await c.query(
  `INSERT INTO payroll_components (company_id, name, sars_source_code, component_type) VALUES ($1, $2, $3, $4) RETURNING id`,
  [t.company, `Benefit ${code} ${type}`, code, type])).rows[0].id);
const row = async (employee: string, comp: string, amount: number, from = '2026-01-01') => String((await c.query(
  `INSERT INTO payroll_employee_components (employee_id, component_id, amount, effective_from) VALUES ($1, $2, $3, $4::date) RETURNING id`,
  [employee, comp, amount, from])).rows[0].id);
const outcome = (p: Promise<unknown>) => p.then(() => 'ok', (e: unknown) => (e as Error).message);
const CASH = "would be paid out as cash, so it can't be given on weekly or fortnightly pay yet";

describe('FW2: a 38xx outside NON_CASH_WHEN_ASSIGNED is refused on weekly and fortnightly pay', () => {
  it('calculate refuses tenant A\'s stored 3804 and 3802, naming the employee, with no line; tenant B\'s 3810 calculates and is not paid', async () => {
    const got = await twoRunsInMonth(pool, A, async (cl) => { c = cl; }, async () => {
      const a = await seedWeekly(c, A);
      const run = await weeklyRun(c, A, ['2026-06-06', '2026-06-12']);
      const lines = async () => Number((await c.query('SELECT count(*) FROM payroll_run_lines WHERE run_id = $1', [run])).rows[0].count);
      const meals = await component(A, '3804');
      const mealsRow = await row(a.big, meals, 100);
      const with3804 = [await outcome(calculatePayrollRun(run, A.company)), await lines()];
      // Tenant B while tenant A's 3804 stands.
      const b = await seedWeekly(c, B);
      await c.query(`UPDATE payroll_employees SET pay_frequency = 'fortnightly' WHERE id = $1`, [b.big]);
      await c.query('UPDATE payroll_employee_components SET amount = 60000 WHERE employee_id = $1', [b.big]);
      await row(b.big, await component(B, '3810'), 1000);
      const runB = String((await c.query(
        `INSERT INTO payroll_run_headers (company_id, period_month, period_year, status, pay_frequency, period_start, period_end)
         VALUES ($1, 8, 2026, 'draft', 'fortnightly', '2026-08-03', '2026-08-16') RETURNING id`, [B.company])).rows[0].id);
      const calcB = await outcome(calculatePayrollRun(runB, B.company));
      const lineB = await line(c, runB, b.big);

      await c.query('DELETE FROM payroll_employee_components WHERE id = $1', [mealsRow]);
      const carRow = await row(a.big, await component(A, '3802'), 100);
      const with3802 = [await outcome(calculatePayrollRun(run, A.company)), await lines()];
      await c.query('DELETE FROM payroll_employee_components WHERE id = $1', [carRow]);
      // As a pay package's supersede leaves a row: its end date moved to the day before the package, superseded_at stamped.
      const cut = async (id: string, to: string) => c.query(
        'UPDATE payroll_employee_components SET effective_to = $2::date, superseded_at = now() WHERE id = $1', [id, to]);
      const cutMidWeek: Array<[string, number]> = [];
      for (const comp of [meals, await component(A, '3801')]) {
        const id = await row(a.big, comp, 100);
        await cut(id, '2026-06-10');
        cutMidWeek.push([await outcome(calculatePayrollRun(run, A.company)), await lines()]);
        await c.query('DELETE FROM payroll_employee_components WHERE id = $1', [id]);
      }
      await row(a.big, meals, 100, '2026-06-13');
      const cancelled = await row(a.big, meals, 100, '2026-06-10');
      await c.query(`UPDATE payroll_employee_components SET effective_to = '2026-06-09' WHERE id = $1`, [cancelled]);
      const onceOff = await row(a.big, meals, 100, '2026-06-08');
      await c.query('UPDATE payroll_employee_components SET is_recurring = false, supersede_inferred = false WHERE id = $1', [onceOff]);
      await cut(onceOff, '2026-06-10');
      await row(a.big, await component(A, '3804', 'deduction'), 1);
      return { with3804, calcB, lineB, with3802, cutMidWeek, allowed: await outcome(calculatePayrollRun(run, A.company)), lineA: await line(c, run, a.big) };
    });
    const refused = `Refused: employees FQC-BIG have a hand-entered fringe benefit (a 38xx code) that ${CASH}: end it before this pay period starts on 6 Jun 2026`;
    for (const cash of [got.with3804, got.cutMidWeek[0]!]) expect(cash).toEqual([`${refused}.`, 0]);
    // The vehicle advice is for a 3802 alone (review round 1).
    expect(got.with3802).toEqual([`${refused}, and record the company vehicle (3802) of FQC-BIG on the employee profile.`, 0]);
    expect(got.cutMidWeek[1]).toEqual(["Refused: employees FQC-BIG have a 3801 low-interest loan benefit component, and loans aren't supported for weekly or fortnightly pay yet.", 0]);
    expect(got.calcB).toBe('ok');
    expect(got.lineB.gross).toBe(60000);
    expect(got.allowed).toBe('ok');
    expect(got.lineA.gross).toBe(6000);
  });

  it('assignment refuses a 3804 and a 3802 and writes nothing; a 3810 is written', async () => {
    const got = await twoRunsInMonth(pool, A, async (cl) => { c = cl; }, async () => {
      const a = await seedWeekly(c, A);
      const out: Record<string, [string, number]> = {};
      for (const code of ['3804', '3802', '3810']) {
        const comp = await component(A, code);
        const says = await outcome(assignComponentToEmployee(A.company, a.big, comp, 100, '2026-06-01', undefined, true, actor(A)));
        out[code] = [says, Number((await c.query('SELECT count(*) FROM payroll_employee_components WHERE component_id = $1', [comp])).rows[0].count)];
      }
      return out;
    });
    expect(got).toEqual({
      '3804': [`Employee FQC-BIG is paid weekly, and a hand-entered fringe benefit (code 3804) ${CASH}.`, 0],
      '3802': [`Employee FQC-BIG is paid weekly, and a hand-entered fringe benefit (code 3802) ${CASH}. Record the vehicle on the employee profile instead.`, 0],
      '3810': ['ok', 1],
    });
  });

  it('a move from monthly to weekly is refused with a 3804, and names a loan benefit beside it', async () => {
    const got = await twoRunsInMonth(pool, A, async (cl) => { c = cl; }, async () => {
      const id = String((await c.query(`INSERT INTO payroll_employees (company_id, employee_number, first_name, last_name, start_date, date_of_birth, tax_number, pay_frequency)
        VALUES ($1, 'FW2-M1', 'Mia', 'Meals', '2020-01-01', '1985-01-01', '0123456789', 'monthly') RETURNING id`, [A.company])).rows[0].id);
      const move = (to: 'weekly' | 'fortnightly' = 'weekly') => outcome(setEmployeePayFrequency(A.company, id, to, actor(A), true, '2026-03-01'));
      await row(id, await component(A, '3804'), 100);
      const cash = await move();
      const fortnight = await move('fortnightly');
      await row(id, await component(A, '3801'), 100);
      const both = await move();
      return { cash, fortnight, both, bothFortnight: await move('fortnightly'), frequency: (await c.query('SELECT pay_frequency FROM payroll_employees WHERE id = $1', [id])).rows[0].pay_frequency };
    });
    const benefit = `Mia Meals has a hand-entered fringe benefit (a 38xx code) that ${CASH}.`;
    expect(got).toEqual({
      cash: `${benefit} End it first (its last day no later than 22 Feb 2026), or keep Mia Meals monthly.`,
      // No fortnight start is set: the earlier of the two weeks it could start in, from Monday 16 February.
      fortnight: `${benefit} End it first (its last day no later than 15 Feb 2026), or keep Mia Meals monthly.`,
      both: `Mia Meals has a 3801 loan benefit, and loans aren't supported for weekly or fortnightly pay yet. ${benefit} End them first (their last day no later than 22 Feb 2026), or keep Mia Meals monthly.`,
      bothFortnight: `Mia Meals has a 3801 loan benefit, and loans aren't supported for weekly or fortnightly pay yet. ${benefit} End them first (their last day no later than 15 Feb 2026), or keep Mia Meals monthly.`,
      frequency: 'monthly',
    });
  });
});
