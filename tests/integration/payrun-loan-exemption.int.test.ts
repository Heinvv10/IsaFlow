/**
 * A loan the user marks as carrying no fringe benefit (casual up to R3 000, or own studies): the R3 000 limit, the
 * audit row, and that a run calculated before the change is calculated again before approval. Disposable fixture DB only.
 */
import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import loans from '../../pages/api/payroll/loans';
import exemption from '../../pages/api/payroll/loans/[id]/exemption';
import setupComponents from '../../pages/api/payroll/loans/setup-components';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { inputsFixture } from './payrun-period-inputs.helpers';
import { approve, breakdownOf } from './payrun-noncash-benefit.helpers';
import type { Route } from './w3-01-payroll.helpers';
import { officialRateFor } from '@/modules/accounting/services/payroll/payrollLoanOfficialRate';

vi.mock('@/modules/accounting/services/payroll/payrollLoanOfficialRate', async (orig) => {
  const actual = await orig<typeof import('@/modules/accounting/services/payroll/payrollLoanOfficialRate')>();
  return { ...actual, officialRateFor: vi.fn(actual.officialRateFor) };
});

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
const fx = inputsFixture(pool);
const { state, call } = fx;

beforeAll(fx.setUp);
beforeEach(fx.freshCompany);
afterEach(fx.dropCompany);
afterAll(fx.tearDown);

let n = 0;
const create = (principal: number, fringeExemption: string | null) => call(loans as Route, 'POST', '/api/payroll/loans', undefined, {
  body: {
    employeeId: state.employee, loanNumber: `X-${n += 1}`, description: 'Loan', principal, annualInterestRate: 0,
    termMonths: 1, method: 'interest_free', startDate: '2026-11-01', firstPeriodYear: 2026, firstPeriodMonth: 11, fringeExemption,
  },
});
const mark = (id: string, value: string | null) => call(exemption as Route, 'POST', `/api/payroll/loans/${id}/exemption`, id, { body: { exemption: value } });
const made = async (principal: number, reason: string | null) => {
  const res = await create(principal, reason);
  expect(res.statusCode, JSON.stringify(res.body)).toBe(201);
  return String(res.body.data!.id);
};
const stored = async (id: string) => (await pool.query('SELECT fringe_exemption FROM payroll_loans WHERE id = $1', [id])).rows[0]!.fringe_exemption;
const audit = async (id: string) => (await pool.query(
  `SELECT user_id, action, changes->'fields'->0->>'old' AS old, changes->'fields'->0->>'new' AS new
     FROM audit_log WHERE entity_type = 'payroll_loan' AND entity_id = $1 ORDER BY created_at`, [id])).rows;
const owe = (id: string, balance: number) => pool.query('UPDATE payroll_loans SET outstanding_balance = $2 WHERE id = $1', [id, balance]);

const companyKey = () => `payroll_approval:${state.coA}`;
/** A loan taken in September 2026 of which October's run repaid `paid`. */
const older = async (principal: number, paid: number) => {
  const id = await made(principal, 'casual_small');
  await pool.query(`UPDATE payroll_loans SET start_date = '2026-09-01', outstanding_balance = $2 WHERE id = $1`, [id, principal - paid]);
  await pool.query(
    `INSERT INTO payroll_loan_payments (loan_id, period_year, period_month, opening_balance, interest_charged,
       principal_paid, fringe_benefit, closing_balance) VALUES ($1, 2026, 10, $2, 0, $3, 0, $4)`, [id, principal, paid, principal - paid]);
  return id;
};
/** Hold the company's payroll lock until `waiting` requests queue on it, then let them run (after `during`, if given). */
async function behindCompanyLock<T>(waiting: number, start: () => Promise<T>, during?: () => Promise<unknown>): Promise<T> {
  const holder = await pool.connect();
  try {
    await holder.query('BEGIN');
    await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [companyKey()]);
    const pending = start();
    await vi.waitFor(async () => expect(await fx.lockWaiters(companyKey())).toBe(waiting), { timeout: 4000 });
    await during?.();
    await holder.query('COMMIT');
    return await pending;
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined);
    holder.release();
  }
}

describe('the R3 000 limit on casual loans', () => {
  it('a new loan: what was still owed in its month counts, R3 000.00 allowed and R3 000.01 refused', async () => {
    await older(2900, 2800);
    const over = await create(2900.01, 'casual_small');
    expect(over.statusCode).toBe(400);
    expect(over.body.error?.message.replace(/\s/g, ' ')).toContain('R 3 000.01');
    await made(2900, 'casual_small');
  });

  it('a loan settled before the new one starts does not count, and other loans are not limited', async () => {
    const first = await made(3000, 'casual_small');
    await pool.query(`UPDATE payroll_loans SET start_date = '2026-01-01', status = 'settled', settled_at = '2026-10-15' WHERE id = $1`, [first]);
    await made(3000, 'casual_small');
    await made(50_000, 'own_studies');
    await made(50_000, null);
  });

  it('a loan an unapproved run settled in the month the new one starts still counts', async () => {
    await call(setupComponents as Route, 'POST', '/api/payroll/loans/setup-components', undefined);
    const first = await made(2500, 'casual_small');
    await fx.recalculate(state.nov);
    expect((await pool.query('SELECT status FROM payroll_loans WHERE id = $1', [first])).rows[0]!.status).toBe('settled');
    expect((await create(2500, 'casual_small')).statusCode).toBe(400);
  });

  it('marking an existing loan counts what was owed at the time, from the repayments', async () => {
    await older(2900, 2800);
    const fits = await made(2900, null);
    expect((await mark(fits, 'casual_small')).statusCode).toBe(200);
    const over = await made(0.01, null);
    const refused = await mark(over, 'casual_small');
    expect(refused.statusCode).toBe(400);
    expect(refused.body.error?.message).toContain('November 2026');
    expect(await stored(over)).toBeNull();
  });

  it('approval checks the limit once more', async () => {
    await call(setupComponents as Route, 'POST', '/api/payroll/loans/setup-components', undefined);
    await made(2500, 'casual_small');
    const second = await made(2500, null);
    // However the second loan came to be marked, the run that takes both is refused.
    await pool.query(`UPDATE payroll_loans SET fringe_exemption = 'casual_small' WHERE id = $1`, [second]);
    await fx.recalculate(state.nov);
    expect((await fx.preview(state.nov)).body.data!.blocker).toMatchObject({ code: 'casual_loan_limit' });
  });

  it('two requests at the same moment, one naming the employee in capitals: one wins', async () => {
    const upper = () => call(loans as Route, 'POST', '/api/payroll/loans', undefined, {
      body: {
        employeeId: state.employee.toUpperCase(), loanNumber: `X-${n += 1}`, description: 'Loan', principal: 2000, annualInterestRate: 0,
        termMonths: 1, method: 'interest_free', startDate: '2026-11-01', firstPeriodYear: 2026, firstPeriodMonth: 11, fringeExemption: 'casual_small',
      },
    });
    const results = await behindCompanyLock(2, () => Promise.all([upper(), create(2000, 'casual_small')]));
    expect(results.map((r) => r.statusCode).sort()).toEqual([201, 400]);
  });

  it('a loan id written in capitals is the same loan', async () => {
    const id = await made(500, null);
    const res = await mark(id.toUpperCase(), 'casual_small');
    expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
    expect(await stored(id)).toBe('casual_small');
    expect(await audit(id)).toHaveLength(1);
  });

  it('marking waits for a calculation or approval of the company, and that run must be calculated again', async () => {
    await call(setupComponents as Route, 'POST', '/api/payroll/loans/setup-components', undefined);
    const id = await made(500, null);
    await fx.recalculate(state.nov);
    // The run counts as calculated while the mark, whose transaction has already begun, is still waiting for the lock.
    const res = await behindCompanyLock(1, () => mark(id, 'own_studies'),
      () => pool.query('UPDATE payroll_run_headers SET calculated_at = clock_timestamp() WHERE id = $1', [state.nov]));
    expect(res.statusCode).toBe(200);
    expect((await fx.preview(state.nov)).body.data!.blocker).toMatchObject({ code: 'components_changed_after_calculation' });
  });
});

describe('migration 1072', () => {
  it('gives up after five seconds when the loans table is in use', async () => {
    const [holder, runner] = [await pool.connect(), await pool.connect()];
    try {
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE payroll_loans IN ACCESS SHARE MODE');
      await runner.query('BEGIN');
      await runner.query("SET LOCAL statement_timeout = '9s'");
      await expect(runner.query(readFileSync('scripts/migrations/sql/1072_payroll_loan_fringe_exemption.sql', 'utf8')))
        .rejects.toMatchObject({ code: '55P03' });
    } finally {
      await runner.query('ROLLBACK').catch(() => undefined);
      await holder.query('ROLLBACK').catch(() => undefined);
      runner.release();
      holder.release();
    }
  }, 20_000);
});

// A settled loan that ran from January 2026; the other loan starts in November 2026. Marking sums the amounts lent on
// casual loans whose terms overlap, so the answer cannot depend on which is marked first.
describe('casual loans that ran at the same time', () => {
  const settled = async (settledAt: string | null, lastRepaid?: number) => {
    const id = await made(2500, null);
    await pool.query(
      `UPDATE payroll_loans SET start_date = '2026-01-01', status = 'settled', outstanding_balance = 0, settled_at = $2 WHERE id = $1`,
      [id, settledAt]);
    if (lastRepaid) {
      await pool.query(
        `INSERT INTO payroll_loan_payments (loan_id, period_year, period_month, opening_balance, interest_charged,
           principal_paid, fringe_benefit, closing_balance) VALUES ($1, 2026, $2, 2500, 0, 2500, 0, 0)`, [id, lastRepaid]);
    }
    return id;
  };

  it.each<[string, string | null, number | undefined, number]>([
    ['settled in the month the other starts', '2026-11-15', undefined, 400],
    ['settled the month before', '2026-10-15', undefined, 200],
    ['no settlement date, last repaid in that month', null, 11, 400],
    ['no settlement date, last repaid the month before', null, 10, 200],
    ['stamped a month early, repaid by the November run', '2026-10-15', 11, 400],
    ['nothing to say when it ended', null, undefined, 400],
  ])('%s: %s, last repayment %s', async (_case, settledAt, lastRepaid, second) => {
    const [old, current] = [await settled(settledAt, lastRepaid), await made(1000, null)];
    expect((await mark(old, 'casual_small')).statusCode).toBe(200);
    expect((await mark(current, 'casual_small')).statusCode).toBe(second);
    await mark(old, null);
    await mark(current, null);
    expect((await mark(current, 'casual_small')).statusCode).toBe(200);
    expect((await mark(old, 'casual_small')).statusCode).toBe(second);
  });
});

describe('setting and removing the reason on an existing loan', () => {
  it('writes who, the old value and the new value', async () => {
    const id = await made(500, null);
    expect((await mark(id, 'own_studies')).statusCode).toBe(200);
    expect((await mark(id, null)).statusCode).toBe(200);
    expect(await audit(id)).toEqual([
      { user_id: fx.admin, action: 'update', old: null, new: 'own_studies' },
      { user_id: fx.admin, action: 'update', old: 'own_studies', new: null },
    ]);
  });

  it('a viewer is refused, and so is a closed loan', async () => {
    const id = await made(500, null);
    const viewer = await call(exemption as Route, 'POST', `/api/payroll/loans/${id}/exemption`, id, { user: fx.viewer, body: { exemption: 'own_studies' } });
    expect(viewer.statusCode).toBe(403);
    await pool.query(`UPDATE payroll_loans SET status = 'cancelled' WHERE id = $1`, [id]);
    expect((await mark(id, 'own_studies')).statusCode).toBe(400);
    expect(await stored(id)).toBeNull();
  });
});

describe('the pay run', () => {
  const benefits = async () => (await breakdownOf(pool, state.nov)).filter((i) => i.sarsSourceCode === '3801').length;
  const setUpRun = async () => {
    await call(setupComponents as Route, 'POST', '/api/payroll/loans/setup-components', undefined);
    const loan = await made(1000, null);
    await fx.recalculate(state.nov);
    expect(await benefits()).toBe(1);
    return loan;
  };

  it('marking after calculation refuses approval until calculated again, which then carries no benefit; removing does the reverse', async () => {
    const loan = await setUpRun();
    await mark(loan, 'own_studies');
    expect((await fx.preview(state.nov)).body.data!.blocker).toMatchObject({ code: 'components_changed_after_calculation' });
    await fx.recalculate(state.nov);
    expect(await benefits()).toBe(0);
    expect((await fx.preview(state.nov)).body.data!.blocker).toBeNull();
    await mark(loan, null);
    expect((await fx.preview(state.nov)).body.data!.blocker).toMatchObject({ code: 'components_changed_after_calculation' });
    await fx.recalculate(state.nov);
    expect(await benefits()).toBe(1);
  });

  it('a period with no official rate is calculated when every loan in it is exempt, and refused otherwise', async () => {
    const loan = await setUpRun();
    await mark(loan, 'own_studies');
    vi.mocked(officialRateFor).mockReturnValue(null);
    try {
      await fx.recalculate(state.nov);
      expect(await benefits()).toBe(0);
      await mark(loan, null);
      const refused = await fx.recalculate(state.nov);
      expect(refused.statusCode).toBe(400);
      expect(JSON.stringify(refused.body)).toMatch(/official rate/i);
    } finally {
      vi.mocked(officialRateFor).mockRestore();
    }
  });

  it('an approved run keeps its amounts', async () => {
    const loan = await setUpRun();
    await approve(fx, state.nov, 'November');
    const before = { line: await fx.line(state.nov), header: await fx.header(state.nov) };
    expect((await mark(loan, 'own_studies')).statusCode).toBe(200);
    expect({ line: await fx.line(state.nov), header: await fx.header(state.nov) }).toEqual(before);
  });
});
