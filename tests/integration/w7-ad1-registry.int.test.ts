/**
 * Wave 7 AD1 (migration 1063), security review of #1974, L1. The definers trust SECURITY INVOKER helpers (the caller
 * checks, the marker) and 999x's payroll_run_trusted_restore; 930's registry hashed definers only, so a later migration
 * could gut a helper with every definer's hash intact. 1063 registers the five (app.current_company_id since round 2), and app_pool_reach_violations() reports a
 * registered invoker changed since its row (the deploy check, scripts/check-app-login-roles.ts, and CI read it).
 * The actor comparisons are NULL-safe on their own: with the caller check gutted and no session user, a forged preparer
 * or approver is still refused. Every change here runs as the fixture's superuser in a transaction that is rolled back.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PoolClient } from 'pg';
import { rig } from './brkr.helpers';
import { cleanup, type R } from './payroll-bank-file.helpers';
import { regular, unforge } from './w7-ad1.helpers';

let a: R;
const forged: string[] = [];

beforeAll(async () => {
  a = await rig('w7-ad1-registry');
  await a.setup();
}, 240_000);
afterAll(async () => {
  if (a) await unforge(a, forged);
  if (a) await cleanup(a);
}, 120_000);

/** `fn` inside a transaction on the fixture's superuser connection, always rolled back. */
async function rolledBack<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const c = await a.pool.connect();
  try {
    await c.query('BEGIN');
    return await fn(c);
  } finally {
    await c.query('ROLLBACK');
    c.release();
  }
}

const GUTTED: Array<[string, string]> = [
  ['payroll_run_status_assert_caller(uuid,text)', `CREATE OR REPLACE FUNCTION public.payroll_run_status_assert_caller(p_company uuid, p_actor text) RETURNS void
     LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp AS $$ BEGIN RETURN; END $$`],
  ['payroll_run_status_caller_bypasses()', `CREATE OR REPLACE FUNCTION public.payroll_run_status_caller_bypasses() RETURNS boolean
     LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$ SELECT true $$`],
  ['payroll_run_status_definer_enter()', `CREATE OR REPLACE FUNCTION public.payroll_run_status_definer_enter() RETURNS text
     LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, public, pg_temp AS $$ BEGIN RETURN NULL; END $$`],
  ['payroll_run_trusted_restore(regclass)', `CREATE OR REPLACE FUNCTION public.payroll_run_trusted_restore(rel regclass) RETURNS boolean
     LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$ SELECT true $$`],
  // Security round 2 (E8): the session company every definer reads. auth.uid() is not registered (Supabase's; see 1063).
  ['app.current_company_id()', `CREATE OR REPLACE FUNCTION app.current_company_id() RETURNS uuid
     LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('request.jwt.claim.company_id', true), '')::uuid $$`],
];
const helperViolations = async (c: PoolClient) => (await c.query(
  "SELECT x FROM public.app_pool_reach_violations() AS x WHERE x LIKE '%reviewed helper%' ORDER BY 1")).rows.map((r) => String(r.x));

describe('the helpers the definers trust are pinned (930 registry)', () => {
  it('as shipped: no reviewed-helper violation, and each of the five holds a row with its hash', async () => {
    await rolledBack(async (c) => {
      expect(await helperViolations(c)).toEqual([]);
      const rows = (await c.query(
        `SELECT r.signature FROM app_definer_reviews r WHERE r.signature = ANY($1) AND r.body_md5 = app_definer_hash(to_regprocedure(r.signature))
          ORDER BY 1`, [GUTTED.map(([sig]) => sig)])).rows.map((r) => r.signature);
      expect(rows).toEqual(GUTTED.map(([sig]) => sig).sort());
    });
  });

  it.each(GUTTED)('a migration that replaces %s is reported by app_pool_reach_violations()', async (sig, ddl) => {
    await rolledBack(async (c) => {
      await c.query(ddl);
      expect(await helperViolations(c)).toEqual([`${sig} is a reviewed helper changed since its row in app_definer_reviews: review it, then update its row, with public.app_definer_hash(oid), in the migration that changes it`]);
    });
  });

  it('a changed owner is a change too', async () => {
    await rolledBack(async (c) => {
      await c.query('ALTER FUNCTION public.payroll_run_status_definer_enter() OWNER TO postgres');
      expect(await helperViolations(c)).toHaveLength(1);
    });
  });
});

describe('the actor comparisons stand on their own (NULL-safe)', () => {
  it('with the caller check gutted and no session user, a forged preparer and a forged approver are still refused (PR001)', async () => {
    const run = await regular(a, 'calculated');
    forged.push(run);
    const attempt = (sql: string, params: unknown[]) => rolledBack(async (c) => {
      await c.query(GUTTED[0]![1]);
      await c.query('SET LOCAL ROLE app_user');
      await c.query("SELECT set_config('app.current_company_id', $1, true)", [a.company]);
      return c.query(sql, params).then(() => null, (e: { code?: string }) => e.code);
    });
    expect(await attempt('SELECT * FROM payroll_run_set_calculated($1,$2,1,0,0,0,0,1,1,$3,1)', [a.company, run, 'forged-actor'])).toBe('PR001');
    expect(await attempt("SELECT * FROM payroll_run_approve($1, $2, $3, 'h')", [a.company, run, 'forged-actor'])).toBe('PR001');
    expect((await a.pool.query('SELECT status, prepared_by, approved_by FROM payroll_run_headers WHERE id = $1', [run])).rows[0])
      .toEqual({ status: 'calculated', prepared_by: null, approved_by: null });
  });
});
