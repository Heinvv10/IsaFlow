/**
 * Migration 1080's closing privilege check (#1662) judges the final grants of the held-day events table: it passes as written
 * and fails if the table's REVOKE is taken out. Each run drops the table and applies the file again inside a rolled-back
 * transaction, under 348's default privileges. Disposable schema fixture only (assertDisposable).
 */
import { readFileSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const MIGRATION = readFileSync('scripts/migrations/sql/1080_payroll_external_hours.sql', 'utf8');
const REVOKE = 'REVOKE ALL ON public.payroll_external_hours_resolutions FROM app_user;';

afterAll(async () => { await pool.end(); });

async function applied(file: string): Promise<string | null> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_user');
    await client.query('DROP TABLE public.payroll_external_hours_resolutions');
    return await client.query(file).then(() => null, (e: Error) => e.message);
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
}

describe('migration 1080 and the held-day events table', () => {
  it('applies as written', async () => {
    expect(await applied(MIGRATION)).toBeNull();
  });

  it('refuses itself without that table\'s REVOKE', async () => {
    expect(MIGRATION).toContain(REVOKE);
    expect(await applied(MIGRATION.replace(REVOKE, ''))).toMatch(/1080: app_user can rewrite an append-only FibreFlow hours table/);
  });
});
