/**
 * Fixture of the FibreFlow hours suites (#1662): payrun-period-inputs.helpers.ts (a fresh company A per test, one employee on
 * a November 2026 monthly run, company B for the whole file) plus the employee made hourly at R100 with payroll code W301-1,
 * real PATs, and POST /api/payroll/external-hours called through its real chain (Bearer pipeline as app_user + RLS, scope,
 * payroll module and detail gates). Disposable fixture DB only.
 */
import type { Pool } from 'pg';
import { createPat } from '@/lib/auth/personalAccessTokens';
import externalHours from '../../pages/api/payroll/external-hours';
import runHeld from '../../pages/api/payroll/runs/[id]/external-hours';
import { request, response } from './mfa-impersonation-postgres.helpers';
import { inputsFixture } from './payrun-period-inputs.helpers';
import type { Route } from './w3-01-payroll.helpers';

export const RATE = 100;
export const WEEK = { start: '2026-11-02', end: '2026-11-08' }; // Monday to Sunday; the 8th is the Sunday
export type Line = { worker_ref: string; worker_name: string; payroll_code: string | null; id_number: string | null; id_kind?: 'id' | 'passport' | null; work_date: string; hour_type: string; hours: number; ordinary_day?: string | null; day_fraction?: number | null; day_hours?: number | null; assumed_full_time?: boolean; assumed_schedule?: boolean };
type Answer = { statusCode: number; body: { success?: boolean; data?: Record<string, unknown> & { workers?: Array<Record<string, unknown>> }; error?: { message: string; details?: { code?: string; retryable?: boolean } } } };

export function externalHoursFixture(pool: Pool) {
  const fx = inputsFixture(pool);
  const { state } = fx;
  const tokens = { admin: '', noScope: '', viewer: '', otherCompany: '' };

  /** One FibreFlow worker's line; defaults are the fixture's employee. */
  const line = (work_date: string, hour_type: string, hours: number, more: Partial<Line> = {}): Line => ({
    // FibreFlow says which kind of number it sends: its own field decides, a number holding a letter being a passport.
    ...(more.id_number ? { id_kind: /[A-Za-z]/.test(more.id_number) ? 'passport' as const : 'id' as const } : {}),
    worker_ref: 'ff-staff-1', worker_name: 'Wanda Test', payroll_code: 'W301-1', id_number: null, work_date, hour_type, hours, ...more,
  });
  const body = (lines: Line[], version = 1, lockId = `ff-week:${WEEK.start}`, period = WEEK, companyId = state.coA) => ({
    company_id: companyId, ff_week_lock_id: lockId, version, period_start: period.start, period_end: period.end, lines,
  });
  const post = async (payload: unknown, token = tokens.admin): Promise<Answer> => {
    const req = request({}, 'POST') as unknown as { headers: Record<string, string>; cookies: Record<string, string>; body: unknown; url: string; query: object };
    req.headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    req.cookies = {};
    req.url = '/api/payroll/external-hours';
    req.query = {};
    req.body = payload;
    const result = response();
    await (externalHours as Route)(req as never, result.res as never);
    return result.state as Answer;
  };
  /** A cookie session (the admin's), as a browser would send it. */
  const postAsCookie = (payload: unknown) => fx.call(externalHours as Route, 'POST', '/api/payroll/external-hours', undefined, { body: payload });
  const held = (run: string, opts: { user?: string } = {}) => fx.call(runHeld as Route, 'GET', `/api/payroll/runs/${run}/external-hours`, run, opts);

  /** The run month's once-off rows of the employee: hours on Basic Salary (3601), overtime (3607) by multiplier. */
  const cells = async (employeeId = state.employee) => (await pool.query(
    `SELECT c.sars_source_code AS code, pec.quantity::float8 AS quantity, pec.amount::float8 AS amount, pec.rate_multiplier::float8 AS multiplier
       FROM payroll_employee_components pec JOIN payroll_components c ON c.id = pec.component_id
      WHERE pec.employee_id = $1 AND NOT pec.is_recurring ORDER BY c.sars_source_code, pec.rate_multiplier NULLS FIRST`, [employeeId])).rows;
  const pushes = async () => Number((await pool.query('SELECT count(*) AS n FROM payroll_external_hours_pushes WHERE company_id = $1', [state.coA])).rows[0].n);
  const links = async () => (await pool.query(
    'SELECT external_ref, employee_id::text AS employee_id FROM payroll_external_employee_links WHERE company_id = $1 ORDER BY external_ref', [state.coA])).rows;

  const makeHourly = async (employeeId = state.employee, opts: { sundays?: boolean; idNumber?: string | null } = {}) => {
    await pool.query(
      `UPDATE payroll_employees SET pay_basis = 'hourly', hourly_rate = $2, hours_per_week = 40, hours_per_day = 8,
              ordinarily_works_sundays = $3, id_number = COALESCE($4, id_number) WHERE id = $1`,
      [employeeId, RATE, opts.sundays ?? false, opts.idNumber ?? null]);
    const basic = (await pool.query('SELECT id FROM payroll_components WHERE company_id = $1 AND sars_source_code = $2 AND name = $3', [state.coA, '3601', 'Basic Salary'])).rows[0]!.id;
    await pool.query('DELETE FROM payroll_employee_components WHERE employee_id = $1 AND component_id = $2 AND is_recurring', [employeeId, basic]);
    await fx.recalculate(state.nov);
  };

  return {
    fx, state, tokens, line, body, post, postAsCookie, held, cells, pushes, links, makeHourly,
    async each() {
      await fx.freshCompany();
      await makeHourly();
      const pat = (userId: string, companyId: string, scopes: string[]) =>
        createPat({ userId, companyId, name: 'ff hours fixture', scopes, expiresInDays: 1 }).then((p) => p.raw);
      tokens.admin = await pat(fx.admin, state.coA, ['write:payroll-inputs']);
      tokens.noScope = await pat(fx.admin, state.coA, ['write:payroll']);
      tokens.viewer = await pat(fx.viewer, state.coA, ['write:payroll-inputs']);
      tokens.otherCompany = await pat(fx.admin, fx.coB, ['write:payroll-inputs']);
    },
    async drop() {
      await pool.query('DELETE FROM personal_access_tokens WHERE company_id = ANY($1)', [[state.coA, fx.coB]]);
      await pool.query('DELETE FROM payroll_external_hours_pushes WHERE company_id = $1', [state.coA]);
      await pool.query('DELETE FROM payroll_external_hours_seen WHERE company_id = $1', [state.coA]);
      await pool.query('DELETE FROM payroll_external_hours_resolutions WHERE company_id = $1', [state.coA]);
      await pool.query('DELETE FROM payroll_external_employee_links WHERE company_id = $1', [state.coA]);
      await fx.dropCompany();
    },
  };
}
