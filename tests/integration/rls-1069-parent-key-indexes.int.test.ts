/**
 * Migration 1069's three parent-key indexes: each is built only where no usable index already leads with the key
 * (migration 311 has the same three under other names), and the rollback drops only what 1069 built.
 * Each test runs in one transaction that is rolled back.
 */
import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool, type PoolClient } from 'pg';
import { assertLocalFixtureDbUrl } from './fixtureDbGuard';
import { CHILDREN, withoutParentKeyIndex } from './rls-1069-child-tables.helpers';

assertLocalFixtureDbUrl('DATABASE_URL', process.env.DATABASE_URL, ['isaflow_schema_fixture']);

const MIGRATION = readFileSync('scripts/migrations/sql/1069_child_table_parent_join_rls.sql', 'utf8');
const ROLLBACK = readFileSync('scripts/rollback/1069_child_table_parent_join_rls.sql', 'utf8');
/** [table, parent key, 311's index, 1069's index] */
const KEYS = [
  ['customer_invoice_items', 'invoice_id', 'idx_cii_invoice_id', 'idx_customer_invoice_items_invoice'],
  ['customer_quote_lines', 'quote_id', 'idx_cql_quote_id', 'idx_customer_quote_lines_quote'],
  ['customer_sales_order_items', 'sales_order_id', 'idx_csoi_sales_order_id', 'idx_customer_sales_order_items_order'],
] as const;
const FROM_311: string[] = KEYS.map((k) => k[2]);
const FROM_1069: string[] = KEYS.map((k) => k[3]);

let pool: Pool;
let c: PoolClient;

beforeAll(() => { pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 }); });
afterAll(() => pool.end());
beforeEach(async () => {
  c = await pool.connect();
  await c.query('BEGIN');
  // The state before 1069 on a database without 311's indexes.
  await c.query(ROLLBACK);
  for (const name of FROM_311) await c.query(`DROP INDEX IF EXISTS public.${name}`);
  expect(await leading()).toEqual([]);
});
afterEach(async () => {
  await c.query('ROLLBACK');
  c.release();
});

/** Every index, usable or not, whose first column is one of the three parent keys, in KEYS order. */
async function leading(): Promise<string[]> {
  const out: string[] = [];
  for (const [table, key] of KEYS) {
    const r = await c.query(`SELECT i.indexrelid::regclass::text AS name FROM pg_index i
      JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
      WHERE i.indrelid = $1::regclass AND a.attname = $2 ORDER BY 1`, [`public.${table}`, key]);
    out.push(...r.rows.map((x) => x.name as string));
  }
  return out;
}

describe('1069: parent-key indexes', () => {
  it('absent: builds its three, a second run adds none, and the rollback drops them', async () => {
    await c.query(MIGRATION);
    expect(await leading()).toEqual(FROM_1069);
    await c.query(MIGRATION);
    expect(await leading()).toEqual(FROM_1069);
    await c.query(ROLLBACK);
    expect(await leading()).toEqual([]);
  });

  it('311\'s present: builds no duplicate, on a second run either, and the rollback leaves 311\'s', async () => {
    for (const [table, key, name] of KEYS) await c.query(`CREATE INDEX ${name} ON public.${table} (${key})`);
    await c.query(MIGRATION);
    expect(await leading()).toEqual(FROM_311);
    await c.query(MIGRATION);
    expect(await leading()).toEqual(FROM_311);
    await c.query(ROLLBACK);
    expect(await leading()).toEqual(FROM_311);
  });

  it('one already there under a name 1069 uses is left by the rollback', async () => {
    const [table, key, , name] = KEYS[0];
    await c.query(`CREATE INDEX ${name} ON public.${table} (${key})`);
    await c.query(MIGRATION);
    await c.query(ROLLBACK);
    expect(await leading()).toEqual([name]);
  });

  it('each table is judged on its own: with one of 311\'s present, only the other two are built', async () => {
    const [table, key, name] = KEYS[1];
    await c.query(`CREATE INDEX ${name} ON public.${table} (${key})`);
    await c.query(MIGRATION);
    expect(await leading()).toEqual([FROM_1069[0], name, FROM_1069[2]]);
    await c.query(ROLLBACK);
    expect(await leading()).toEqual([name]);
  });

  it('a partial, an invalid or a non-btree index does not count, nor one where the key comes second', async () => {
    await c.query('CREATE INDEX zz_partial ON public.customer_invoice_items (invoice_id) WHERE invoice_id IS NOT NULL');
    await c.query('CREATE INDEX zz_second ON public.customer_invoice_items (id, invoice_id)');
    await c.query('CREATE INDEX zz_invalid ON public.customer_quote_lines (quote_id)');
    await c.query("UPDATE pg_index SET indisvalid = false WHERE indexrelid = 'public.zz_invalid'::regclass");
    await c.query('CREATE INDEX zz_hash ON public.customer_sales_order_items USING hash (sales_order_id)');
    await c.query(MIGRATION);
    expect(await leading()).toEqual([FROM_1069[0], 'zz_partial', FROM_1069[1], 'zz_invalid', FROM_1069[2], 'zz_hash']);
  });

  it('every child table is locked ACCESS EXCLUSIVE before the first index is built (no lock upgrade)', async () => {
    // A fresh transaction: beforeEach's rollback already holds all the locks this test looks for.
    await c.query('ROLLBACK');
    await c.query('BEGIN');
    await c.query(`DROP INDEX IF EXISTS public.${FROM_1069[0]}, public.${FROM_311[0]}`);
    await c.query(`CREATE TEMP TABLE zz_locked (name text) ON COMMIT DROP;
      CREATE FUNCTION public.zz_1069_locks() RETURNS event_trigger LANGUAGE plpgsql AS $f$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM zz_locked) THEN
          INSERT INTO zz_locked SELECT cl.relname FROM pg_locks l JOIN pg_class cl ON cl.oid = l.relation
           WHERE l.pid = pg_backend_pid() AND l.mode = 'AccessExclusiveLock' AND l.granted AND cl.relkind = 'r';
        END IF;
      END $f$;
      CREATE EVENT TRIGGER zz_1069_locks ON ddl_command_start WHEN TAG IN ('CREATE INDEX') EXECUTE FUNCTION public.zz_1069_locks()`);
    await c.query(MIGRATION);
    const r = await c.query('SELECT name FROM zz_locked WHERE name = ANY ($1)', [CHILDREN.map((ch) => ch.table)]);
    expect(r.rows.map((x) => x.name).sort()).toEqual(CHILDREN.map((ch) => ch.table).sort());
  });

  it('the all-table cost check reports a key whose only index is invalid, partial or not btree', async () => {
    const three = CHILDREN.filter((ch) => KEYS.some(([table]) => table === ch.table));
    await c.query(MIGRATION);
    expect(await withoutParentKeyIndex(c, three)).toEqual([]);
    await c.query('UPDATE pg_index SET indisvalid = false WHERE indexrelid = $1::regclass', [`public.${FROM_1069[0]}`]);
    expect(await withoutParentKeyIndex(c, three)).toEqual(['customer_invoice_items.invoice_id']);
    await c.query(`DROP INDEX public.${FROM_1069[1]}, public.${FROM_1069[2]}`);
    await c.query('CREATE INDEX zz_partial ON public.customer_quote_lines (quote_id) WHERE quote_id IS NOT NULL');
    await c.query('CREATE INDEX zz_hash ON public.customer_sales_order_items USING hash (sales_order_id)');
    expect(await withoutParentKeyIndex(c, three)).toEqual(KEYS.map(([table, key]) => `${table}.${key}`));
  });
});
