/**
 * Wave 7 AAb (migration 1065), #1977 security round L1: a supplier's bank-details setter is matched by lower() on
 * both sides in the database too. Ids are stored as written since 1065; a setter recorded before it was lowered by
 * the uuid cast, while the verifier's own users.id may keep an upper-case letter. 876's verification guard and 881's
 * switch-on baseline compared exactly, so such a setter could verify (or baseline) their own bank details.
 *
 *  - verified: refused for the setter whichever case the setter array holds (the control: the same case);
 *  - baseline written directly: refused for a setter recorded in another case;
 *  - approval_enforcement_bank_baseline: leaves out a supplier whose setter is the switcher in another case.
 *
 * Every row is planted inside one rolled-back transaction (triggers off for the fixture rows, as the breaker's repro).
 */
import { afterAll, describe, expect, it } from 'vitest';
import { Pool, type PoolClient } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { allowCapitalUserIds } from './caseTwinIndex.helpers';

allowCapitalUserIds();

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
afterAll(() => pool.end());

const BANK = ['FNB', '62000000001', '250655', 'cheque', 'Brk'] as const;

/** A company with one admin `user` (stored as given) and a supplier whose setters are `setters`. Rolled back. */
async function planted<T>(user: string, setters: string[], fn: (db: PoolClient, c: string, s: string) => Promise<T>): Promise<T> {
  const db = await pool.connect();
  const c = crypto.randomUUID(); const s = crypto.randomUUID();
  try {
    await db.query('BEGIN');
    await db.query('SET LOCAL session_replication_role = replica');
    await db.query("INSERT INTO companies (id, name) VALUES ($1, 'w7 aab setter case')", [c]);
    await db.query("INSERT INTO users (id, email, role, is_active) VALUES ($1, $2, 'admin', true)", [user, `${c}@example.invalid`]);
    await db.query("INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, 'admin')", [c, user]);
    await db.query(`INSERT INTO suppliers (id, company_id, name, bank_name, bank_account_number, bank_branch_code, bank_account_type,
        bank_account_holder, bank_details_setters) VALUES ($1, $2, 'brk sup', $3, $4, $5, $6, $7, $8)`, [s, c, ...BANK, setters]);
    await db.query('SET LOCAL session_replication_role = origin');
    return await fn(db, c, s);
  } finally {
    await db.query('ROLLBACK');
    db.release();
  }
}

/** The error message `sql` raises inside a savepoint, or 'ok'. */
async function attempt(db: PoolClient, sql: string, params: unknown[]): Promise<string> {
  await db.query('SAVEPOINT a');
  try {
    await db.query(sql, params);
    return 'ok';
  } catch (error) {
    return (error as Error).message;
  } finally {
    await db.query('ROLLBACK TO SAVEPOINT a');
  }
}

const verify = (db: PoolClient, c: string, s: string, by: string, kind: 'verified' | 'baseline') => attempt(db, `
  INSERT INTO supplier_bank_verifications (company_id, supplier_id, fingerprint, kind, method, note, verified_by)
  SELECT x.company_id, x.id, supplier_bank_fingerprint(x.bank_name, x.bank_account_number, x.bank_branch_code, x.bank_account_type,
         x.bank_account_holder), $3, CASE WHEN $3 = 'baseline' THEN NULL ELSE 'phone_known_number' END,
         CASE WHEN $3 = 'baseline' THEN NULL ELSE 'called' END, $4
  FROM suppliers x WHERE x.id = $2 AND x.company_id = $1`, [c, s, kind, by]);

/** As app_user under `user`'s claims and the company GUC, with the control switched on (by `enabledBy`). */
async function asApp(db: PoolClient, c: string, user: string, enabledBy: string): Promise<void> {
  await db.query("INSERT INTO approval_enforcement (company_id, document_type, enabled_by) VALUES ($1, 'supplier_bank_details', $2)", [c, enabledBy]);
  await db.query('SET LOCAL ROLE app_user');
  await db.query("SELECT set_config('request.jwt.claims', $1, true), set_config('app.current_company_id', $2, true)",
    [JSON.stringify({ sub: user, session_id: crypto.randomUUID() }), c]);
}

describe('1065: a bank-details setter is matched in any case (L1)', () => {
  const upper = () => crypto.randomUUID().toUpperCase();

  it.each([['lower-case', (u: string) => u.toLowerCase()], ['same case (control)', (u: string) => u]] as const)(
    'a setter recorded in %s cannot verify their own bank details', async (_label, spell) => {
      const u = upper();
      await planted(u, [spell(u)], async (db, c, s) => {
        await asApp(db, c, u, crypto.randomUUID());
        expect(await verify(db, c, s, u, 'verified')).toMatch(/set these bank details and cannot verify them/);
      });
    });

  it('a baseline written directly is refused for a setter recorded in another case', async () => {
    const u = upper();
    await planted(u, [u.toLowerCase()], async (db, c, s) => {
      await asApp(db, c, u, u);
      expect(await verify(db, c, s, u, 'baseline')).toMatch(/set these bank details and cannot baseline them/);
    });
  });

  it('the switch-on baseline leaves out a supplier the switcher set, recorded in another case', async () => {
    const u = upper();
    await planted(u, [u.toLowerCase()], async (db, c) => {
      await db.query("INSERT INTO approval_enforcement (company_id, document_type, enabled_by) VALUES ($1, 'supplier_bank_details', $2)", [c, u]);
      await db.query("SELECT set_config('request.jwt.claims', $1, true), set_config('app.current_company_id', $2, true)",
        [JSON.stringify({ sub: u, session_id: crypto.randomUUID() }), c]);
      const { rows: [r] } = await db.query('SELECT approval_enforcement_bank_baseline($1, $2) AS n', [c, u]);
      expect(r.n).toBe(0);
      expect((await db.query('SELECT count(*)::int AS n FROM supplier_bank_verifications WHERE company_id = $1', [c])).rows[0].n).toBe(0);
    });
  });
});
