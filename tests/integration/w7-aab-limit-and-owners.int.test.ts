/**
 * Wave 7 AAb (migration 1065): two promises 1065 makes about running it, replayed from the file in rolled-back
 * transactions.
 *  1. One limit of 15 s from its first lock to its end: a step that would pass it is cancelled, a step after it never
 *     starts, a runner that stops answering is not waited for past it, and the limit is asked directly before every
 *     statement, so two never share one allowance. Every table it rewrites, indexes or puts a trigger on is locked up
 *     front (how it takes those locks beside live requests: w7-aab-lock-tries.int.test.ts).
 *  2. Whoever owns a function that calls one of those it creates may execute that one, whoever runs the migration.
 */
import { readFileSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import { Client, Pool, type PoolClient } from 'pg';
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
  /** 1065's own limit function, asked once as if its first lock was `ago` seconds back. */
  const limit = (ago: number) => `SELECT pg_catalog.set_config('isaflow.m1065_start', pg_catalog.date_part('epoch', pg_catalog.clock_timestamp() - interval '${ago} seconds')::pg_catalog.text, true);
    ${between('CREATE OR REPLACE FUNCTION pg_temp.m1065_time_left()', '-- BEGIN lock tries')}\n${CALL}`;
  /** Then `next`, in one simple query as the runner sends it. */
  const after = (ago: number, next: string) => rolledBack((db) => outcome(db.query(`${limit(ago)}\n${next}`)));

  it('cancels a step that would pass it, and refuses to start one after it', async () => {
    expect(await after(0, 'SELECT 1')).toBe('ok');
    expect(await after(10, 'SELECT 1')).toBe('ok');
    expect(await after(14.5, 'SELECT pg_sleep(3)')).toBe('57014');
    expect(await after(16, 'SELECT 1')).toBe('57014');
  });

  /** Every top-level statement after the locks, its dollar-quoted bodies and comments taken out. */
  const statements = FILE.slice(FILE.indexOf('-- END lock tries')).replace(/\$(\w*)\$[\s\S]*?\$\1\$/g, '$body$').replace(/--.*$/gm, '')
    .split(';').map((x) => `${x.trim().replace(/\s+/g, ' ')};`).filter((x) => x !== ';' && !x.startsWith('SET LOCAL check_function_bodies'));

  it('is asked directly before every statement, and once more for the row the runner writes after the file', () => {
    const steps = statements.flatMap((x, i) => (x === CALL ? [] : [{ x: x.slice(0, 90), asked: statements[i - 1] === CALL }]));
    expect(steps.filter((s) => !s.asked)).toEqual([]);
    expect(steps).toHaveLength(64);
    expect(statements.at(-1)).toBe(CALL);
  });

  it('ends the session of a runner that stops answering, and lets one that answers finish', async () => {
    // 12 s after the first lock 3 s are left: each of the runner's two waits gets half, 1.5 s, so 2.2 s is too long.
    const runner = async (pause: number) => {
      const db = new Client({ connectionString: process.env.DATABASE_URL });
      let ended = '';
      db.on('error', (error: Error & { code?: string }) => { ended ||= error.code ?? error.message; });
      await db.connect();
      const settings = async () => (await db.query(
        "SELECT current_setting('idle_in_transaction_session_timeout') AS idle, current_setting('statement_timeout') AS statement")).rows[0];
      const before = await settings();
      const pid = (await db.query('SELECT pg_backend_pid() AS pid')).rows[0].pid as number;
      await db.query('BEGIN');
      await db.query(`${limit(12)}\nLOCK TABLE public.tax_directives IN SHARE ROW EXCLUSIVE MODE;`);
      await new Promise((resolve) => { setTimeout(resolve, pause); });
      const locks = (await pool.query("SELECT count(*)::int AS n FROM pg_locks WHERE pid = $1 AND relation = 'public.tax_directives'::regclass", [pid])).rows[0].n;
      if (ended) return { ended, locks };
      await db.query('SELECT 1');
      await db.query('COMMIT');
      const restored = JSON.stringify(await settings()) === JSON.stringify(before);
      await db.end();
      return { ended, locks, restored };
    };
    expect(await runner(300)).toEqual({ ended: '', locks: 1, restored: true });
    expect(await runner(2200)).toEqual({ ended: '25P03', locks: 0 });
  }, 20_000);

  const tries = between('-- BEGIN lock tries', '-- END lock tries').replace(/--.*$/gm, '');
  const locks = [...tries.matchAll(/LOCK TABLE ([\s\S]*?)\s+IN ([A-Z ]+) MODE( NOWAIT)?;/g)]
    .map((m) => ({ tables: [...m[1]!.matchAll(/public\.(\w+)/g)].map((t) => t[1]!), mode: `${m[2]}${m[3] ?? ''}` }));

  it('locks up front every table it rewrites, waiting for users alone', () => {
    const altered = statements.flatMap((x) => x.match(/^ALTER TABLE public\.(\w+)/)?.[1] ?? []);
    expect(locks.map((l) => l.mode)).toEqual(['ACCESS EXCLUSIVE', 'ACCESS EXCLUSIVE NOWAIT', 'SHARE NOWAIT', 'SHARE ROW EXCLUSIVE NOWAIT']);
    expect(locks[0]!.tables).toEqual(['users']);
    expect(['users', ...locks[1]!.tables].sort()).toEqual([...new Set(altered)].sort());
    expect(statements.filter((x) => x.startsWith('LOCK TABLE'))).toEqual([]);
  });

  it('and, against writes, the two it indexes or puts a trigger on', () => {
    const made = statements.flatMap((x) => x.match(/^CREATE (?:UNIQUE INDEX|INDEX|TRIGGER) .*? ON public\.(\w+)/)?.[1] ?? []);
    expect(made).toEqual(['company_users', 'tax_directives']);
    expect(locks.slice(2).map((l) => l.tables)).toEqual([['company_users'], ['tax_directives']]);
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
