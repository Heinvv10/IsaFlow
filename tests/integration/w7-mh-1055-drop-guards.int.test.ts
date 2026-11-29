/**
 * Wave 7 MH (W21), real Postgres: migration 1055's two guards. The harness has applied 1055 already, so each case runs
 * in ONE transaction that puts the column back (as 380 made it), sets up the case, runs the file's SQL again, and ROLLS
 * BACK: nothing survives into other suites.
 *   - a row holding a value (even an empty string) aborts the DROP, and the column is still there;
 *   - an index, a CHECK constraint or a view on the column aborts it, naming the object;
 *   - a clean column (default included) is dropped; with the column already gone the file is a no-op.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Pool, type PoolClient } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
const MIGRATION = readFileSync(
  resolve(__dirname, '../../scripts/migrations/sql/1055_payroll_employees_drop_tax_directive_number.sql'), 'utf8');
const company = crypto.randomUUID();

beforeAll(async () => {
  await pool.query('INSERT INTO companies(id, name) VALUES($1, $2)', [company, '1055 guards']);
});
afterAll(async () => {
  try { await pool.query('DELETE FROM companies WHERE id = $1', [company]); } finally { await pool.end(); }
});

async function inTx(fn: (db: PoolClient) => Promise<void>): Promise<void> {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query('ALTER TABLE public.payroll_employees ADD COLUMN tax_directive_number VARCHAR(30)');
    await fn(db);
  } finally {
    await db.query('ROLLBACK');
    db.release();
  }
}

async function addEmployee(db: PoolClient, directive: string | null): Promise<void> {
  await db.query(
    `INSERT INTO payroll_employees (company_id, employee_number, first_name, last_name, start_date, tax_directive_number)
     VALUES ($1, $2, 'G', 'Uard', '2026-01-01', $3)`, [company, `G-${crypto.randomUUID().slice(0, 8)}`, directive]);
}

async function columnExists(db: PoolClient): Promise<boolean> {
  const { rows } = await db.query(
    `SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'payroll_employees' AND column_name = 'tax_directive_number'`);
  return rows.length === 1;
}

/** Runs the migration inside a savepoint so the column can be inspected after the abort. */
async function runExpectingAbort(db: PoolClient, message: RegExp): Promise<void> {
  await db.query('SAVEPOINT m');
  await expect(db.query(MIGRATION)).rejects.toThrow(message);
  await db.query('ROLLBACK TO SAVEPOINT m');
  expect(await columnExists(db)).toBe(true);
}

describe('migration 1055 guards', () => {
  it('aborts when a row holds a directive number', async () => {
    await inTx(async (db) => {
      await addEmployee(db, null);
      await addEmployee(db, 'DIR-123');
      await runExpectingAbort(db, /1055: 1 payroll_employees row\(s\) still hold a tax_directive_number/);
    });
  });

  it('aborts on an empty string too (no code path treats it as null)', async () => {
    await inTx(async (db) => {
      await addEmployee(db, '');
      await runExpectingAbort(db, /still hold a tax_directive_number/);
    });
  });

  it('aborts when an index is on the column, naming it', async () => {
    await inTx(async (db) => {
      await db.query('CREATE INDEX t1055_idx ON public.payroll_employees (tax_directive_number)');
      await runExpectingAbort(db, /objects depend on payroll_employees\.tax_directive_number: .*t1055_idx/);
    });
  });

  it('aborts when a CHECK constraint or a view uses the column', async () => {
    await inTx(async (db) => {
      await db.query("ALTER TABLE public.payroll_employees ADD CONSTRAINT t1055_chk CHECK (tax_directive_number <> 'x')");
      await runExpectingAbort(db, /objects depend on .*t1055_chk/);
    });
    await inTx(async (db) => {
      await db.query('CREATE VIEW t1055_v AS SELECT tax_directive_number FROM public.payroll_employees');
      await runExpectingAbort(db, /objects depend on .*t1055_v/);
    });
  });

  it('drops a clean column (a default does not block it), and is a no-op once it is gone', async () => {
    await inTx(async (db) => {
      await db.query("ALTER TABLE public.payroll_employees ALTER COLUMN tax_directive_number SET DEFAULT 'none'");
      await addEmployee(db, null);
      await db.query(MIGRATION);
      expect(await columnExists(db)).toBe(false);
      await db.query(MIGRATION);
      expect(await columnExists(db)).toBe(false);
    });
  });
});
