/**
 * Migration 1069 (#1661): supplier bank verification is ON by default. Applied here, in a transaction that is always
 * rolled back, as a NON-superuser postgres (as production's deploy runs it), over companies planted in each state the
 * backfill distinguishes:
 *   - never switched on: switched on, and every non-deleted supplier's current bank details accepted as the baseline
 *     (no mass un-approval); a later change unverifies them;
 *   - switched on before, then off: switched on, NO baseline, so details changed or added while off stay unverified;
 *   - already on: untouched.
 * Then the new-company default (create_company_with_owner, and the definer the other create paths call), which only
 * switches a company created in the last ten minutes on, and which app_user cannot call directly.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Pool, type PoolClient } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
afterAll(() => pool.end());

const M1069 = readFileSync(path.join(process.cwd(), 'scripts/migrations/sql/1069_supplier_bank_verification_default_on.sql'), 'utf8');
const SENTINEL = 'IsaFlow default-on (1069)';

async function rolledBack(body: (c: PoolClient) => Promise<void>): Promise<void> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await body(c);
  } finally {
    await c.query('ROLLBACK');
    c.release();
  }
}

const one = async (c: PoolClient, text: string, values: unknown[] = []) => (await c.query(text, values)).rows[0];
const id = () => crypto.randomUUID();

async function company(c: PoolClient, createdAt = 'now()'): Promise<string> {
  const co = id();
  await c.query(`INSERT INTO companies(id, name, created_at) VALUES ($1, $2, ${createdAt})`, [co, `SBD ${co.slice(0, 8)}`]);
  return co;
}
async function supplier(c: PoolClient, co: string, opts: { bank?: boolean; deleted?: boolean } = {}): Promise<string> {
  const s = id();
  const bank = opts.bank ?? true;
  await c.query(
    `INSERT INTO suppliers(id, company_id, name, bank_name, bank_account_number, bank_branch_code, bank_account_type, deleted_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [s, co, `SBD ${s.slice(0, 6)}`, bank ? 'FNB' : null, bank ? '62000000001' : null, bank ? '250655' : null,
      bank ? 'current' : null, opts.deleted ? new Date() : null]);
  return s;
}
const verified = async (c: PoolClient, co: string, s: string) =>
  (await one(c, 'SELECT supplier_bank_verified($1, $2) AS v', [co, s])).v as boolean;
const rowsOf = async (c: PoolClient, s: string) =>
  (await c.query('SELECT kind, verified_by FROM supplier_bank_verifications WHERE supplier_id = $1 ORDER BY seq', [s])).rows;
const switchOf = async (c: PoolClient, co: string) => (await c.query(
  "SELECT enabled_by FROM approval_enforcement WHERE company_id = $1 AND document_type = 'supplier_bank_details'", [co])).rows;

describe('1069: the backfill', () => {
  it('switches every company on; baselines only never-on companies; leaves on ones alone; re-applies as a no-op', async () => {
    await rolledBack(async (c) => {
      const u = id();
      await c.query("INSERT INTO users(id, email, role, is_active) VALUES ($1, $2, 'admin', true)", [u, `${u}@test.local`]);

      // Never switched on: two with details (one deleted), one without.
      const never = await company(c);
      const n1 = await supplier(c, never);
      const nDeleted = await supplier(c, never, { deleted: true });
      const nNone = await supplier(c, never, { bank: false });

      // Switched on before (a person verified p1), then off; p1 changed and p2 added while off.
      const before = await company(c);
      await c.query("INSERT INTO company_users(company_id, user_id, role) VALUES ($1, $2, 'admin')", [before, u]);
      const p1 = await supplier(c, before);
      await c.query("INSERT INTO approval_enforcement(company_id, document_type, enabled_by) VALUES ($1, 'supplier_bank_details', $2)", [before, u]);
      await c.query(
        `INSERT INTO supplier_bank_verifications(company_id, supplier_id, fingerprint, kind, method, note, verified_by)
         SELECT company_id, id, supplier_bank_fingerprint(bank_name, bank_account_number, bank_branch_code, bank_account_type,
                bank_account_holder), 'verified', 'other', 'checked', $2 FROM suppliers WHERE id = $1`, [p1, u]);
      await c.query("DELETE FROM approval_enforcement WHERE company_id = $1 AND document_type = 'supplier_bank_details'", [before]);
      await c.query("UPDATE suppliers SET bank_account_number = '62999999999' WHERE id = $1", [p1]);
      const p2 = await supplier(c, before);

      // Already on, with an unverified supplier.
      const on = await company(c);
      const e1 = await supplier(c, on);
      await c.query("INSERT INTO approval_enforcement(company_id, document_type, enabled_by) VALUES ($1, 'supplier_bank_details', $2)", [on, u]);

      await c.query('ALTER ROLE postgres NOSUPERUSER');
      await c.query(M1069);
      expect((await one(c, 'SELECT rolsuper AS s FROM pg_roles WHERE rolname = current_user')).s).toBe(false);

      expect(await switchOf(c, never)).toEqual([{ enabled_by: SENTINEL }]);
      expect(await rowsOf(c, n1)).toEqual([{ kind: 'baseline', verified_by: SENTINEL }]);
      expect(await verified(c, never, n1)).toBe(true);
      expect(await rowsOf(c, nDeleted)).toEqual([]);
      expect(await rowsOf(c, nNone)).toEqual([]);

      expect(await switchOf(c, before)).toEqual([{ enabled_by: SENTINEL }]);
      expect((await rowsOf(c, p1)).map((r) => r.kind)).toEqual(['verified']);
      expect(await verified(c, before, p1)).toBe(false);
      expect(await rowsOf(c, p2)).toEqual([]);
      expect(await verified(c, before, p2)).toBe(false);

      expect(await switchOf(c, on)).toEqual([{ enabled_by: u }]);
      expect(await rowsOf(c, e1)).toEqual([]);

      // The 876 guard is on again: a forged baseline is refused.
      expect((await one(c, `SELECT tgenabled FROM pg_trigger WHERE tgname = 'supplier_bank_verification_guard'`)).tgenabled).toBe('O');
      await c.query('SAVEPOINT forged');
      await expect(c.query(
        `INSERT INTO supplier_bank_verifications(company_id, supplier_id, fingerprint, kind, verified_by)
         SELECT company_id, id, supplier_bank_fingerprint(bank_name, bank_account_number, bank_branch_code, bank_account_type,
                bank_account_holder), 'baseline', $2 FROM suppliers WHERE id = $1`, [p2, SENTINEL])).rejects.toMatchObject({ code: '23514' });
      await c.query('ROLLBACK TO SAVEPOINT forged');

      // A grandfathered detail, changed, needs a person again.
      await c.query("UPDATE suppliers SET bank_account_number = '62888888888' WHERE id = $1", [n1]);
      expect(await verified(c, never, n1)).toBe(false);

      // Re-applying writes nothing more.
      const count = async () => Number((await one(c, 'SELECT count(*) AS n FROM supplier_bank_verifications')).n);
      const n = await count();
      await c.query(M1069);
      expect(await count()).toBe(n);
      expect(await switchOf(c, never)).toEqual([{ enabled_by: SENTINEL }]);
    });
  });
});

describe('1069: a new company', () => {
  it('create_company_with_owner switches it on, by its owner, with the audit row that makes a later re-enable accept nothing', async () => {
    await rolledBack(async (c) => {
      await c.query(M1069); // this file's functions, not whatever the fixture was built with
      const u = id();
      await c.query("INSERT INTO users(id, email, role, is_active) VALUES ($1, $2, 'admin', true)", [u, `${u}@test.local`]);
      await c.query('SET LOCAL ROLE app_user');
      await c.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: u, role: 'authenticated' })]);
      const co = (await one(c, "SELECT id FROM public.create_company_with_owner('{\"name\":\"SBD new\"}'::jsonb)")).id as string;
      await c.query('RESET ROLE');
      expect(await switchOf(c, co)).toEqual([{ enabled_by: u }]);
      const audit = await one(c, `SELECT user_id, changes FROM audit_log WHERE company_id = $1 AND entity_type = 'approval_enforcement'
        AND entity_ref = 'supplier_bank_details' AND action = 'create'`, [co]);
      expect(audit.user_id).toBe(u);
      expect(audit.changes.metadata.defaultOn).toBe('new_company');
    });
  });

  it('the default-on definer: on for a new company once, never for an older one, and not callable by app_user', async () => {
    await rolledBack(async (c) => {
      await c.query(M1069);
      const fresh = await company(c);
      const old = await company(c, "now() - interval '1 day'");
      await c.query('SET LOCAL ROLE migration_admin');
      expect((await one(c, 'SELECT supplier_bank_verification_default_on($1, $2) AS ok', [fresh, 'admin-actor'])).ok).toBe(true);
      expect((await one(c, 'SELECT supplier_bank_verification_default_on($1, $2) AS ok', [fresh, 'someone-else'])).ok).toBe(false);
      expect((await one(c, 'SELECT supplier_bank_verification_default_on($1, $2) AS ok', [old, 'admin-actor'])).ok).toBe(false);
      await c.query('RESET ROLE');
      expect(await switchOf(c, fresh)).toEqual([{ enabled_by: 'admin-actor' }]);
      expect(await switchOf(c, old)).toEqual([]);
      // No users row for the actor: no audit row (audit_log.user_id references users), and no error.
      expect((await c.query("SELECT 1 FROM audit_log WHERE company_id = $1 AND entity_type = 'approval_enforcement'", [fresh])).rows).toEqual([]);

      await c.query('SET LOCAL ROLE app_user');
      await c.query('SAVEPOINT denied');
      await expect(c.query('SELECT supplier_bank_verification_default_on($1, $2)', [old, 'x'])).rejects.toMatchObject({ code: '42501' });
      await c.query('ROLLBACK TO SAVEPOINT denied');
    });
  });
});
