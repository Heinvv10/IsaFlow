/**
 * W22 part 2 (wave 7 FW2; engine 24): loans on weekly and fortnightly lines, on real Postgres, two tenants. A loan's
 * schedule stays monthly at every frequency (payroll_loan_schedule / payroll_loan_payments are keyed by month; spec FW2
 * "Mig n"): a month's instalment, and its 3801 benefit (Seventh Schedule para 11), are taken by the first of the
 * employee's runs paid in that month to calculate, and the month's other runs take none. Loans go through the real
 * writer (createLoan, which refused a weekly or fortnightly employee before FW2); runs through calculatePayrollRun.
 *  - tenant A, weekly (R6 000 a week), an interest-free R4 000 loan over 4 months from June 2026: the week paid 12 June,
 *    calculated first, takes June's R1 000 and the R28.33 benefit (8.5% x 4 000 / 12); the week paid 5 June, calculated
 *    after, takes none; recalculating either changes neither; the journal guard's read (readRunLoanWork) gives the
 *    non-holding week no loan work (it would refuse its recalculation under a posted journal); cancelling the holder
 *    releases the instalment, and the other week then takes it;
 *  - tenant B, fortnightly, 10x (R60 000), a later-dated window (August), a 2% R400 000 loan over 20 months: R20 000 +
 *    R666.67 interest, benefit (8.5% - 2%) x 400 000 / 12 = R2 166.67; neither tenant's run touches the other's loan;
 *  - the MCP dry run's withheld-loan preview reads the weekly run's own population (no LOAN deduction: the loan is named).
 * Each case runs in its own transaction and rolls back (w6-fqb1.helpers twoRunsInMonth).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool, type PoolClient } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { dropTenants, seedTenant, twoRunsInMonth, type Tenant } from './w6-fqb1.helpers';
import { seedWeekly, weeklyRun } from './w6-fqc.helpers';
import { calculatePayrollRun } from '@/modules/accounting/services/payroll/payrollRunService';
import { createLoan, type LoanMethod } from '@/modules/accounting/services/payroll/payrollLoanService';
import { readRunLoanWork } from '@/modules/accounting/services/payroll/payrollRunLoanApplication';
import { previewWithheldLoans } from '@/modules/accounting/services/payroll/payrollLoanWithholding';
import { cancelRegularRun } from '@/modules/accounting/services/payroll/payrollRunCancelRegular';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
let A: Tenant;
let B: Tenant;
let c: PoolClient;

beforeAll(async () => { A = await seedTenant(pool, 'W7 FW2 loan A'); B = await seedTenant(pool, 'W7 FW2 loan B'); });
afterAll(async () => { try { await dropTenants(pool, [A, B]); } finally { await pool.end(); } });

/** The LOAN deduction and the taxable 3801 earning setup-components makes (UIF off, SDL on). */
async function loanComponents(t: Tenant): Promise<void> {
  await c.query(`INSERT INTO payroll_components (company_id, name, sars_source_code, component_type, is_taxable, is_uif_applicable, is_sdl_applicable)
    VALUES ($1, 'Loan repayment', 'LOAN', 'deduction', false, false, false), ($1, 'Low-interest loan benefit', '3801', 'earning', true, false, true)`, [t.company]);
}
const loan = (t: Tenant, employee: string, principal: number, rate: number, months: number, method: LoanMethod, month: number) => createLoan({
  companyId: t.company, employeeId: employee, loanNumber: `FW2-${t.company.slice(0, 4)}-${principal}`, description: 'Advance', principal,
  annualInterestRate: rate, termMonths: months, method, startDate: new Date(`2026-${String(month).padStart(2, '0')}-01T00:00:00Z`),
  firstPeriodYear: 2026, firstPeriodMonth: month, userId: t.user,
});

interface Item { sarsSourceCode: string; amount: number; isNonCash?: boolean }
async function itemsOf(runId: string, employee: string): Promise<Record<string, number>> {
  const r = (await c.query('SELECT component_breakdown FROM payroll_run_lines WHERE run_id = $1 AND employee_id = $2', [runId, employee])).rows[0];
  const out: Record<string, number> = {};
  for (const i of (r?.component_breakdown ?? []) as Item[]) if (i.sarsSourceCode === 'LOAN' || i.sarsSourceCode === '3801') out[i.sarsSourceCode] = i.amount;
  return out;
}
const loanState = async (id: string) => (await c.query(
  `SELECT l.outstanding_balance::float8 AS balance, (SELECT count(*)::int FROM payroll_loan_payments p WHERE p.loan_id = l.id) AS payments,
          (SELECT p.run_id FROM payroll_loan_payments p WHERE p.loan_id = l.id AND p.period_month = 6 LIMIT 1) AS june_run
     FROM payroll_loans l WHERE l.id = $1`, [id])).rows[0] as { balance: number; payments: number; june_run: string | null };

describe('FW2: a monthly loan schedule on weekly and fortnightly runs', () => {
  it('tenant A weekly: the first week to calculate takes the month\'s instalment; tenant B fortnightly at 10x in August', async () => {
    const got = await twoRunsInMonth(pool, A, async (cl) => { c = cl; }, async () => {
      const a = await seedWeekly(c, A);
      await loanComponents(A);
      const l = await loan(A, a.big, 4000, 0, 4, 'interest_free', 6);
      const w1 = await weeklyRun(c, A, ['2026-05-30', '2026-06-05']);
      const w2 = await weeklyRun(c, A, ['2026-06-06', '2026-06-12']);
      await calculatePayrollRun(w2, A.company);
      await calculatePayrollRun(w1, A.company);
      const first = { w1: await itemsOf(w1, a.big), w2: await itemsOf(w2, a.big), loan: await loanState(l.id) };
      await calculatePayrollRun(w1, A.company);
      await calculatePayrollRun(w2, A.company);
      const again = { w1: await itemsOf(w1, a.big), w2: await itemsOf(w2, a.big), loan: await loanState(l.id) };
      const ids = new Set([a.big]);
      const work = { w1: (await readRunLoanWork(A.company, w1, 2026, 6, ids)).hasWork, w2: (await readRunLoanWork(A.company, w2, 2026, 6, ids)).hasWork };

      const b = await seedWeekly(c, B);
      await c.query(`UPDATE payroll_employees SET pay_frequency = 'fortnightly' WHERE id = $1`, [b.big]);
      await c.query('UPDATE payroll_employee_components SET amount = 60000 WHERE employee_id = $1', [b.big]);
      await loanComponents(B);
      const lb = await loan(B, b.big, 400000, 0.02, 20, 'straight_line', 8);
      const runB = String((await c.query(
        `INSERT INTO payroll_run_headers (company_id, period_month, period_year, status, pay_frequency, period_start, period_end)
         VALUES ($1, 8, 2026, 'draft', 'fortnightly', '2026-08-03', '2026-08-16') RETURNING id`, [B.company])).rows[0].id);
      await calculatePayrollRun(runB, B.company);
      const cross = Number((await c.query(
        `SELECT count(*) FROM payroll_loan_payments p WHERE (p.loan_id = $1 AND p.run_id IN ($3, $4)) OR (p.loan_id = $2 AND p.run_id = $5)`,
        [l.id, lb.id, runB, runB, w1])).rows[0].count);
      return { first, again, work, b: await itemsOf(runB, b.big), lb: (await c.query('SELECT outstanding_balance::float8 AS b FROM payroll_loans WHERE id = $1', [lb.id])).rows[0].b, cross, w2 };
    });
    // The week paid 12 June calculated first: it holds June's instalment and benefit; the week paid 5 June takes none.
    expect(got.first.w2).toEqual({ LOAN: 1000, 3801: 28.33 });
    expect(got.first.w1).toEqual({});
    expect([got.first.loan.balance, got.first.loan.payments, got.first.loan.june_run]).toEqual([3000, 1, got.w2]);
    // Recalculating both changes nothing: the holder reverses and re-takes its own; the other finds the month paid.
    expect(got.again).toEqual(got.first);
    // The journal guard's read: only the holder has loan work (a posted journal on the other week does not block it).
    expect(got.work).toEqual({ w1: false, w2: true });
    // Tenant B: 20 000 principal + 400 000 x 2% / 12 = 666.67 interest; benefit (8.5% - 2%) x 400 000 / 12 = 2 166.67.
    expect(got.b).toEqual({ LOAN: 20666.67, 3801: 2166.67 });
    expect(got.lb).toBe(380000);
    expect(got.cross).toBe(0);
  });

  it('cancelling the week that holds the month\'s instalment releases it; the other week then takes it', async () => {
    const got = await twoRunsInMonth(pool, A, async (cl) => { c = cl; }, async () => {
      const a = await seedWeekly(c, A);
      await loanComponents(A);
      const l = await loan(A, a.big, 4000, 0, 4, 'interest_free', 6);
      const w1 = await weeklyRun(c, A, ['2026-05-30', '2026-06-05']);
      const w2 = await weeklyRun(c, A, ['2026-06-06', '2026-06-12']);
      await calculatePayrollRun(w1, A.company);
      await calculatePayrollRun(w2, A.company);
      const before = { w1: await itemsOf(w1, a.big), w2: await itemsOf(w2, a.big) };
      // Cancel the later week first (cancel refuses a run with a later calculated one): it holds nothing, so nothing moves.
      await cancelRegularRun(A.company, w2, { userId: A.user });
      const released = await loanState(l.id);
      // Then the holder: June's instalment is reversed, and the next week to calculate takes it.
      await cancelRegularRun(A.company, w1, { userId: A.user });
      const freed = await loanState(l.id);
      const w3 = await weeklyRun(c, A, ['2026-06-13', '2026-06-19']);
      await calculatePayrollRun(w3, A.company);
      return { before, released, freed, w3: await itemsOf(w3, a.big), after: await loanState(l.id), w3id: w3 };
    });
    expect(got.before).toEqual({ w1: { LOAN: 1000, 3801: 28.33 }, w2: {} });
    expect([got.released.balance, got.released.payments]).toEqual([3000, 1]);
    expect([got.freed.balance, got.freed.payments]).toEqual([4000, 0]);
    expect(got.w3).toEqual({ LOAN: 1000, 3801: 28.33 });
    expect([got.after.balance, got.after.june_run]).toEqual([3000, got.w3id]);
  });

  it('the dry run\'s withheld-loan preview reads a weekly run\'s own population', async () => {
    const got = await twoRunsInMonth(pool, A, async (cl) => { c = cl; }, async () => {
      const a = await seedWeekly(c, A);
      // No LOAN deduction: a calculation would withhold the loan, and the preview must say so for the weekly employee.
      await loan(A, a.big, 4000, 0, 4, 'interest_free', 6);
      const w1 = await weeklyRun(c, A, ['2026-05-30', '2026-06-05']);
      return previewWithheldLoans(A.company, w1, { year: 2026, month: 6 }, 0.085);
    });
    expect(got.map((w) => [w.employeeNumber, w.instalment, w.missing])).toEqual([['FQC-BIG', 1000, ['deduction', 'fringe']]]);
  });
});
