/**
 * Census: the run page's list of blocking line codes (runWarningCodes.BLOCKING_LINE_CODES) is exactly
 * the set of line codes the approval gate refuses on. Every code the page knows is written alone onto
 * a run's line, and the gate's own preview is asked whether it blocks. Every blocking code is then
 * sent to the approve route itself. Both are driven from the lists, so a new code is covered. Disposable fixture DB only.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { Pool } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { inputsFixture } from './payrun-period-inputs.helpers';
import { BLOCKING_LINE_CODES, KNOWN_LINE_CODES } from '../../src/components/payroll/runWarningCodes';
import approve from '../../pages/api/payroll/runs/[id]/approve';
import type { Route } from './w3-01-payroll.helpers';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
const fx = inputsFixture(pool);
const { state, preview, call } = fx;

/** The line carries this code and nothing else. */
const only = (code: string) => pool.query('UPDATE payroll_run_lines SET validation_results = $2::jsonb WHERE run_id = $1',
  [state.nov, JSON.stringify([{ code, severity: 'error', message: code, rawNet: -10, loans: ['R-LOAN'], missing: ['LOAN'] }])]);

beforeAll(fx.setUp);
beforeEach(fx.freshCompany);
afterEach(fx.dropCompany);
afterAll(fx.tearDown);

it('the gate refuses on exactly the codes the page calls blocking', async () => {
  const refusedOn: string[] = [];
  for (const code of KNOWN_LINE_CODES) {
    await only(code);
    if ((await preview(state.nov)).body.data!.blocker) refusedOn.push(code);
  }
  expect(refusedOn.sort()).toEqual([...BLOCKING_LINE_CODES].sort());
});

it('the approve route refuses every code on the blocking list, and the run stays unapproved', async () => {
  expect(BLOCKING_LINE_CODES.size).toBeGreaterThan(0);
  for (const code of BLOCKING_LINE_CODES) {
    await only(code);
    const { planHash, blocker } = (await preview(state.nov)).body.data as unknown as { planHash: string; blocker: { detail: string } | null };
    const res = await call(approve as Route, 'POST', `/api/payroll/runs/${state.nov}/approve`, state.nov, { body: { expectedPlanHash: planHash } });
    // 400 with the gate's own refusal: not the 409 of a changed run or of a missing authorisation.
    expect([code, res.statusCode, (res.body as { error?: { message?: string } }).error?.message], JSON.stringify(res.body))
      .toEqual([code, 400, blocker?.detail]);
  }
  const { status } = (await pool.query('SELECT status FROM payroll_run_headers WHERE id = $1', [state.nov])).rows[0]!;
  expect(status).not.toBe('approved');
});
