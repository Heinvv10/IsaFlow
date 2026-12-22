/**
 * Wave 7 GV: migration 1067 validates gl_journal_entries_status_not_null (added NOT VALID by 999n). Disposable fixture only.
 * The 999n trigger also refuses a NULL status, so the test drops it (inside a rolled-back transaction) to reach the CHECK.
 */
import { readFileSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
const MIGRATION = readFileSync('scripts/migrations/sql/1067_validate_journal_status_not_null.sql', 'utf8');
const CONSTRAINT = 'gl_journal_entries_status_not_null';

afterAll(async () => { await pool.end(); });

const validated = async (q: { query: Pool['query'] }) => (await q.query<{ convalidated: boolean }>(
  `SELECT convalidated FROM pg_constraint WHERE conrelid = 'public.gl_journal_entries'::regclass AND conname = $1`, [CONSTRAINT])).rows[0]?.convalidated;

describe('migration 1067: journal status CHECK is validated', () => {
  it('the constraint is validated', async () => {
    expect(await validated(pool)).toBe(true);
  });

  it('a NULL status is refused by the CHECK itself (trigger off)', async () => {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query('ALTER TABLE gl_journal_entries DISABLE TRIGGER trg_gl_je_status_not_null');
      const err = await c.query(
        `INSERT INTO gl_journal_entries (entry_date, created_by, company_id, status) VALUES (CURRENT_DATE, $1, $2, NULL)`,
        [crypto.randomUUID(), crypto.randomUUID()]).then(() => null, (e: { code?: string; constraint?: string }) => e);
      expect(err?.code).toBe('23514');
      expect(err?.constraint).toBe(CONSTRAINT);
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  });

  it('with a NULL row present the migration fails and the constraint stays NOT VALID', async () => {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query('ALTER TABLE gl_journal_entries DISABLE TRIGGER trg_gl_je_status_not_null');
      await c.query(`ALTER TABLE gl_journal_entries DROP CONSTRAINT ${CONSTRAINT}`);
      await c.query('SET LOCAL session_replication_role = replica'); // the row needs no company: only its status matters
      await c.query(`INSERT INTO gl_journal_entries (entry_date, created_by, company_id, status) VALUES (CURRENT_DATE, $1, $2, NULL)`,
        [crypto.randomUUID(), crypto.randomUUID()]);
      await c.query(`ALTER TABLE gl_journal_entries ADD CONSTRAINT ${CONSTRAINT} CHECK (status IS NOT NULL) NOT VALID`);
      expect(await validated(c)).toBe(false);
      await c.query('SAVEPOINT m');
      const err = await c.query(MIGRATION).then(() => null, (e: { code?: string }) => e);
      expect(err?.code).toBe('23514');
      await c.query('ROLLBACK TO SAVEPOINT m');
      expect(await validated(c)).toBe(false);
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  });
});
