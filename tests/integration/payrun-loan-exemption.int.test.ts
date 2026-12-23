/**
 * A loan the user marks as carrying no fringe benefit (casual up to R3 000, or own studies): the R3 000 limit, the
 * audit row, and that a run calculated before the change is calculated again before approval. Disposable fixture DB only.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import loans from '../../pages/api/payroll/loans';
import exemption from '../../pages/api/payroll/loans/[id]/exemption';
import setupComponents from '../../pages/api/payroll/loans/setup-components';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { inputsFixture } from './payrun-period-inputs.helpers';
import { approve, breakdownOf } from './payrun-noncash-benefit.helpers';
import type { Route } from './w3-01-payroll.helpers';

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

describe('the R3 000 limit on casual loans', () => {
  it('a new loan: exactly R3 000.00 owed is allowed, R3 000.01 is refused', async () => {
    const first = await made(2900, 'casual_small');
    await owe(first, 100);
    const over = await create(2900.01, 'casual_small');
    expect(over.statusCode).toBe(400);
    expect(over.body.error?.message.replace(/\s/g, ' ')).toContain('R 100.00 is still owed');
    await made(2900, 'casual_small');
  });

  it('a closed loan does not count, and other loans are not limited', async () => {
    const first = await made(3000, 'casual_small');
    await pool.query(`UPDATE payroll_loans SET status = 'settled' WHERE id = $1`, [first]);
    await made(3000, 'casual_small');
    await made(50_000, 'own_studies');
    await made(50_000, null);
  });

  it('marking an existing loan counts the amounts lent, not the balances owed', async () => {
    const first = await made(2900, 'casual_small');
    await owe(first, 100);
    const big = await made(100.01, null);
    const refused = await mark(big, 'casual_small');
    expect(refused.statusCode).toBe(400);
    expect(refused.body.error?.message).toContain('judged on the amounts lent');
    expect(await stored(big)).toBeNull();
    const fits = await made(100, null);
    expect((await mark(fits, 'casual_small')).statusCode).toBe(200);
  });

  it('marking a settled loan casual counts its own amount lent with the active casual loans', async () => {
    await made(1000, 'casual_small');
    const settled = await made(2500, null);
    await pool.query(`UPDATE payroll_loans SET status = 'settled', outstanding_balance = 0 WHERE id = $1`, [settled]);
    expect((await mark(settled, 'casual_small')).statusCode).toBe(400);
    expect(await stored(settled)).toBeNull();
  });

  it('two requests at the same moment: one wins', async () => {
    // Hold the employee's lock until both requests wait on it, so neither has counted what is owed.
    const key = `payroll_loan_casual:${state.coA}:${state.employee}`;
    const holder = await pool.connect();
    let results: Array<Awaited<ReturnType<typeof create>>>;
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [key]);
      const both = Promise.all([create(2000, 'casual_small'), create(2000, 'casual_small')]);
      await vi.waitFor(async () => expect(await fx.lockWaiters(key)).toBe(2), { timeout: 4000 });
      await holder.query('COMMIT');
      results = await both;
    } finally {
      holder.release();
    }
    expect(results.map((r) => r.statusCode).sort()).toEqual([201, 400]);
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

  it('an approved run keeps its amounts', async () => {
    const loan = await setUpRun();
    await approve(fx, state.nov, 'November');
    const before = { line: await fx.line(state.nov), header: await fx.header(state.nov) };
    expect((await mark(loan, 'own_studies')).statusCode).toBe(200);
    expect({ line: await fx.line(state.nov), header: await fx.header(state.nov) }).toEqual(before);
  });
});
