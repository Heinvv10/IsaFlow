/**
 * Wave 7 MH (W21), real Postgres: migration 1055's guards. The harness has applied 1055 already, so each case runs
 * in ONE transaction that puts the column back (as 380 made it), sets up the case, runs the file's SQL again, and ROLLS
 * BACK: nothing survives into other suites.
 *   - a row holding a value (even an empty string) aborts the DROP, and the column is still there;
 *   - an index, a CHECK constraint or a view on the column aborts it, naming the object;
 *   - a plpgsql trigger function (or an old-style SQL function) naming the column aborts it: pg_depend cannot see those;
 *   - a FORCE RLS table, read by a role subject to RLS, aborts instead of counting 0 over a hidden value;
 *   - the file sets statement_timeout and lock_timeout for its transaction;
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

interface Snapshot { attnum: number; dropped: number; held: number }

/** What a drop would change: the column's attnum, how many dropped-column slots the table has, and the held values. */
async function snapshot(db: PoolClient): Promise<Snapshot> {
  const { rows } = await db.query(
    `SELECT (SELECT attnum FROM pg_attribute WHERE attrelid = 'public.payroll_employees'::regclass
                AND attname = 'tax_directive_number' AND NOT attisdropped)::int AS attnum,
            (SELECT count(*) FROM pg_attribute WHERE attrelid = 'public.payroll_employees'::regclass
                AND attisdropped)::int AS dropped,
            (SELECT count(*) FROM public.payroll_employees WHERE tax_directive_number IS NOT NULL)::int AS held`);
  return rows[0] as Snapshot;
}

/**
 * Runs the migration inside a savepoint and requires it to abort with `message`. After the abort the column must be
 * the same live column (same attnum, no new dropped slot) and every held value must still be there. `asRole` runs the
 * migration as that role; the snapshot is always read as the session user.
 */
async function runExpectingAbort(db: PoolClient, message: RegExp, asRole?: string): Promise<void> {
  const before = await snapshot(db);
  expect(before.attnum).toBeGreaterThan(0);
  await db.query('SAVEPOINT m');
  if (asRole) await db.query(`SET LOCAL ROLE ${asRole}`);
  await expect(db.query(MIGRATION)).rejects.toThrow(message);
  await db.query('ROLLBACK TO SAVEPOINT m');
  await db.query('RESET ROLE');
  expect(await snapshot(db)).toEqual(before);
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

  it('aborts when a plpgsql trigger function reads the column (pg_depend cannot see it), dropping nothing', async () => {
    await inTx(async (db) => {
      await db.query(`CREATE FUNCTION t1055_trg() RETURNS trigger LANGUAGE plpgsql AS $f$
        BEGIN IF NEW.tax_directive_number IS NULL THEN NEW.first_name := NEW.first_name; END IF; RETURN NEW; END $f$`);
      await db.query(`CREATE TRIGGER t1055_trigger BEFORE INSERT ON public.payroll_employees
        FOR EACH ROW EXECUTE FUNCTION t1055_trg()`);
      await db.query('DROP TRIGGER t1055_trigger ON public.payroll_employees');
      // the premise: with the trigger gone, pg_depend knows nothing of the function body, so only the pg_proc scan can catch it
      await runExpectingAbort(db, /function\(s\) reference payroll_employees\.tax_directive_number: .*t1055_trg/);
    });
  });

  it('aborts when a trigger is declared on the column (the pg_depend check)', async () => {
    await inTx(async (db) => {
      await db.query(`CREATE FUNCTION t1055_trg2() RETURNS trigger LANGUAGE plpgsql AS $f$
        BEGIN RETURN NEW; END $f$`);
      await db.query(`CREATE TRIGGER t1055_trigger2 BEFORE UPDATE OF tax_directive_number ON public.payroll_employees
        FOR EACH ROW EXECUTE FUNCTION t1055_trg2()`);
      await runExpectingAbort(db, /objects depend on .*t1055_trigger2/);
    });
  });

  it('aborts when an old-style SQL function names the column, and ignores one that only has a longer name', async () => {
    await inTx(async (db) => {
      await db.query(`CREATE FUNCTION t1055_other() RETURNS int LANGUAGE sql AS $f$ SELECT 1 AS tax_directive_number_x $f$`);
      await db.query(`CREATE FUNCTION t1055_sql(e payroll_employees) RETURNS text LANGUAGE sql
        AS 'SELECT e.tax_directive_number'`);
      await runExpectingAbort(db, /function\(s\) reference .*t1055_sql/);
      await db.query('DROP FUNCTION t1055_sql(payroll_employees)');
      await db.query(MIGRATION); // t1055_other only has tax_directive_number_x: not a whole-word match
      expect(await columnExists(db)).toBe(false);
    });
  });

  it('aborts on a FORCE RLS table with a held value, for a role that RLS applies to (no silent 0)', async () => {
    await inTx(async (db) => {
      await addEmployee(db, 'DIR-RLS');
      await db.query('CREATE ROLE t1055_rls NOSUPERUSER NOBYPASSRLS');
      await db.query('ALTER TABLE public.payroll_employees OWNER TO t1055_rls');
      await db.query('ALTER TABLE public.payroll_employees ENABLE ROW LEVEL SECURITY');
      await db.query('ALTER TABLE public.payroll_employees FORCE ROW LEVEL SECURITY');
      await db.query('CREATE POLICY t1055_none ON public.payroll_employees USING (false)');
      await db.query('SAVEPOINT visible');
      await db.query('SET LOCAL ROLE t1055_rls');
      const hidden = await db.query('SELECT count(*)::int AS n FROM public.payroll_employees WHERE tax_directive_number IS NOT NULL');
      expect(hidden.rows[0].n).toBe(0); // the premise: RLS hides the value from a plain count
      await db.query('ROLLBACK TO SAVEPOINT visible');
      await db.query('RESET ROLE');
      await runExpectingAbort(db, /row-level security/, 't1055_rls');
    });
  });

  it('bounds its own transaction: statement_timeout 30s, lock_timeout 5s, row_security off', async () => {
    await inTx(async (db) => {
      await db.query(MIGRATION);
      const { rows } = await db.query(`SELECT current_setting('statement_timeout') AS st, current_setting('lock_timeout') AS lt,
        current_setting('row_security') AS rs`);
      expect(rows[0]).toEqual({ st: '30s', lt: '5s', rs: 'off' });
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
