/**
 * Wave 7 AAb (migration 1065): two promises 1065 makes about running it, replayed from the file in rolled-back
 * transactions.
 *  1. One limit of 15 s from its first lock to its end: a step that would pass it is cancelled, a step after it never
 *     starts, and the limit is asked before every lock and rewrite. Every table it rewrites is locked up front.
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
    expect(await after(14.5, 'SELECT 1')).toBe('ok');
    expect(await after(14.5, 'SELECT pg_sleep(3)')).toBe('57014');
    expect(await after(16, 'SELECT 1')).toBe('57014');
  });

  const code = FILE.slice(FILE.indexOf('LOCK TABLE public.users')).replace(/^\s*--.*\n/gm, '');

  it('is asked before every lock and rewrite', () => {
    const steps = [...code.matchAll(/^(ALTER TABLE public\.(?!users )|LOCK TABLE public\.company_users|CREATE TRIGGER )/gm)];
    expect(steps).toHaveLength(20);
    for (const step of steps) expect(code.slice(0, step.index)).toMatch(/SELECT pg_temp\.m1065_time_left\(\);\n$/);
  });

  it('locks up front every table it rewrites, users first and the rest in one order', () => {
    const locked = [...code.slice(0, code.indexOf(';')).matchAll(/public\.(\w+)/g)].map((m) => m[1]!);
    const altered = [...code.matchAll(/^ALTER TABLE public\.(\w+)/gm)].map((m) => m[1]!);
    expect(locked[0]).toBe('users');
    expect(locked.slice(1)).toEqual(locked.slice(1).sort());
    expect([...locked].sort()).toEqual([...new Set(altered)].sort());
  });
});

describe('2: the owners of the callers', () => {
  const OWNERS = between('-- Whoever owns a function that calls one of these', 'SELECT pg_temp.m1065_time_left();');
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
