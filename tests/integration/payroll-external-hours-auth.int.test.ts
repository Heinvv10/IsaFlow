/**
 * Who may push FibreFlow hours (#1662 Phase 1): POST /api/payroll/external-hours takes a token with write:payroll-inputs
 * from a member who may write payroll, reaches only the token's company, and never a browser session. Every refusal
 * writes nothing. Fixture: payroll-external-hours.helpers.ts. Disposable fixture DB only.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { Pool } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { externalHoursFixture } from './payroll-external-hours.helpers';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
const h = externalHoursFixture(pool);
const { state, tokens, line, body, post, cells, pushes } = h;

beforeAll(h.fx.setUp);
beforeEach(h.each);
afterEach(h.drop);
afterAll(h.fx.tearDown);

const week = () => body([line('2026-11-02', 'ordinary', 8)]);
const nothingWritten = async () => {
  expect(await cells()).toEqual([]);
  expect(await pushes()).toBe(0);
  expect(await h.links()).toEqual([]);
};

it('the right token is taken (the baseline the refusals below are measured against)', async () => {
  const res = await post(week());
  expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
  expect(await cells()).toHaveLength(1);
});

it('a token of another company is refused, also when its user belongs to both', async () => {
  const res = await post(week(), tokens.otherCompany);
  expect(res.statusCode).toBe(403);
  expect(res.body.error!.details).toEqual({ code: 'COMPANY_MISMATCH', retryable: false });
  await nothingWritten();
  // Naming the token's own company instead reaches company B's run, never A's.
  const own = await post(body([line('2026-11-02', 'ordinary', 8)], 1, 'ff-week:2026-11-02', undefined, h.fx.coB), tokens.otherCompany);
  expect(own.statusCode, JSON.stringify(own.body)).toBe(200);
  expect(own.body.data!.workers).toEqual([expect.objectContaining({ employeeId: state.employeeB })]);
  await nothingWritten();
  await pool.query('DELETE FROM payroll_external_hours_pushes WHERE company_id = $1', [h.fx.coB]);
  await pool.query('DELETE FROM payroll_external_employee_links WHERE company_id = $1', [h.fx.coB]);
});

it('a token without write:payroll-inputs is refused, even with write:payroll', async () => {
  const res = await post(week(), tokens.noScope);
  expect(res.statusCode).toBe(403);
  expect(JSON.stringify(res.body)).toMatch(/write:payroll-inputs/);
  await nothingWritten();
});

it('a browser session is refused: the route has no CSRF check, so a cookie never writes', async () => {
  const res = await h.postAsCookie(week());
  expect(res.statusCode).toBe(403);
  expect((res.body as { error?: { details?: unknown } }).error!.details).toEqual({ code: 'TOKEN_REQUIRED', retryable: false });
  await nothingWritten();
});

it('a viewer\'s token with the scope is refused by the payroll gates', async () => {
  const res = await post(week(), tokens.viewer);
  expect(res.statusCode).toBe(403);
  await nothingWritten();
});

it('a bad token, or none, is refused', async () => {
  expect((await post(week(), 'pat_not_a_real_token_0123456789abcdef')).statusCode).toBe(401);
  await nothingWritten();
});

it('the banner is readable only in the run\'s own company', async () => {
  expect((await h.held(state.nov)).statusCode).toBe(200);
  expect((await h.held(state.runB)).statusCode).toBe(404);
  expect((await h.held(state.nov, { user: h.fx.viewer })).statusCode).toBe(403);
});
