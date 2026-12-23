/**
 * The stock ledger's rules in the service and in the database (Phase C1 slice 1, migration 1069; docs/design/items-inventory-po-mcp.md
 * rules 1-3, 7-9), real PostgreSQL, as app_user: never negative on the day or later, one line one movement, tenant isolation, append-only
 * rows, no cost, and what the item master may no longer do. Fixture route: isaflow_schema_fixture (assertDisposable). Never skips.
 */
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool, type PoolClient } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { callRoute, dropBillFixture, openRequest, seedBillFixture, type BillFixture } from './helpers/budgetBillFixture';
import { callTool, dropGrnExtras, dropMaintExtras } from './helpers/grnHarness';
import { outcome } from './helpers/lockWait';
import { dropStock, move, movementsOf, moves, onHand, seedItemPo, seedStockItem, seedWarehouse } from './helpers/stockWorld';
import { prepareStock, prepareStockReversal, writeStock } from '@/modules/accounting/services/items/stockLedgerService';
import { updateItem } from '@/modules/accounting/services/items/itemService';
import { mergeEntities } from '@/modules/accounting/services/core/duplicateMergeService';
import { purgeExpiredDeletes } from '@/modules/accounting/services/core/softDeletePurge';
import { getStockValuation } from '@/modules/accounting/services/items/stockValuationService';
import { WIPE_STEPS, deleteSql } from '../../scripts/lib/demoReseed/wipePlan';
import { updateItemTool } from '@/lib/mcp/tools/itemWriteTools';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- pages/ is outside the src alias
import itemsRoute from '../../pages/api/accounting/items';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- pages/ is outside the src alias
import mergeRoute from '../../pages/api/accounting/duplicates-merge';

assertDisposable();
const MIGRATION = readFileSync('scripts/migrations/sql/1069_stock_ledger_item_rows.sql', 'utf8');
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 10 });
let f: BillFixture;
let g: BillFixture;
let item: string;
let wh: string;

beforeAll(async () => {
  f = await seedBillFixture(pool, 'stock-guards');
  g = await seedBillFixture(pool, 'stock-guards-other');
  wh = await seedWarehouse(pool, f.co, 'GUARD', { isDefault: true });
}, 60_000);
beforeEach(async () => { item = await seedStockItem(pool, f); });
afterAll(async () => {
  try {
    for (const x of [f, g]) { await dropGrnExtras(pool, x); await dropStock(pool, x); await dropMaintExtras(pool, x); await dropBillFixture(pool, x); }
  } finally { await pool.end(); }
}, 60_000);

const inn = (quantity: number | string, movementDate: string, extra = {}) => ({ itemId: item, movementType: 'grn', quantity, movementDate, ...extra });
const out = (quantity: number | string, movementDate: string, extra = {}) => ({ itemId: item, movementType: 'issue', quantity, movementDate, ...extra });

/** One statement as app_user of `fx`, rolled back; its SQLSTATE[:constraint] or 'ok'. */
async function asApp(fx: BillFixture, fn: (c: PoolClient) => Promise<unknown>): Promise<string> {
  const req = await openRequest(pool, fx, fx.owner);
  try { return await outcome(fn(req.client)); } finally { await req.rollback(); }
}
const ROW = { company_id: () => f.co, item_id: () => item, warehouse_id: () => wh, movement_type: () => 'grn', quantity: () => '1', movement_date: () => '2026-06-01', unit_cost: () => null, total_cost: () => null } as Record<string, () => unknown>;
const insertRow = (c: Pick<PoolClient, 'query'>, over: Record<string, unknown> = {}) => {
  const row: Record<string, unknown> = { ...Object.fromEntries(Object.entries(ROW).map(([k, v]) => [k, v()])), ...over };
  const cols = Object.keys(row);
  return c.query(`INSERT INTO stock_movements (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`, Object.values(row));
};

describe('never below zero (rule 7)', () => {
  it('a back-dated issue is refused when a LATER day would go negative, though its own day has enough', async () => {
    await move(pool, f, [inn(10, '2026-06-01')]);
    await move(pool, f, [out(8, '2026-06-20')]);
    await expect(move(pool, f, [out(3, '2026-06-10')])).rejects.toMatchObject({
      refusal: 'insufficient_stock', shortfalls: [{ itemId: item, warehouseId: wh, date: '2026-06-20', balance: '-1' }],
    });
    await move(pool, f, [out(2, '2026-06-10')]);
    expect(await onHand(pool, item)).toBe('0');
  });

  it('an issue before the stock arrived is refused though today has enough; receipts and issues of one day net', async () => {
    await move(pool, f, [inn(5, '2026-06-10')]);
    await expect(move(pool, f, [out(1, '2026-06-09')])).rejects.toMatchObject({ shortfalls: [{ date: '2026-06-09' }] });
    await move(pool, f, [out(5, '2026-06-10')]);
    await expect(move(pool, f, [out('0.0001', '2026-06-11')])).rejects.toMatchObject({ refusal: 'insufficient_stock' });
  });

  it('is judged per warehouse, over every line of the call together, to four exact decimals', async () => {
    const site = await seedWarehouse(pool, f.co, `S-${item.slice(0, 6)}`);
    await move(pool, f, [inn('0.1', '2026-06-01'), inn('0.2', '2026-06-01'), inn(5, '2026-06-01', { warehouseId: site })]);
    await expect(move(pool, f, [out('0.2', '2026-06-02'), out('0.1001', '2026-06-02')])).rejects.toMatchObject({ shortfalls: [{ warehouseId: wh, balance: '-0.0001' }] });
    await move(pool, f, [out('0.2', '2026-06-02'), out('0.1', '2026-06-02')]);
    expect(await onHand(pool, item)).toBe('5');
    // What arrives in one warehouse in the same call does not cover what leaves another.
    await expect(move(pool, f, [inn(3, '2026-06-02', { warehouseId: site }), out(1, '2026-06-02')])).rejects.toMatchObject({ shortfalls: [{ warehouseId: wh, balance: '-1' }] });
  });

  it('a legacy product row that also names the item is not part of its stock', async () => {
    const product = String((await pool.query("INSERT INTO products (company_id, code, name) VALUES ($1, $2, 'p') RETURNING id", [f.co, `L-${item.slice(0, 6)}`])).rows[0].id);
    try {
      await pool.query("INSERT INTO stock_movements (company_id, product_id, item_id, warehouse_id, movement_type, quantity, movement_date) VALUES ($1, $2, $3, $4, 'purchase', 50, '2026-06-01')", [f.co, product, item, wh]);
      await expect(move(pool, f, [out(1, '2026-06-02')])).rejects.toMatchObject({ shortfalls: [{ balance: '-1' }] });
      await move(pool, f, [inn(2, '2026-06-01')]);
      expect(await onHand(pool, item)).toBe('2');
    } finally {
      await pool.query('DELETE FROM stock_movements WHERE product_id = $1', [product]);
      await pool.query('DELETE FROM products WHERE id = $1', [product]);
    }
  });

  it('a future date is refused; an untracked item writes nothing', async () => {
    await expect(move(pool, f, [inn(1, '2999-01-01')])).rejects.toMatchObject({ refusal: 'future_stock_date' });
    const plain = await seedStockItem(pool, f, false);
    await move(pool, f, [inn(1, '2026-06-01', { itemId: plain })]);
    expect(await movementsOf(pool, plain)).toEqual([]);
  });
});

describe('one source line, one movement', () => {
  it('a retry of the same line is refused by the index and writes no duplicate; the same reversal twice writes one', async () => {
    const sourceLineId = crypto.randomUUID();
    await move(pool, f, [inn(4, '2026-06-01', { sourceLineId })]);
    await expect(move(pool, f, [inn(4, '2026-06-01', { sourceLineId })])).rejects.toMatchObject({ code: '23505', constraint: 'stock_movements_source_line_key' });
    expect(await onHand(pool, item)).toBe('4');
    const doc = (await movementsOf(pool, item))[0]!.reference_id;
    const undo = async () => {
      const req = await openRequest(pool, f, f.owner);
      const n = await req.run(async () => {
        const p = await prepareStockReversal(f.co, { type: 'test_document', id: doc });
        if (p) await writeStock(p, { type: 'test_document', id: doc }, f.owner);
        return p?.movements.length ?? 0;
      });
      await req.commit();
      return n;
    };
    expect([await undo(), await undo()]).toEqual([1, 0]);
    expect(await movementsOf(pool, item)).toHaveLength(2);
    expect(await onHand(pool, item)).toBe('0');
  });
});

describe('the database refuses, as app_user', () => {
  it('another company\'s item or warehouse, a warehouse with no company, another company\'s row', async () => {
    const foreignItem = await seedStockItem(pool, g);
    const foreignWh = await seedWarehouse(pool, g.co, `F-${item.slice(0, 6)}`);
    const noCompany = await seedWarehouse(pool, null, `N-${item.slice(0, 6)}`);
    try {
      expect(await asApp(f, (c) => insertRow(c))).toBe('ok');
      expect(await asApp(f, (c) => insertRow(c, { item_id: foreignItem }))).toBe('23503:stock_movements_company_item_fkey');
      expect(await asApp(f, (c) => insertRow(c, { warehouse_id: foreignWh }))).toBe('23503:stock_movements_company_warehouse_fkey');
      expect(await asApp(f, (c) => insertRow(c, { warehouse_id: noCompany }))).toBe('23503:stock_movements_company_warehouse_fkey');
      expect(await asApp(f, (c) => insertRow(c, { company_id: g.co, item_id: foreignItem, warehouse_id: foreignWh }))).toBe('42501');
      const req = await openRequest(pool, f, f.owner);
      try {
        const seen = (await req.client.query('SELECT DISTINCT company_id FROM warehouses')).rows;
        expect(seen).toEqual([{ company_id: f.co }]);
        expect(await req.run(() => prepareStock(f.co, moves([{ ...inn(1, '2026-06-01'), itemId: foreignItem }])))).toBeNull();
      } finally { await req.rollback(); }
    } finally { await pool.query('DELETE FROM warehouses WHERE id = $1', [noCompany]); }
  });

  it('an item row without its company, date or warehouse, with a cost, a non-positive or NaN quantity, or a count; a row naming nothing', async () => {
    const bad: Array<Record<string, unknown>> = [{ movement_date: null }, { warehouse_id: null }, { unit_cost: 0 }, { total_cost: 0 }, { quantity: '0' }, { quantity: '-1' }, { quantity: 'NaN' }, { movement_type: 'count' }];
    for (const over of bad) expect(await asApp(f, (c) => insertRow(c, over)), JSON.stringify(over)).toBe('23514:stock_movements_item_row');
    // The company-filling trigger finds no product: company_id stays NULL and the row is refused, for the owner too.
    expect(await outcome(insertRow(pool, { company_id: null }))).toBe('23514:stock_movements_item_row');
    expect(await outcome(insertRow(pool, { item_id: null }))).toBe('23514:stock_movements_product_or_item');
  });

  it('a reversal that is not of its own original: another item, quantity or company, itself, or none', async () => {
    await move(pool, f, [inn(5, '2026-06-01')]);
    const original = (await pool.query('SELECT id FROM stock_movements WHERE item_id = $1', [item])).rows[0].id;
    const other = await seedStockItem(pool, f);
    const rev = { movement_type: 'grn_reversal', quantity: '5', reverses_movement_id: original };
    expect(await asApp(f, (c) => insertRow(c, rev))).toBe('ok');
    expect(await asApp(f, (c) => insertRow(c, { ...rev, quantity: '4' }))).toBe('23503:stock_movements_reversal_fkey');
    expect(await asApp(f, (c) => insertRow(c, { ...rev, item_id: other }))).toBe('23503:stock_movements_reversal_fkey');
    expect(await asApp(f, (c) => insertRow(c, { ...rev, reverses_movement_id: null }))).toBe('23514:stock_movements_reversal_shape');
    const self = crypto.randomUUID();
    expect(await asApp(f, (c) => insertRow(c, { ...rev, id: self, reverses_movement_id: self }))).toBe('23514:stock_movements_reversal_shape');
    const [gi, gw] = [await seedStockItem(pool, g), await seedWarehouse(pool, g.co, `R-${item.slice(0, 6)}`)];
    expect(await asApp(g, (c) => insertRow(c, { ...rev, company_id: g.co, item_id: gi, warehouse_id: gw }))).toBe('23503:stock_movements_reversal_fkey');
  });

  it('changing or deleting an item row; a legacy product row keeps only its item link writable', async () => {
    await move(pool, f, [inn(5, '2026-06-01')]);
    const other = await seedStockItem(pool, f);
    expect(await asApp(f, (c) => c.query('UPDATE stock_movements SET quantity = 6 WHERE item_id = $1', [item]))).toBe('42501');
    expect(await asApp(f, (c) => c.query('UPDATE stock_movements SET item_id = $2 WHERE item_id = $1', [item, other]))).toBe('23514:stock_movements_item_rows_append_only');
    expect(await asApp(f, (c) => c.query('DELETE FROM stock_movements WHERE item_id = $1', [item]))).toBe('42501');
    // Not even the owner updates one: no role is exempt.
    expect(await outcome(pool.query('UPDATE stock_movements SET quantity = 6 WHERE item_id = $1', [item]))).toBe('23514:stock_movements_item_rows_append_only');
    for (const role of ['app_service', 'platform_admin']) {
      const p = (await pool.query("SELECT has_table_privilege($1, 'stock_movements', 'DELETE') AS d, has_table_privilege($1, 'stock_movements', 'UPDATE') AS u", [role])).rows[0];
      expect(p, role).toEqual({ d: false, u: false });
    }
    expect((await pool.query('SELECT * FROM public.app_service_policy_drift()')).rows).toEqual([]);
  });
});

describe('the item master', () => {
  const put = (body: Record<string, unknown>) => callRoute(itemsRoute, f, f.owner, '/api/accounting/items', { id: item, ...body }, { method: 'PUT' });
  const isTracked = async () => (await pool.query('SELECT inventory_tracked FROM items WHERE id = $1', [item])).rows[0].inventory_tracked;

  it('PUT current_qty is refused for a tracked item, with nothing else of the edit written, and still set on an untracked one', async () => {
    await move(pool, f, [inn(5, '2026-06-01')]);
    const refused = await put({ current_qty: 99, description: 'changed' });
    expect(refused.statusCode).toBe(422);
    expect(JSON.stringify(refused.body)).toContain('cannot be set here');
    expect((await pool.query('SELECT description, trim_scale(current_qty)::text AS q FROM items WHERE id = $1', [item])).rows[0]).toMatchObject({ q: '5', description: expect.not.stringMatching('changed') });
    expect((await put({ description: 'renamed' })).statusCode).toBe(200);
    const plain = await seedStockItem(pool, f, false);
    expect((await put({ id: plain, current_qty: 7 })).statusCode).toBe(200);
    expect(await onHand(pool, plain)).toBe('7');
  });

  it('tracking stays on once there are movements: REST service, MCP update_item, a raw UPDATE; without movements it goes off', async () => {
    await move(pool, f, [inn(5, '2026-06-01')]);
    expect((await put({ item_type: 'service' })).statusCode).toBe(422);
    for (const patch of [{ inventory_tracked: false }, { inventory_tracked: false, item_type: 'service' }]) {
      for (const dry_run of [true, false]) {
        const r = await callTool(pool, f, updateItemTool, { item_id: item, ...patch, dry_run }, { scopes: ['write:items'] });
        expect(r.isError, r.text).toBe(true);
        expect(r.text).toContain('has_stock_movements');
      }
    }
    expect(await asApp(f, (c) => c.query('UPDATE items SET inventory_tracked = false WHERE id = $1', [item]))).toBe('23514:items_keep_tracking_with_stock');
    expect(await isTracked()).toBe(true);
    item = await seedStockItem(pool, f);
    expect((await put({ item_type: 'service' })).statusCode).toBe(200);
    expect(await isTracked()).toBe(false);
  });

  it('turning tracking on makes current_qty the ledger\'s sum, not what the items API last wrote', async () => {
    item = await seedStockItem(pool, f, false);
    await pool.query('UPDATE items SET current_qty = 12 WHERE id = $1', [item]);
    const r = await callTool(pool, f, updateItemTool, { item_id: item, inventory_tracked: true }, { scopes: ['write:items'] });
    expect(r.isError, r.text).toBe(false);
    expect(await onHand(pool, item)).toBe('0');
  });

  it('a merge is refused when the duplicate has stock rows, before anything moves; the other way round it goes through', async () => {
    const dup = await seedStockItem(pool, f);
    const po = await seedItemPo(pool, f, [dup]);
    await move(pool, f, [inn(5, '2026-06-01', { itemId: dup })]);
    const merge = (primaryId: string, duplicateId: string) => callRoute(mergeRoute, f, f.owner, '/api/accounting/duplicates-merge', { entityType: 'item', primaryId, duplicateId });
    const refused = await merge(item, dup);
    expect(refused.statusCode).toBe(400);
    expect(JSON.stringify(refused.body)).toContain('Merge the other way');
    expect((await pool.query('SELECT item_id FROM po_items WHERE id = $1', [po.items[0]])).rows[0].item_id).toBe(dup);
    expect((await merge(dup, item)).statusCode).toBe(200);
    expect(await onHand(pool, dup)).toBe('5');
    item = await seedStockItem(pool, f);
    await move(pool, f, [inn(1, '2026-06-01')]);
    expect(JSON.stringify((await merge(item, dup)).body)).toContain('Both items have stock movements');
  });

  it('the purge keeps a deleted item that has stock rows; the stock valuation does not count them; the demo wipe removes them', async () => {
    await move(pool, f, [inn(5, '2026-06-01')]);
    await move(pool, f, [out(1, '2026-06-02')]);
    const v = await (async () => { const req = await openRequest(pool, f, f.owner); try { return await req.run(() => getStockValuation(f.co, '2026-12-31')); } finally { await req.rollback(); } })();
    expect(v).toMatchObject({ rows: [], totalQuantity: 0, disclosures: [] });
    await pool.query("UPDATE items SET deleted_at = now() - interval '1 hour' WHERE id = $1", [item]);
    const req = await openRequest(pool, f, f.owner);
    await req.run(() => purgeExpiredDeletes(f.co));
    await req.commit();
    expect((await pool.query('SELECT 1 FROM items WHERE id = $1', [item])).rowCount).toBe(1);
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const doc = (await c.query("SELECT id FROM stock_movements WHERE item_id = $1 AND movement_type = 'grn'", [item])).rows[0].id;
      expect(doc).toBeTruthy();
      await c.query(deleteSql(WIPE_STEPS.find((s) => s.table === 'stock_movements')!), [f.co]);
      expect((await c.query('SELECT count(*)::int AS n FROM stock_movements WHERE company_id = $1', [f.co])).rows[0].n).toBe(0);
    } finally { await c.query('ROLLBACK'); c.release(); }
  });

  it('updateItem and mergeEntities refuse by themselves, whoever calls them', async () => {
    await move(pool, f, [inn(5, '2026-06-01')]);
    const other = await seedStockItem(pool, f);
    const req = await openRequest(pool, f, f.owner);
    try {
      await expect(req.run(() => updateItem(f.co, { id: item, current_qty: 1 }))).rejects.toMatchObject({ field: 'current_qty' });
      await expect(req.run(() => mergeEntities(f.co, 'item', other, item, f.owner, {} as never))).rejects.toMatchObject({ field: 'duplicateId' });
    } finally { await req.rollback(); }
  });
});

describe('migration 1069', () => {
  it('is idempotent on a database with item rows, and folds two defaults of a company into the oldest', async () => {
    await move(pool, f, [inn(5, '2026-06-01')]);
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query('DROP INDEX warehouses_company_default_key');
      await c.query("INSERT INTO warehouses (company_id, code, name, is_default) VALUES ($1, 'SECOND', 'second', true)", [f.co]);
      await c.query(MIGRATION);
      expect((await c.query('SELECT code FROM warehouses WHERE company_id = $1 AND is_default', [f.co])).rows).toEqual([{ code: 'GUARD' }]);
      expect((await c.query("SELECT conname FROM pg_constraint WHERE conrelid = 'stock_movements'::regclass AND NOT convalidated")).rows).toEqual([]);
    } finally { await c.query('ROLLBACK'); c.release(); }
  });

  it('leaves the previous release writing: a product row with the column defaults, and its item link re-pointed', async () => {
    const product = String((await pool.query("INSERT INTO products (company_id, code, name) VALUES ($1, $2, 'p') RETURNING id", [f.co, `P-${item.slice(0, 6)}`])).rows[0].id);
    try {
      const req = await openRequest(pool, f, f.owner);
      try {
        const row = (await req.client.query("INSERT INTO stock_movements (company_id, product_id, item_id, movement_type, quantity) VALUES ($1, $2, $3, 'purchase', 2) RETURNING id, unit_cost", [f.co, product, item])).rows[0];
        expect(row.unit_cost).toBe('0.00');
        const other = (await req.client.query("INSERT INTO items (company_id, code, description) VALUES ($1, $2, 'x') RETURNING id", [f.co, `X-${item.slice(0, 6)}`])).rows[0].id;
        expect((await req.client.query('UPDATE stock_movements SET item_id = $2 WHERE id = $1', [row.id, other])).rowCount).toBe(1);
      } finally { await req.rollback(); }
    } finally { await pool.query('DELETE FROM products WHERE id = $1', [product]); }
  });
});
