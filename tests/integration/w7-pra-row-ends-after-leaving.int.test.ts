/**
 * #1901 review (queue lead, blind Opus review of 470ec58d): a recurring allowance that ends AFTER the employee's last day
 * but inside the period was paid R0 (the last-day reader skips it, the ended-rows reader dropped it), while the same row left
 * open-ended paid its share. It is now read and apportioned to the last day, on a monthly and a weekly run.
 * July 2026: last day Wed 15 July, 11 working days to the 15th; an allowance of R2 200 running 10-20 July pays 4/11 = R800.
 * Weekly run 6-12 June 2026 (calendar days), last day Wed 10 June: the employed window is 6-10 June (5 days).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { cleanPayrollCompanies, seedPayrollCompany } from './w3-01-payroll.helpers';
import { runShareAckBlocker } from '@/modules/accounting/services/payroll/payrollRecurringShareAck';
import { judgePayrollApproval } from '@/modules/accounting/services/payroll/payrollApprovalGate';
import { calculatePayrollRun } from '@/modules/accounting/services/payroll/payrollRunService';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const co = crypto.randomUUID();
const jul = crypto.randomUUID();
const wk = crypto.randomUUID();
let salary = '';
let allowance = '';
let dues = '';
const ids: Record<string, string> = {};

async function emp(num: string, end: string, rows: Array<[number, string, string | null, 'salary' | 'allowance' | 'dues'] | [number, string, string | null, 'salary', false]>, frequency = 'monthly') {
  const id = crypto.randomUUID();
  ids[num] = id;
  await pool.query(`INSERT INTO payroll_employees(id,company_id,employee_number,first_name,last_name,start_date,end_date,status,medical_aid_main_member,pay_frequency)
     VALUES($1,$2,$3,'L','S','2020-01-01',$4::date,'active',false,$5)`, [id, co, num, end, frequency]);
  for (const [amount, from, to, which, recurring] of rows) {
    await pool.query(
      `INSERT INTO payroll_employee_components(employee_id,component_id,amount,effective_from,effective_to,is_recurring)
       VALUES($1,$2,$3,$4::date,$5::date,$6)`, [id, which === 'salary' ? salary : which === 'dues' ? dues : allowance, amount, from, to, recurring !== false]);
  }
}

async function allowanceOf(run: string, num: string) {
  const r = (await pool.query('SELECT component_breakdown AS b, validation_results AS v FROM payroll_run_lines WHERE run_id=$1 AND employee_id=$2', [run, ids[num]])).rows[0] as
    { b: Array<{ amount: number; componentName: string; share?: { days: number; of: number } }>; v: Array<{ code: string }> };
  const item = r.b.find((x) => x.componentName === 'Site allowance');
  return { amount: item?.amount ?? 0, share: item?.share ? `${item.share.days}/${item.share.of}` : null, flagged: r.v.some((x) => x.code === 'RECURRING_NEEDS_PRO_RATA') };
}

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-08-31T12:00:00+02:00'));
  await pool.query('INSERT INTO companies(id,name) VALUES($1,$2)', [co, 'W29 row ends after leaving']);
  await seedPayrollCompany(pool, co, 20000);
  salary = String((await pool.query("SELECT id FROM payroll_components WHERE company_id=$1 AND name='Basic Salary'", [co])).rows[0].id);
  allowance = crypto.randomUUID();
  await pool.query(`INSERT INTO payroll_components(id,company_id,name,sars_source_code,component_type,is_taxable) VALUES($1,$2,'Site allowance','3713','earning',true)`, [allowance, co]);
  dues = crypto.randomUUID();
  await pool.query(`INSERT INTO payroll_components(id,company_id,name,sars_source_code,component_type,is_taxable) VALUES($1,$2,'Union dues','4018','deduction',false)`, [dues, co]);
  const base: [number, string, string | null, 'salary'] = [20000, '2020-01-01', null, 'salary'];
  await emp('M-ENDS-AFTER', '2026-07-15', [base, [2200, '2026-07-10', '2026-07-20', 'allowance']]);
  await emp('M-OPEN', '2026-07-15', [base, [2200, '2026-07-10', null, 'allowance']]);
  await emp('M-WIDE', '2026-07-15', [base, [2200, '2020-01-01', '2026-07-20', 'allowance']]);
  await emp('M-AFTER-START', '2026-07-15', [base, [2200, '2026-07-16', '2026-07-20', 'allowance']]);
  // R6-M1: master's option-B workflow keyed the part month by hand as a once-off while the salary row ran to the 20th.
  await emp('M-BASIC-ONCEOFF', '2026-07-15', [[20000, '2020-01-01', '2026-07-20', 'salary'], [9565.22, '2026-07-01', '2026-07-15', 'salary', false]]);
  await emp('M-DED-AFTER', '2026-07-15', [base, [100, '2026-07-16', null, 'dues']]);
  await emp('W-ENDS-AFTER', '2026-06-10', [[6000, '2020-01-01', null, 'salary'], [700, '2026-06-08', '2026-06-11', 'allowance']], 'weekly');
  // R7: weekly run 6-12 June, last day Wed 10 June, own Basic row to the 10th, and the master-era hand once-off for 6-10 June.
  await emp('W-LEAVER-ONCEOFF', '2026-06-10', [[6000, '2020-01-01', '2026-06-10', 'salary'], [4285.71, '2026-06-06', '2026-06-10', 'salary', false]], 'weekly');
  await emp('W-WIDE', '2026-06-10', [[6000, '2020-01-01', null, 'salary'], [700, '2026-06-01', '2026-06-11', 'allowance']], 'weekly');
  await pool.query(`INSERT INTO payroll_run_headers(id,company_id,period_month,period_year,status,pay_frequency,period_start,period_end)
    VALUES($1,$2,6,2026,'draft','weekly','2026-06-06','2026-06-12')`, [wk, co]);
  await calculatePayrollRun(wk, co);
  await pool.query("INSERT INTO payroll_run_headers(id,company_id,period_month,period_year,status) VALUES($1,$2,7,2026,'draft')", [jul, co]);
  await calculatePayrollRun(jul, co);
});

afterAll(async () => { vi.useRealTimers(); try { await cleanPayrollCompanies(pool, [co]); } finally { await pool.end(); } });

describe('a recurring row that ends after the leaving date is paid to the leaving date', () => {
  it('monthly: R2 200 running 10-20 July, last day 15 July, pays 4/11 = R800 (not R0), not flagged', async () => {
    expect(await allowanceOf(jul, 'M-ENDS-AFTER')).toEqual({ amount: 800, share: '4/11', flagged: false });
  });

  it('monthly: the same row left open-ended pays the same R800 (the control)', async () => {
    expect(await allowanceOf(jul, 'M-OPEN')).toEqual({ amount: 800, share: '4/11', flagged: false });
  });

  it('monthly: a row that began before the month and ends after the last day pays whole (share 11/11 stamped), as an open-ended one', async () => {
    expect(await allowanceOf(jul, 'M-WIDE')).toEqual({ amount: 2200, share: '11/11', flagged: false });
  });

  it('monthly: a row starting after the last day is still not paid, and is flagged', async () => {
    expect((await allowanceOf(jul, 'M-AFTER-START')).amount).toBe(0);
    expect((await allowanceOf(jul, 'M-AFTER-START')).flagged).toBe(true);
  });

  it('weekly: R700 running 8-11 June, last day 10 June, pays 3 of 5 calendar days = R420 (not R0)', async () => {
    expect(await allowanceOf(wk, 'W-ENDS-AFTER')).toEqual({ amount: 420, share: '3/5', flagged: false });
  });

  it('weekly: a row 1-11 June, last day 10 June, covers the whole employed week and pays whole (share 5/5 stamped)', async () => {
    expect(await allowanceOf(wk, 'W-WIDE')).toEqual({ amount: 700, share: '5/5', flagged: false });
  });
});

describe('R6-M1: a row ending after the last day is never an unmarked whole beside a hand once-off', () => {
  it('Basic R20 000 to 20 July, last day 15 July, beside a R9 565.22 once-off: both paid, the pair flagged, approval refused until acknowledged', async () => {
    const r = (await pool.query('SELECT gross_pay::float8 AS g, validation_results AS v FROM payroll_run_lines WHERE run_id=$1 AND employee_id=$2', [jul, ids['M-BASIC-ONCEOFF']])).rows[0] as
      { g: number; v: Array<{ code: string }> };
    expect(r.g).toBe(29565.22);
    expect(r.v.some((x) => x.code === 'RECURRING_SHARE_BESIDE_ONCE_OFF')).toBe(true);
    // The pro-rata flags of the other employees in this run come first in the approval; the share gate is the pair's own.
    expect((await runShareAckBlocker(co, jul))?.code).toBe('recurring_share_beside_once_off');
    // The other employees' pro-rata flags in this run (M-AFTER-START, M-DED-AFTER) are the first blocker.
    expect((await judgePayrollApproval(co, jul))?.blocker?.code).toBe('recurring_needs_pro_rata');
  });
  it('a recurring deduction starting after the last day is flagged, not paid unseen', async () => {
    expect((await allowanceOf(jul, 'M-DED-AFTER')).flagged).toBe(true);
  });
});

describe('R7: a row the ended-rows reader newly reads always carries a share', () => {
  it('weekly leaver (last day Wed 10 June), own Basic R6 000 to the 10th beside a R4 285.71 hand once-off: both paid, the pair gated', async () => {
    const r = (await pool.query('SELECT gross_pay::float8 AS g, validation_results AS v FROM payroll_run_lines WHERE run_id=$1 AND employee_id=$2', [wk, ids['W-LEAVER-ONCEOFF']])).rows[0] as
      { g: number; v: Array<{ code: string }> };
    expect(r.g).toBe(10285.71);
    expect(r.v.some((x) => x.code === 'RECURRING_SHARE_BESIDE_ONCE_OFF')).toBe(true);
    expect((await runShareAckBlocker(co, wk))?.code).toBe('recurring_share_beside_once_off');
  });
});
