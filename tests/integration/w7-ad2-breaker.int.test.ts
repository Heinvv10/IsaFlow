/**
 * Wave 7 AD2 security breaker (#1993; migration 1066). Disposable fixture (rig -> assertDisposable).
 *
 *  - M: on an APPROVED run, app_user cannot rewrite who prepared or approved it, the approved plan or revision, or any
 *    other column outside the four the application writes (repro 03): 42501, nothing written;
 *  - L1: app_user cannot INSERT a run in any state but draft (repro 01, A9); a trusted restore (the fixture's
 *    superuser) still can;
 *  - L2: 1066's documented rollback, run in a transaction that is rolled back, gives app_user UPDATE and DELETE again
 *    and leaves app_service_policy_drift() empty (repro 04).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rig } from './brkr.helpers';
import { approvedRun, cleanup, type R } from './payroll-bank-file.helpers';
import { asApp, refused } from './w7-ad1.helpers';

let a: R;

beforeAll(async () => {
  a = await rig('w7-ad2-brk');
  await a.setup();
  await a.employee(25000);
}, 240_000);
afterAll(async () => { if (a) await cleanup(a); }, 120_000);

describe('M: the grant is minimal', () => {
  it('an approved run: every column outside the four is refused as app_user (42501), alone or beside an allowed one', async () => {
    const id = await approvedRun(a, 3);
    const at = [id, a.company];
    for (const set of [
      'approved_by = gen_random_uuid()::text', "approved_plan_hash = 'forged'", 'approval_revision = gen_random_uuid()',
      'prepared_by = gen_random_uuid()::text', 'lines_confirmed_at = now()', "cancelled_by = 'someone'", "notes = 'rewritten'",
      'id = gen_random_uuid()', 'approved_at = now()', "paid_reference = 'x'", 'total_net = 0',
      "approval_plan_hash = 'h', approved_by = gen_random_uuid()::text",
    ]) {
      await refused(a, id, `UPDATE payroll_run_headers SET ${set} WHERE id = $1 AND company_id = $2`, at, '42501');
    }
  }, 300_000);

  it('INSERT ... ON CONFLICT DO UPDATE of a column outside the four: 42501', async () => {
    const id = await approvedRun(a, 4);
    await refused(a, id, `INSERT INTO payroll_run_headers (id, company_id, period_month, period_year) VALUES ($1, $2, 4, 2026)
      ON CONFLICT (id) DO UPDATE SET approved_by = 'forged'`, [id, a.company], '42501');
  }, 300_000);
});

describe('L1: a new run starts as a draft', () => {
  const insert = (status: string, month: number) => asApp(a, (c) => c.query(
    `INSERT INTO payroll_run_headers (company_id, period_month, period_year, status) VALUES ($1, $2, 2025, $3) RETURNING status`,
    [a.company, month, status])).then((r) => r.rows[0]?.status, (e: { code?: string; message?: string }) => `${e.code}: ${e.message}`);

  it('as app_user: draft inserts; calculated and cancelled are refused; approved and paid keep 999x\'s refusal', async () => {
    expect(await insert('draft', 1)).toBe('draft');
    expect(await insert('calculated', 2)).toBe('23514: payroll_run_headers: a new pay run starts as a draft');
    expect(await insert('cancelled', 3)).toBe('23514: payroll_run_headers: a new pay run starts as a draft');
    for (const s of ['approved', 'paid']) {
      expect(await insert(s, 4)).toBe('23514: payroll_run_headers: a new pay run starts without an approval history and is not final');
    }
    const counts = (await a.pool.query(
      'SELECT status, count(*)::int AS n FROM payroll_run_headers WHERE company_id = $1 AND period_year = 2025 GROUP BY 1', [a.company])).rows;
    expect(counts).toEqual([{ status: 'draft', n: 1 }]);
  }, 240_000);

  it('a trusted restore (the superuser the fixtures seed with) still inserts a calculated run', async () => {
    const got = await a.pool.query(
      `INSERT INTO payroll_run_headers (company_id, period_month, period_year, status) VALUES ($1, 5, 2025, 'calculated') RETURNING status`,
      [a.company]);
    expect(got.rows[0].status).toBe('calculated');
  });
});

describe('L2: the documented rollback', () => {
  it('restores UPDATE and DELETE and app_service\'s DELETE policy; app_service_policy_drift() is empty before and after', async () => {
    const drift = 'SELECT why, what FROM public.app_service_policy_drift()';
    const policies = `SELECT polname FROM pg_policy WHERE polrelid = 'public.payroll_run_headers'::regclass AND polname LIKE 'app_service%' ORDER BY 1`;
    const c = await a.pool.connect();
    try {
      expect((await c.query(drift)).rows).toEqual([]);
      const before = (await c.query(policies)).rows.map((r) => String(r.polname));
      expect(before).not.toContain('app_service_delete');
      await c.query('BEGIN');
      await c.query('GRANT UPDATE, DELETE ON public.payroll_run_headers TO app_user');
      await c.query('SELECT public.app_service_sync_policies()');
      expect((await c.query(drift)).rows).toEqual([]);
      expect((await c.query(policies)).rows.map((r) => String(r.polname))).toContain('app_service_delete');
      const priv = (await c.query(`SELECT has_table_privilege('app_user', 'public.payroll_run_headers', 'UPDATE') AS u,
        has_table_privilege('app_user', 'public.payroll_run_headers', 'DELETE') AS d`)).rows[0];
      expect(priv).toEqual({ u: true, d: true });
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
    expect((await a.pool.query(drift)).rows).toEqual([]);
  });
});
