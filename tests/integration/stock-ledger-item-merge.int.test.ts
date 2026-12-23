/**
 * An item merge does not succeed while a row still names the duplicate (Phase C1; docs/design/items-inventory-po-mcp.md), real PostgreSQL.
 * Row security leaves a row its UPDATE policy refuses out of an UPDATE without an error. Each case puts such a policy on one table, inside
 * a transaction that is rolled back, and merges as app_user. Nor does it start in a session whose active company is another one. Fixture route: isaflow_schema_fixture (assertDisposable). Never skips.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { callRoute, dropBillFixture, openRequest, seedBillFixture, type BillFixture } from './helpers/budgetBillFixture';
import { dropGrnExtras, dropMaintExtras } from './helpers/grnHarness';
import { dropStock, LINE_TABLES, seedLinesNaming, seedStockItem } from './helpers/stockWorld';
import { mergeEntities } from '@/modules/accounting/services/core/duplicateMergeService';
import { sql } from '@/lib/neon';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- pages/ is outside the src alias
import mergeRoute from '../../pages/api/accounting/duplicates-merge';

/** What the request's session has as its active company when the route calls the merge; undefined leaves what withAuth set. */
let active: string | undefined;
vi.mock('@/modules/accounting/services/core/duplicateMergeService', async (original) => {
  const real = await original<{ mergeEntities: (...a: unknown[]) => Promise<unknown> }>();
  return { ...real, mergeEntities: async (...a: unknown[]) => {
    if (active !== undefined) await sql`SELECT set_config('app.current_company_id', ${active}, true)`;
    return real.mergeEntities(...a);
  } };
});

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
let f: BillFixture; let second: BillFixture; let foreign: BillFixture;

beforeAll(async () => {
  [f, second, foreign] = [await seedBillFixture(pool, 'item-merge'), await seedBillFixture(pool, 'item-merge-2'), await seedBillFixture(pool, 'item-merge-3')];
  await pool.query("INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, 'owner')", [second.co, f.owner]);
}, 60_000);
afterAll(async () => {
  try {
    await pool.query('DELETE FROM company_users WHERE company_id = $1 AND user_id = $2', [second.co, f.owner]);
    await dropBillFixture(pool, second); await dropBillFixture(pool, foreign);
    for (const [lines, parent, key] of [['customer_invoice_items', 'customer_invoices', 'invoice_id'], ['customer_sales_order_items', 'customer_sales_orders', 'sales_order_id'],
      ['customer_quote_lines', 'customer_quotes', 'quote_id'], ['supplier_invoice_items', 'supplier_invoices', 'supplier_invoice_id']]) {
      await pool.query(`DELETE FROM ${lines} l USING ${parent} d WHERE d.id = l.${key} AND d.company_id = $1`, [f.co]);
      await pool.query(`DELETE FROM ${parent} WHERE company_id = $1`, [f.co]);
    }
    await dropGrnExtras(pool, f); await dropStock(pool, f); await pool.query('DELETE FROM products WHERE company_id = $1', [f.co]);
    await dropMaintExtras(pool, f); await pool.query('DELETE FROM customers WHERE company_id = $1', [f.co]); await dropBillFixture(pool, f);
  } finally { await pool.end(); }
}, 60_000);

const TABLES = [...LINE_TABLES, 'stock_movements'] as const;
const KIND = ['supplier invoice lines', 'customer invoice lines', 'purchase order lines', 'sales order lines', 'quote lines', 'stock movements'];

/** Two items, and one row in each table naming the second (the stock movement is a legacy product row). */
async function pair() {
  const [keep, duplicate] = [await seedStockItem(pool, f, false), await seedStockItem(pool, f, false)];
  const product = (await pool.query("INSERT INTO products (company_id, code, name) VALUES ($1, $2, 'p') RETURNING id", [f.co, crypto.randomUUID().slice(0, 8)])).rows[0].id;
  const movement = (await pool.query(`INSERT INTO stock_movements (company_id, product_id, item_id, movement_type, quantity, unit_cost, total_cost)
    VALUES ($1, $2, $3, 'purchase', 1, 1, 1) RETURNING id`, [f.co, product, duplicate])).rows[0].id;
  return { keep, duplicate, rows: [...await seedLinesNaming(pool, f, duplicate), String(movement)] };
}

type Request = Awaited<ReturnType<typeof openRequest>>;
/** What each row names now and whether the duplicate is deleted, as the transaction would commit it. */
async function state(req: Request, rows: string[], duplicate: string) {
  await req.client.query('RESET ROLE');
  const named: string[] = [];
  for (const [i, table] of TABLES.entries()) named.push(String((await req.client.query(`SELECT item_id FROM ${table} WHERE id = $1`, [rows[i]])).rows[0].item_id));
  const { deleted } = (await req.client.query('SELECT deleted_at IS NOT NULL AS deleted FROM items WHERE id = $1', [duplicate])).rows[0];
  return { named, deleted };
}
const merge = (req: Request, keep: string, duplicate: string) =>
  req.run(() => mergeEntities(f.co, 'item', keep, duplicate, f.owner, (async () => undefined) as never)).then((v) => ({ v, err: null }), (err: unknown) => ({ v: null, err }));

describe('an item merge', () => {
  it('moves a row of every kind, then deletes the duplicate', async () => {
    const { keep, duplicate, rows } = await pair();
    const req = await openRequest(pool, f, f.owner);
    try {
      expect((await merge(req, keep, duplicate)).v).toEqual({ reassignedTransactions: TABLES.length });
      expect(await state(req, rows, duplicate)).toEqual({ named: TABLES.map(() => keep), deleted: true });
    } finally { await req.rollback(); }
  });

  it.each(TABLES.map((table, i) => [table, KIND[i]!]))('that cannot update a row of %s is refused, and takes back what it had moved', async (table, kind) => {
    const { keep, duplicate, rows } = await pair();
    const req = await openRequest(pool, f, f.owner);
    try {
      await req.client.query('RESET ROLE');
      await req.client.query(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`);
      await req.client.query(`CREATE POLICY zz_all ON ${table} FOR ALL TO app_user USING (true) WITH CHECK (true)`);
      await req.client.query(`CREATE POLICY zz_no_update ON ${table} AS RESTRICTIVE FOR UPDATE TO app_user USING (false)`);
      await req.client.query('SET LOCAL ROLE app_user');
      expect((await merge(req, keep, duplicate)).err).toMatchObject({
        code: 'ITEM_STOCK_REFUSED', field: 'duplicateId', message: expect.stringMatching(new RegExp(`^The merge was not done: .*\\(${kind}: 1\\)\\. Nothing was changed`)),
      });
      expect(await state(req, rows, duplicate)).toEqual({ named: TABLES.map(() => duplicate), deleted: false });
    } finally { await req.rollback(); }
  });

  it.each([['none', () => ''], ['another company of the user', () => second.co], ['a company the user is no member of', () => foreign.co]])(
    'through the route with an active company that is not the merged one (%s) is a 500 that names it, and changes nothing', async (_, company) => {
      const { keep, duplicate, rows } = await pair();
      active = company();
      const r = await callRoute(mergeRoute, f, f.owner, '/api/accounting/duplicates-merge', { entityType: 'item', primaryId: keep, duplicateId: duplicate })
        .finally(() => { active = undefined; });
      expect(r.statusCode, JSON.stringify(r.body)).toBe(500);
      const req = await openRequest(pool, f, f.owner);
      try {
        await req.client.query("SELECT set_config('app.current_company_id', $1, true)", [company()]);
        expect(String((await merge(req, keep, duplicate)).err)).toContain(`the active company of the database session (${company() || 'none'}) is not the company it writes (${f.co})`);
        expect(await state(req, rows, duplicate)).toEqual({ named: TABLES.map(() => duplicate), deleted: false });
      } finally { await req.rollback(); }
    });
});
