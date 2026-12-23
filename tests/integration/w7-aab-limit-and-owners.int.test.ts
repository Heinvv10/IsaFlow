/**
 * Wave 7 AAb (migration 1065): two promises 1065 makes about running it, replayed from the file in rolled-back
 * transactions.
 *  1. One limit of 15 s from its first lock to its end: a step that would pass it is cancelled, a step after it never
 *     starts, and the limit is asked directly before every statement, so two waits never share one allowance. Every table
 *     it rewrites, indexes or puts a trigger on is locked up front.
 *  2. Whoever owns a function that calls one of those it creates may execute that one, whoever runs the migration.
 */
import { readFileSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import { Pool, type PoolClient } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { outcome } from './r035-n1.helpers';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
afterAll(() => pool.end());

const FILE = readFileSync('scripts/migrations/sql/1065_ap_ar_actor_columns_text.sql', 'utf8');
const between = (from: string, to: string) => {
  const start = FILE.indexOf(from);
  const end = FILE.indexOf(to, start);
  if (start < 0 || end < 0) throw new Error(`1065 no longer holds ${from} … ${to}`);
  return FILE.slice(start, end);
};
async function rolledBack<T>(fn: (db: PoolClient) => Promise<T>): Promise<T> {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    return await fn(db);
  } finally {
    await db.query('ROLLBACK');
    db.release();
  }
}

const CALL = 'SELECT pg_temp.m1065_time_left();';

describe('1: the one limit on the whole migration', () => {
  const LIMIT = between("SELECT pg_catalog.set_config('isaflow.m1065_start'", 'LOCK TABLE public.users');
  /** 1065's own limit block, as if its first lock was `ago` seconds back, then `next`, in one simple query as the runner sends it. */
  const after = (ago: number, next: string) => rolledBack((db) => {
    const block = LIMIT.replace('pg_catalog.clock_timestamp())::pg_catalog.text', `pg_catalog.clock_timestamp() - interval '${ago} seconds')::pg_catalog.text`);
    expect(block).not.toBe(LIMIT);
    return outcome(db.query(`${block}${next}`));
  });

  it('cancels a step that would pass it, and refuses to start one after it', async () => {
    expect(await after(0, 'SELECT 1')).toBe('ok');
    expect(await after(10, 'SELECT 1')).toBe('ok');
    expect(await after(14.5, 'SELECT pg_sleep(3)')).toBe('57014');
    expect(await after(16, 'SELECT 1')).toBe('57014');
  });

  const code = FILE.slice(FILE.indexOf('LOCK TABLE public.users')).replace(/^\s*--.*\n/gm, '');
  /** Every top-level statement from the first call on, its dollar-quoted bodies and comments taken out. */
  const statements = FILE.slice(FILE.indexOf(CALL)).replace(/\$(\w*)\$[\s\S]*?\$\1\$/g, '$body$').replace(/--.*$/gm, '')
    .split(';').map((x) => `${x.trim().replace(/\s+/g, ' ')};`).filter((x) => x !== ';' && !x.startsWith('SET LOCAL check_function_bodies'));

  it('is asked directly before every statement, and once more for the row the runner writes after the file', () => {
    const steps = statements.flatMap((x, i) => (x === CALL ? [] : [{ x: x.slice(0, 90), asked: statements[i - 1] === CALL }]));
    expect(steps.filter((s) => !s.asked)).toEqual([]);
    expect(steps).toHaveLength(66);
    expect(statements.at(-1)).toBe(CALL);
  });

  it('counts the waits for its last two locks together', async () => {
    // The file's own two locks, 11 s after the first: 4 s are left. Two other sessions write company_users for 2 s and
    // tax_directives for 5 s: each wait alone fits in 4 s, together they do not.
    const locks = between('LOCK TABLE public.company_users', '-- Validated at once');
    const hold = async (table: string, seconds: number) => {
      const db = await pool.connect();
      await db.query('BEGIN');
      await db.query(`LOCK TABLE public.${table} IN ROW EXCLUSIVE MODE`);
      // The lock is held by now; `released` is when it is let go.
      return { released: db.query('SELECT pg_sleep($1)', [seconds]).then(() => db.query('ROLLBACK')).finally(() => db.release()) };
    };
    const holders = await Promise.all([hold('company_users', 2), hold('tax_directives', 5)]);
    const started = Date.now();
    const result = await after(11, `${CALL}\n${locks}`);
    const seconds = (Date.now() - started) / 1000;
    await Promise.all(holders.map((h) => h.released));
    expect(result).toBe('57014');
    // About 4 s. The upper bound only says it ended long before a fresh 15 s would: a busy server may be slow to answer.
    expect(seconds).toBeGreaterThan(3.5);
    expect(seconds).toBeLessThan(10);
  }, 20_000);

  it('locks up front every table it rewrites, users first and the rest in one order', () => {
    const locked = [...code.slice(0, code.indexOf(';')).matchAll(/public\.(\w+)/g)].map((m) => m[1]!);
    const altered = [...code.matchAll(/^ALTER TABLE public\.(\w+)/gm)].map((m) => m[1]!);
    expect(locked[0]).toBe('users');
    expect(locked.slice(1)).toEqual(locked.slice(1).sort());
    expect([...locked].sort()).toEqual([...new Set(altered)].sort());
  });

  it('then locks the two it indexes or puts a trigger on, against writes, before any other statement', () => {
    const steps = statements.filter((x) => x !== CALL);
    expect(steps.slice(1, 3)).toEqual(['LOCK TABLE public.company_users IN SHARE MODE;', 'LOCK TABLE public.tax_directives IN SHARE ROW EXCLUSIVE MODE;']);
    expect(steps.filter((x) => x.startsWith('LOCK TABLE'))).toHaveLength(3);
    expect(steps.flatMap((x) => x.match(/^CREATE (?:UNIQUE INDEX|INDEX|TRIGGER) .*? ON public\.(\w+)/)?.[1] ?? [])).toEqual(['company_users', 'tax_directives']);
  });
});

describe('2: the owners of the callers', () => {
  const OWNERS = between('-- Whoever owns a function that calls one of these', '-- The closing halts').replaceAll(CALL, '');
  const AUTHORS = ['approval_document_authors(uuid,text,uuid)', 'approval_document_authors_pre_payroll_951(uuid,text,uuid)',
    'approval_supplier_payment_authors(uuid,uuid)'];

  it('may execute what those call, directly or through another function', async () => {
    await rolledBack(async (db) => {
      await db.query('CREATE ROLE w7_owner NOLOGIN; GRANT CREATE, USAGE ON SCHEMA public TO w7_owner');
      await db.query('ALTER FUNCTION approval_request_raise(uuid,text,uuid,uuid,text) OWNER TO w7_owner');
      const may = async () => (await db.query(
        "SELECT array_agg(has_function_privilege('w7_owner', x, 'EXECUTE')) AS m FROM unnest($1::text[]) x", [AUTHORS])).rows[0].m;
      expect(await may()).toEqual([false, false, false]);
      await db.query(OWNERS);
      expect(await may()).toEqual([true, true, true]);
      expect((await db.query("SELECT bool_or(has_function_privilege('public', x, 'EXECUTE')) AS p FROM unnest($1::text[]) x", [AUTHORS])).rows[0].p).toBe(false);
    });
  });

  it('names every function the file creates or replaces', () => {
    const made = [...new Set([...FILE.matchAll(/^CREATE (?:OR REPLACE )?FUNCTION public\.(\w+)/gm)].map((m) => m[1]!))].sort();
    const listed = OWNERS.slice(OWNERS.indexOf('proname IN ('), OWNERS.indexOf('calls(made'));
    expect([...listed.matchAll(/'(\w+)'/g)].map((m) => m[1]!).filter((n) => n !== 'public' && n !== 'm').sort()).toEqual(made);
  });
});
