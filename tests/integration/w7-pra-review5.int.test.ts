/**
 * W29 review #1901 on 470ec58d, on real rows: a recurring earning that ends AFTER the employee's last day but before the
 * period's last day was paid R0. The last-day reader skipped it (it ended before the read day, not on the end date), the
 * ended-rows reader dropped it (`effective_to <= end_date`) and the pro-rata guard did not flag it, while the same row
 * left open-ended was paid its share. Now the ended-rows reader takes it and recurringShareOf clamps it to the last day.
 *  - monthly, last day Wed 15 July 2026 (11 working days employed): 10-20 July R2 200 pays 4/11 = R800, as the row open
 *    from 10 July does; 7-20 July pays 7/11 = R1 400 (the paid-run guard's variant: 6-14 and 7-20 both score 7/11, and the
 *    read now pays what the guard scored);
 *  - weekly, last day Wed 10 June 2026, week 6-12 June: 1-11 June pays the week, as an open-ended row does.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { cleanPayrollCompanies, seedPayrollCompany } from './w3-01-payroll.helpers';
import { calculatePayrollRun } from '@/modules/accounting/services/payroll/payrollRunService';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const co = crypto.randomUUID();
const jul = crypto.randomUUID();
const wk = crypto.randomUUID();
let salary = '';
const ids: Record<string, string> = {};

async function emp(num: string, end: string, amount: number, from: string, to: string | null, frequency = 'monthly') {
  const id = crypto.randomUUID();
  ids[num] = id;
  await pool.query(`INSERT INTO payroll_employees(id,company_id,employee_number,first_name,last_name,start_date,end_date,status,medical_aid_main_member,pay_frequency)
     VALUES($1,$2,$3,'L','A','2020-01-01',$4::date,'active',false,$5)`, [id, co, num, end, frequency]);
  await pool.query(
    `INSERT INTO payroll_employee_components(employee_id,component_id,amount,effective_from,effective_to,is_recurring,supersede_inferred)
     VALUES($1,$2,$3,$4::date,$5::date,true,false)`, [id, salary, amount, from, to]);
}

async function lineOf(run: string, num: string) {
  const r = (await pool.query('SELECT gross_pay::float8 AS g, validation_results AS v FROM payroll_run_lines WHERE run_id=$1 AND employee_id=$2', [run, ids[num]])).rows[0] as
    { g: number; v: Array<{ code: string }> };
  return { gross: r.g, flagged: r.v.some((x) => x.code === 'RECURRING_NEEDS_PRO_RATA') };
}

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-08-31T12:00:00+02:00'));
  await pool.query('INSERT INTO companies(id,name) VALUES($1,$2)', [co, 'W29 review on 470ec58d']);
  await seedPayrollCompany(pool, co, 20000);
  salary = String((await pool.query("SELECT id FROM payroll_components WHERE company_id=$1 AND name='Basic Salary'", [co])).rows[0].id);
  await emp('M-PAST-END', '2026-07-15', 2200, '2026-07-10', '2026-07-20');
  await emp('M-OPEN', '2026-07-15', 2200, '2026-07-10', null);
  await emp('M-7-20', '2026-07-15', 2200, '2026-07-07', '2026-07-20');
  await emp('W-PAST-END', '2026-06-10', 6000, '2026-06-01', '2026-06-11', 'weekly');
  await emp('W-OPEN', '2026-06-10', 6000, '2026-06-01', null, 'weekly');
  // June's weekly run first: July's SDL basis reads it.
  await pool.query(`INSERT INTO payroll_run_headers(id,company_id,period_month,period_year,status,pay_frequency,period_start,period_end)
    VALUES($1,$2,6,2026,'draft','weekly','2026-06-06','2026-06-12')`, [wk, co]);
  await calculatePayrollRun(wk, co);
  await pool.query("INSERT INTO payroll_run_headers(id,company_id,period_month,period_year,status) VALUES($1,$2,7,2026,'draft')", [jul, co]);
  await calculatePayrollRun(jul, co);
});

afterAll(async () => { vi.useRealTimers(); try { await cleanPayrollCompanies(pool, [co]); } finally { await pool.end(); } });

describe('a recurring row ending after the last day is paid its share to that day, as an open-ended row is', () => {
  it('monthly: 10-20 July with the last day 15 July pays 4/11 of R2 200, like the open row, unflagged', async () => {
    expect(await lineOf(jul, 'M-OPEN')).toEqual({ gross: 800, flagged: false });
    expect(await lineOf(jul, 'M-PAST-END')).toEqual({ gross: 800, flagged: false });
  });

  it('monthly: 7-20 July pays 7/11 of R2 200 (what the paid-run guard scores for it)', async () => {
    expect(await lineOf(jul, 'M-7-20')).toEqual({ gross: 1400, flagged: false });
  });

  it('weekly: 1-11 June with the last day 10 June pays what the open row pays, not R0', async () => {
    const open = await lineOf(wk, 'W-OPEN');
    expect(open.gross).toBeGreaterThan(0);
    expect(await lineOf(wk, 'W-PAST-END')).toEqual(open);
  });
});
