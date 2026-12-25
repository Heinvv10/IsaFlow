/**
 * Wave 7 AAb (migration 1065): the case-twin class closed structurally. company_users gains a unique index on
 * (company_id, lower(user_id)), so one person holds one membership per company whatever the case of the id, and every
 * lookup of another person by lower(user_id) finds at most one row.
 *
 *  1. A second membership differing only in case is refused by the index (23505).
 *  2. The migration's own index section halts, naming the rows, when twins already exist (replayed from the 1065 file
 *     on a database whose index is dropped and twins seeded, inside a rolled-back transaction).
 *  3. Defence in depth behind the index: approval_request_assert_write_role reads the session user's own row, so with
 *     two spellings present (only possible with the index gone) neither takes the other's role.
 */
import { readFileSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import { Pool, type PoolClient } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { allowCapitalUserIds } from './caseTwinIndex.helpers';

allowCapitalUserIds();

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
afterAll(() => pool.end());

const INDEX = 'company_users_company_id_lower_user_id_key';

/** The index section of 1065, exactly as the file ships it. */
const SECTION = (() => {
  const text = readFileSync('scripts/migrations/sql/1065_ap_ar_actor_columns_text.sql', 'utf8');
  const start = text.indexOf('-- BEGIN case-twin index');
  const end = text.indexOf('-- END case-twin index');
  if (start < 0 || end < 0) throw new Error('1065 no longer marks its case-twin index section');
  return text.slice(start, end).replaceAll('SELECT pg_temp.m1065_time_left();\n', ''); // the file's own time limit, declared outside the section
})();

/** A company with one member `id` (and a users row for its upper-case spelling), in a rolled-back transaction. */
async function inCompany(fn: (db: PoolClient, c: string, id: string) => Promise<void>): Promise<void> {
  const db = await pool.connect();
  const c = crypto.randomUUID(); const id = crypto.randomUUID();
  try {
    await db.query('BEGIN');
    await db.query("INSERT INTO companies (id, name) VALUES ($1, 'w7 aab case twin')", [c]);
    await db.query(`INSERT INTO users (id, email, role, is_active) VALUES ($1, $2, 'admin', true), ($3, $4, 'admin', true)`,
      [id, `${id}@example.invalid`, id.toUpperCase(), `${id}-up@example.invalid`]);
    await db.query("INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, 'owner')", [c, id]);
    await fn(db, c, id);
  } finally {
    await db.query('ROLLBACK');
    db.release();
  }
}

async function attempt(db: PoolClient, sql: string, params: unknown[] = []): Promise<{ code: string; message: string }> {
  await db.query('SAVEPOINT a');
  try {
    await db.query(sql, params);
    return { code: 'ok', message: '' };
  } catch (error) {
    return { code: String((error as { code?: string }).code), message: (error as Error).message };
  } finally {
    await db.query('ROLLBACK TO SAVEPOINT a');
  }
}

const twin = (db: PoolClient, c: string, id: string) =>
  attempt(db, "INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, 'viewer')", [c, id.toUpperCase()]);

describe('1065: one membership per person and company, in any case', () => {
  it('a second membership differing only in case is refused by the unique lower index (23505)', async () => {
    await inCompany(async (db, c, id) => {
      const res = await twin(db, c, id);
      expect(res.code).toBe('23505');
      expect(res.message).toContain(INDEX);
    });
  });

  it('the migration halts, naming the rows, when twins already exist', async () => {
    await inCompany(async (db, c, id) => {
      await db.query('SET CONSTRAINTS ALL IMMEDIATE'); // as a migration's transaction would be: nothing deferred pending
      await db.query(`DROP INDEX public.${INDEX}`);
      await db.query("INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, 'viewer')", [c, id.toUpperCase()]);
      const res = await attempt(db, SECTION);
      expect(res.message).toMatch(/^1065: company_users holds memberships whose user ids differ only in case/);
      expect(res.message).toContain(`company ${c}: `);
      expect(res.message).toContain(id.toUpperCase());
      expect(res.message).toContain(`${id}`);
    });
  });

  it('the same section builds the index on a database without twins', async () => {
    await inCompany(async (db) => {
      await db.query('SET CONSTRAINTS ALL IMMEDIATE'); // no deferred FK event may be pending under CREATE INDEX (55006)
      await db.query(`DROP INDEX public.${INDEX}`);
      await db.query(SECTION);
      expect((await db.query('SELECT indexdef FROM pg_indexes WHERE indexname = $1', [INDEX])).rows[0]?.indexdef)
        .toMatch(/UNIQUE INDEX .* ON public\.company_users USING btree \(company_id, lower\(user_id\)\)/);
    });
  });

  it('behind the index, assert_write_role reads the session user\'s own row, never the other spelling\'s', async () => {
    await inCompany(async (db, c, id) => {
      await db.query(`DROP INDEX public.${INDEX}`);
      await db.query("INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, 'viewer')", [c, id.toUpperCase()]);
      for (const [sub, code] of [[id, 'ok'], [id.toUpperCase(), 'RA008']] as const) {
        await db.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub })]);
        expect((await attempt(db, 'SELECT approval_request_assert_write_role($1, $2, false)', [c, sub])).code, sub).toBe(code);
      }
    });
  });
});
