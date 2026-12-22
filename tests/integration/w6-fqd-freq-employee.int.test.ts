/**
 * Wave 6 FQd: the employee's pay frequency through the real route (withAuth, app_user, RLS) on two tenants (split from
 * w6-fqd-freq-runs, file-size cap). Claims: only an owner or admin changes it; the writer refuses exactly what calculate
 * refuses (FQc's payrollFrequencyGuard, coordinator ruling): a loan and a 3801 refuse weekly (400; a regular-pay directive, a
 * 3810 and a percent-of-RFI row no longer do since wave 7 FW1 / FW2); a final line this tax year at another frequency refuses
 * the change (409) but going back to that frequency is allowed; a draft of another frequency paying the employee this month
 * refuses it (409 PAY_PERIOD_OVERLAP); another tenant's employee is 404; every refusal leaves the row as it was.
 *
 * Disposable DB only (rig -> assertDisposable).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rig, type Route } from './brkr.helpers';
import { audits, cleanup, type R } from './pe-payslip-email.helpers';
import payFrequency from '../../pages/api/payroll/employees/[id]/pay-frequency';
import { formatDayRange } from '@/modules/accounting/services/payroll/payrollPayWeek';
import { taxYearStartOf, todaySast } from '@/modules/accounting/services/payroll/payrollPayWeekSettings';

type Opts = { user?: string; company?: string };
let a: R;
let b: R;
const putFreq = (r: R, id: string, body: unknown, o: Opts = {}) =>
  r.call(payFrequency as Route, 'PUT', `/api/payroll/employees/${id}/pay-frequency`, id, { ...o, body });
const freqOf = async (r: R, id: string) => (await r.pool.query('SELECT pay_frequency FROM payroll_employees WHERE id = $1', [id])).rows[0]!.pay_frequency;

beforeAll(async () => {
  a = await rig('fqd-freq-emp-a');
  b = await rig('fqd-freq-emp-b');
  await a.setup();
  await b.setup();
}, 120_000);
afterAll(async () => {
  for (const r of [a, b]) {
    await r.pool.query('DELETE FROM payroll_loans WHERE company_id = $1', [r.company]);
    await r.pool.query('DELETE FROM tax_directives WHERE company_id = $1', [r.company]);
    await cleanup(r);
  }
});

describe('the employee\'s pay frequency', () => {
  it('only an owner or admin changes it, audited; refusals write nothing', async () => {
    const { employee } = await a.employee(20000);
    const manager = await a.addUser('manager');
    const audited = await audits(a, 'payroll_employee');
    expect((await putFreq(a, employee, { payFrequency: 'weekly' }, { user: manager })).statusCode).toBe(403);
    expect((await putFreq(a, employee, { payFrequency: 'daily' })).statusCode).toBe(400);
    expect((await putFreq(a, employee, { payFrequency: 'weekly', x: 1 })).statusCode).toBe(400);
    expect(await freqOf(a, employee)).toBe('monthly');
    expect(await audits(a, 'payroll_employee')).toBe(audited);
    const ok = await putFreq(a, employee, { payFrequency: 'weekly' });
    expect([ok.statusCode, ok.body.data]).toEqual([200, { payFrequency: 'weekly' }]);
    expect(await audits(a, 'payroll_employee')).toBe(audited + 1);
    // The value on file is no change, even from a manager.
    expect((await putFreq(a, employee, { payFrequency: 'weekly' }, { user: manager })).statusCode).toBe(200);
    expect(await audits(a, 'payroll_employee')).toBe(audited + 1);
  });

  it('refuses what calculate refuses for weekly pay: a loan and a 3801 (ruling C); an IRP3(b) and an IRP3(c) (FW2), a 3810 and a percent-of-RFI row (FW1) move', async () => {
    const refusedTerms = async (employee: string, frequency: string, says: string) => {
      const res = await putFreq(a, employee, { payFrequency: frequency });
      expect([res.statusCode, res.body.error?.details?.code], says).toEqual([400, 'PAY_FREQUENCY_REFUSED']);
      expect(res.body.error?.message, says).toContain(says);
      expect(await freqOf(a, employee), says).toBe('monthly');
    };
    const { employee: loaned } = await a.employee(20000);
    await a.pool.query(
      `INSERT INTO payroll_loans (company_id, employee_id, loan_number, description, principal, outstanding_balance, term_months,
         method, start_date, first_deduction_period_year, first_deduction_period_month)
       VALUES ($1, $2, 'L-1', 'Loan', 1000, 1000, 10, 'interest_free', '2026-01-01', 2026, 1)`, [a.company, loaned]);
    await refusedTerms(loaned, 'fortnightly', 'an active loan');
    const loanName = (await a.pool.query("SELECT first_name || ' ' || last_name AS n FROM payroll_employees WHERE id = $1", [loaned])).rows[0]!.n;
    expect((await putFreq(a, loaned, { payFrequency: 'fortnightly' })).body.error?.message)
      .toBe(`${loanName} has an active loan, and loans aren't supported for weekly or fortnightly pay yet. End it first, or keep ${loanName} monthly.`);
    const { employee: directed } = await a.employee(20000);
    await a.pool.query(
      `INSERT INTO tax_directives (company_id, employee_id, employee_name, directive_type, amount, tax_rate, effective_date, status)
       VALUES ($1, $2, 'Brk', 'fixed_percentage', 0, 0.25, '2026-01-01', 'approved')`, [a.company, directed]);
    expect((await putFreq(a, directed, { payFrequency: 'weekly' })).statusCode).toBe(200);
    const { employee: fixed } = await a.employee(20000);
    await a.pool.query(
      `INSERT INTO tax_directives (company_id, employee_id, employee_name, directive_type, amount, tax_amount, effective_date, status)
       VALUES ($1, $2, 'Brk', 'fixed_amount', 0, 2500, '2026-01-01', 'approved')`, [a.company, fixed]);
    // FW2 (ruling (a)): an IRP3(c) is spread over the year's pay-day slots, so the move is allowed.
    expect((await putFreq(a, fixed, { payFrequency: 'fortnightly' })).statusCode).toBe(200);
    const component = async (code: string) => (await a.pool.query(
      `INSERT INTO payroll_components (company_id, name, sars_source_code, component_type) VALUES ($1, $2, $3, 'earning') RETURNING id`,
      [a.company, `FQd ${code} ${crypto.randomUUID().slice(0, 6)}`, code])).rows[0]!.id;
    const { employee: loanBenefit } = await a.employee(20000);
    await a.pool.query(`INSERT INTO payroll_employee_components (employee_id, component_id, amount, effective_from)
      VALUES ($1, $2, 500, '2020-01-01')`, [loanBenefit, await component('3801')]);
    await refusedTerms(loanBenefit, 'weekly', 'a 3801 loan benefit');
    // Wave 7 FW1 (W22 part 1): a 3810 and a percent-of-RFI row are costed per period, so the move is allowed.
    const { employee: fringe } = await a.employee(20000);
    await a.pool.query(`INSERT INTO payroll_employee_components (employee_id, component_id, amount, effective_from)
      VALUES ($1, $2, 500, '2020-01-01')`, [fringe, await component('3810')]);
    expect((await putFreq(a, fringe, { payFrequency: 'weekly' })).statusCode).toBe(200);
    const { employee: rfi } = await a.employee(20000);
    await a.pool.query(`INSERT INTO payroll_employee_components (employee_id, component_id, amount, effective_from, percent_of_rfi)
      VALUES ($1, $2, 0, '2020-01-01', 0.075)`, [rfi, await component('4001')]);
    expect((await putFreq(a, rfi, { payFrequency: 'weekly' })).statusCode).toBe(200);
  });

  it('mid-year: back to the frequency of this year\'s final lines is allowed; another one is refused (409)', async () => {
    // A month of this tax year other than today's, so the run is not "this month's" (no overlap clause).
    const today = todaySast();
    const start = taxYearStartOf(today);
    const month = Number(today.slice(5, 7)) === 3 ? 4 : 3;
    const year = Number(start.slice(0, 4));
    const ps = `${year}-${String(month).padStart(2, '0')}-02`;
    const { employee } = await a.employee(20000);
    const run = (await a.pool.query(
      `INSERT INTO payroll_run_headers (company_id, period_month, period_year, status, approved_at, pay_frequency, run_kind,
         period_start, period_end, run_date)
       VALUES ($1, $2, $3, 'approved', now(), 'weekly', 'regular', $4::date, $4::date + 6, $4::date + 4) RETURNING id`,
      [a.company, month, year, ps])).rows[0]!.id;
    await a.pool.query('INSERT INTO payroll_run_lines (run_id, employee_id) VALUES ($1, $2)', [run, employee]);
    const fortnightly = await putFreq(a, employee, { payFrequency: 'fortnightly' });
    expect([fortnightly.statusCode, fortnightly.body.error?.details?.code]).toEqual([409, 'PAY_FREQUENCY_REFUSED']);
    const name = (await a.pool.query("SELECT first_name || ' ' || last_name AS n FROM payroll_employees WHERE id = $1", [employee])).rows[0]!.n;
    expect(fortnightly.body.error?.message).toBe(`${name} was paid at another frequency earlier in this tax year. `
      + 'A pay frequency can change only at the start of a tax year, on 1 March.');
    expect(await freqOf(a, employee)).toBe('monthly');
    const back = await putFreq(a, employee, { payFrequency: 'weekly' });
    expect([back.statusCode, back.body.data]).toEqual([200, { payFrequency: 'weekly' }]);
  });

  it('a draft of another frequency already paying the employee this month refuses the change (409 PAY_PERIOD_OVERLAP)', async () => {
    const today = todaySast();
    const { employee } = await a.employee(20000);
    const run = (await a.pool.query(
      `INSERT INTO payroll_run_headers (company_id, period_month, period_year) VALUES ($1, $2, $3) RETURNING id`,
      [a.company, Number(today.slice(5, 7)), Number(today.slice(0, 4))])).rows[0]!.id;
    await a.pool.query('INSERT INTO payroll_run_lines (run_id, employee_id) VALUES ($1, $2)', [run, employee]);
    const res = await putFreq(a, employee, { payFrequency: 'weekly' });
    expect([res.statusCode, res.body.error?.details?.code]).toEqual([409, 'PAY_PERIOD_OVERLAP']);
    const name = (await a.pool.query("SELECT first_name || ' ' || last_name AS n FROM payroll_employees WHERE id = $1", [employee])).rows[0]!.n;
    const month = (await a.pool.query('SELECT period_start::text AS s, period_end::text AS e FROM payroll_run_headers WHERE id = $1', [run])).rows[0]!;
    expect(res.body.error?.message).toBe(`${name} is already paid for ${formatDayRange(month.s, month.e)} on the monthly run, which is not approved yet. `
      + `Changing ${name} to weekly would pay those days twice: approve or delete that run first.`);
    expect(await freqOf(a, employee)).toBe('monthly');
    await a.pool.query('DELETE FROM payroll_run_lines WHERE run_id = $1', [run]);
    await a.pool.query('DELETE FROM payroll_run_headers WHERE id = $1', [run]);
  });

  it('another tenant\'s employee is 404', async () => {
    const { employee: theirs } = await b.employee(20000);
    expect((await putFreq(a, theirs, { payFrequency: 'weekly' })).statusCode).toBe(404);
    expect(await freqOf(b, theirs)).toBe('monthly');
  });
});
