/**
 * An interest_free loan's fringe benefit is at a rate of 0 (calculation version 27). A version-23 run computed it at
 * the rate stored on the row, so it must be calculated again before approval; an approved run is left as it was.
 * Disposable fixture DB only.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import * as officialRate from '../../src/modules/accounting/services/payroll/payrollLoanOfficialRate';
import setupComponents from '../../pages/api/payroll/loans/setup-components';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { inputsFixture } from './payrun-period-inputs.helpers';
import { approve, breakdownOf } from './payrun-noncash-benefit.helpers';
import type { Route } from './w3-01-payroll.helpers';

import { log } from '@/lib/logger';
// The real table cannot be stale for any period payroll can calculate today, so staleness is switched on here.
vi.mock('../../src/modules/accounting/services/payroll/payrollLoanOfficialRate', async (original) => {
  const actual = await original<typeof officialRate>();
  return { ...actual, officialRateIsStale: vi.fn(actual.officialRateIsStale) };
});

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
const fx = inputsFixture(pool);

beforeAll(fx.setUp);
beforeEach(fx.freshCompany);
afterEach(fx.dropCompany);
afterAll(fx.tearDown);

/** R1 000 outstanding with 15% on the row. November 2026 is 8.25%, so the benefit at a rate of 0 is R6.88. */
async function versionTwentyThreeRun() {
  await fx.call(setupComponents as Route, 'POST', '/api/payroll/loans/setup-components', undefined);
  const loan = await fx.addLoan(1000, 'R-FREE', 0.15);
  // As version 23 calculated it: at the stored 15%, above the official rate, so no benefit.
  await fx.recalculate(fx.state.nov);
  await pool.query(`UPDATE payroll_loans SET method = 'interest_free' WHERE id = $1`, [loan]);
  await pool.query('UPDATE payroll_run_headers SET calculation_version = 23 WHERE id = $1', [fx.state.nov]);
}
const benefits = async () => (await breakdownOf(pool, fx.state.nov)).filter((i) => i.sarsSourceCode === '3801').map((i) => i.amount);
const version = async () => Number((await pool.query('SELECT calculation_version FROM payroll_run_headers WHERE id = $1', [fx.state.nov])).rows[0]!.calculation_version);

describe('a run calculated by version 23 with an interest_free loan that holds a rate', () => {
  it('is refused at approval, and approves with the benefit once calculated again', async () => {
    await versionTwentyThreeRun();
    expect(await benefits()).toEqual([]);
    const before = await fx.line(fx.state.nov);
    const { blocker, planHash } = (await fx.preview(fx.state.nov)).body.data!;
    expect(blocker).toMatchObject({ code: 'recalculate_required' });
    expect((await fx.doApprove(fx.state.nov, planHash)).statusCode).not.toBe(200);
    expect((await fx.header(fx.state.nov)).status).toBe('calculated');

    await fx.recalculate(fx.state.nov);
    expect(await benefits()).toEqual([6.88]);
    expect((await fx.line(fx.state.nov)).paye).toBeGreaterThan(before.paye);
    await approve(fx, fx.state.nov, 'recalculated run');
    expect((await fx.header(fx.state.nov)).status).toBe('approved');
  });

  it('keeps its amounts once approved: viewing it recalculates nothing', async () => {
    await versionTwentyThreeRun();
    await pool.query('UPDATE payroll_run_headers SET calculation_version = 27 WHERE id = $1', [fx.state.nov]);
    await approve(fx, fx.state.nov, 'approved before the change');
    await pool.query('UPDATE payroll_run_headers SET calculation_version = 23 WHERE id = $1', [fx.state.nov]);
    const stored = { line: await fx.line(fx.state.nov), header: await fx.header(fx.state.nov) };
    await fx.preview(fx.state.nov);
    expect((await fx.recalculate(fx.state.nov)).statusCode).not.toBe(200);
    expect({ line: await fx.line(fx.state.nov), header: await fx.header(fx.state.nov) }).toEqual(stored);
    expect(await benefits()).toEqual([]);
    expect(await version()).toBe(23);
  });
});

describe('a run costed when the rate table has had no new row for too long', () => {
  const warnings = async () => (await pool.query(
    `SELECT count(*) AS n FROM payroll_run_lines WHERE run_id = $1 AND validation_results::text LIKE '%LOAN_OFFICIAL_RATE_STALE%'`,
    [fx.state.nov])).rows[0]!.n;

  it('warns on the line with the loan, and only then', async () => {
    await fx.call(setupComponents as Route, 'POST', '/api/payroll/loans/setup-components', undefined);
    await fx.addLoan(1000, 'R-STALE', 0.03);
    const monitored = vi.spyOn(log, 'error');
    const told = () => monitored.mock.calls.filter(([message]) => message === 'The SARS official rate table needs checking').length;
    await fx.recalculate(fx.state.nov);
    expect(Number(await warnings())).toBe(0);
    expect(told()).toBe(0);
    vi.mocked(officialRate.officialRateIsStale).mockReturnValue(true);
    try {
      await fx.recalculate(fx.state.nov);
      expect(Number(await warnings())).toBe(1);
      expect(told()).toBe(1); // our own monitoring hears it once a calculation; no company user can fix the table
      expect((await fx.preview(fx.state.nov)).body.data!.blocker).toBeNull();
    } finally {
      vi.mocked(officialRate.officialRateIsStale).mockRestore();
      monitored.mockRestore();
    }
  });
});
