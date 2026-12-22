/**
 * Wave 7 FW2 (review round 2): two weekly runs paid in one pay-day slot (Sunday 10 and Monday 11 May 2026), calculated at
 * the same time on separate connections. Calculate holds the company's approval lock, so one of them sees the other's
 * line and the slot of an IRP3(c) employee is withheld once. Committed rows, removed after.
 */
import { afterAll, beforeAll, expect, it } from 'vitest';
import { Pool } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { seedTenant, type Tenant } from './w6-fqb1.helpers';
import { cleanPayrollCompanies } from './w3-01-payroll.helpers';
import { seedWeekly, weeklyRun } from './w6-fqc.helpers';
import { insertDirective } from './w5-dr.helpers';
import { als } from '@/lib/als';
import { calculatePayrollRun } from '@/modules/accounting/services/payroll/payrollRunService';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
let A: Tenant;
beforeAll(async () => { A = await seedTenant(pool, 'W7 FW2 irp3c concurrent'); });
afterAll(async () => {
  try {
    await pool.query('DELETE FROM tax_directives WHERE company_id = $1', [A.company]);
    await pool.query('DELETE FROM payroll_employee_components WHERE employee_id IN (SELECT id FROM payroll_employees WHERE company_id = $1)', [A.company]);
    await cleanPayrollCompanies(pool, [A.company]);
    await pool.query('DELETE FROM users WHERE id = $1', [A.user]);
  } finally { await pool.end(); }
});

/** Calculate in its own request transaction, committed. */
async function calculate(run: string): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await als.run({ client, userId: A.user, companyId: A.company, claims: { sub: A.user } } as never, () => calculatePayrollRun(run, A.company));
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally { client.release(); }
}

it('two runs paid in one slot, calculated together: the slot is withheld once, every time', async () => {
  const seed = await pool.connect();
  let big = '';
  const runs: string[] = [];
  try {
    ({ big } = await seedWeekly(seed, A));
    await insertDirective(pool, A.company, big, { type: 'fixed_amount', amount: 2500, effective: '2026-03-01', expiry: null });
    for (const [days, payDate] of [[['2026-05-04', '2026-05-10'], '2026-05-10'], [['2026-05-11', '2026-05-17'], '2026-05-11']] as const) {
      const id = await weeklyRun(seed, A, days, 5);
      await seed.query('UPDATE payroll_run_headers SET run_date = $2::date WHERE id = $1', [id, payDate]);
      runs.push(id);
    }
  } finally { seed.release(); }
  for (let i = 0; i < 6; i += 1) {
    await pool.query('DELETE FROM payroll_run_lines WHERE run_id = ANY($1)', [runs]);
    await Promise.all(runs.map(calculate));
    const paye = (await pool.query('SELECT paye::float8 AS p FROM payroll_run_lines WHERE run_id = ANY($1) AND employee_id = $2 ORDER BY 1', [runs, big])).rows.map((r) => r.p);
    expect(paye).toEqual([0, 576.92]);
  }
}, 240_000);
