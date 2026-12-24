/**
 * Clearing a quantity typed by hand (Phase C1, migration 1070; docs/design/items-inventory-po-mcp.md rule 11), real PostgreSQL, as app_user:
 * only an explicit request does it (update_item / bulk_upsert_items clear_typed_quantity, items API current_qty 0), it sets 0 and never
 * another quantity, it writes no movement, and it is refused when the item has movements. Fixture route: isaflow_schema_fixture
 * (assertDisposable). Never skips.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { callRoute, dropBillFixture, openRequest, seedBillFixture, type BillFixture } from './helpers/budgetBillFixture';
import { callTool, dropGrnExtras, dropMaintExtras, grnArgs } from './helpers/grnHarness';
import { waitUntilBlocked } from './helpers/lockWait';
import { dropStock, itemCode, itemState, move, movementsOf, productRowNaming, seedItemPo, seedStockItem, seedWarehouse, trackedTyped } from './helpers/stockWorld';
import { applyItemPlan, planItemBatch } from '@/modules/accounting/services/items/itemUpsertService';
import { bulkUpsertItemsTool, updateItemTool } from '@/lib/mcp/tools/itemWriteTools';
import { createGoodsReceivedTool as create } from '@/lib/mcp/tools/writeCreateGoodsReceived';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- pages/ is outside the src alias
import itemsRoute from '../../pages/api/accounting/items';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 10 });
let f: BillFixture;
let wh: string;
let item: string;

beforeAll(async () => {
  f = await seedBillFixture(pool, 'stock-typed-clear');
  wh = await seedWarehouse(pool, f.co, 'TYPED', { isDefault: true });
}, 60_000);
beforeEach(async () => { item = await seedStockItem(pool, f, false); });
afterAll(async () => {
  try { await dropGrnExtras(pool, f); await dropStock(pool, f); await dropMaintExtras(pool, f); await dropBillFixture(pool, f); } finally { await pool.end(); }
}, 60_000);

const type = (id: string, qty: string | null) => pool.query('UPDATE items SET current_qty = $2 WHERE id = $1', [id, qty]);
const update = (args: Record<string, unknown>) => callTool(pool, f, updateItemTool, { item_id: item, ...args }, { scopes: ['write:items'] });
const bulk = (items: Array<Record<string, unknown>>, dry_run: boolean) => callTool(pool, f, bulkUpsertItemsTool, { items, dry_run }, { scopes: ['write:items'] });
const put = (body: Record<string, unknown>) => callRoute(itemsRoute, f, f.owner, '/api/accounting/items', { id: item, ...body }, { method: 'PUT' });
const settle = <T>(p: Promise<T>) => p.then((value) => ({ value, err: undefined }), (err: Record<string, unknown>) => ({ value: undefined, err }));

describe('clearing a typed quantity', () => {
  const receive = async () => {
    const po = await seedItemPo(pool, f, [item]);
    const r = await callTool(pool, f, create, grnArgs(po, [[0, 5]]));
    expect(r.isError, r.text).toBe(false);
    expect(await itemState(pool, item)).toEqual({ q: '5', t: true });
  };

  it('update_item on a tracked item: a dry run writes nothing, the live call sets 0 and no movement, and goods are then received', async () => {
    item = await trackedTyped(pool, f);
    for (const dry_run of [true, false]) {
      const r = await update({ clear_typed_quantity: true, dry_run });
      expect(r.isError, r.text).toBe(false);
      expect(r.body).toMatchObject({ outcome: 'updated', changed: ['quantity_on_hand'] });
      expect((await itemState(pool, item)).q).toBe(dry_run ? '25' : '0');
    }
    expect(await movementsOf(pool, item)).toEqual([]);
    expect((await update({ clear_typed_quantity: true })).body).toMatchObject({ outcome: 'unchanged' });
    await receive();
  });

  it('turning tracking on and clearing in one call: update_item and bulk_upsert_items', async () => {
    await type(item, '25');
    for (const dry_run of [true, false]) {
      const r = await update({ inventory_tracked: true, clear_typed_quantity: true, dry_run });
      expect(r.isError, r.text).toBe(false);
      expect(r.body.changed).toEqual(['inventory_tracked', 'quantity_on_hand']);
    }
    await receive();
    item = await seedStockItem(pool, f, false);
    await type(item, '25');
    const r = await bulk([{ code: await itemCode(pool, item), inventory_tracked: true, clear_typed_quantity: true }], false);
    expect(r.isError, r.text).toBe(false);
    await receive();
  });

  it('is refused, dry and live, when the item has movements: both tools and the items API', async () => {
    item = await seedStockItem(pool, f);
    await move(pool, f, [{ itemId: item, movementType: 'grn', quantity: 5, movementDate: '2026-06-01' }]);
    for (const dry_run of [true, false]) {
      expect((await update({ clear_typed_quantity: true, dry_run })).text).toMatch(/^has_stock_movements: /);
      expect(JSON.parse((await bulk([{ code: await itemCode(pool, item), clear_typed_quantity: true }], dry_run)).text)).toMatchObject({ refusals: [{ index: 0, code: 'has_stock_movements' }] });
    }
    expect((await put({ current_qty: 0 })).statusCode).toBe(422);
    expect((await itemState(pool, item)).q).toBe('5');
  });

  it('an old product row that names the item does not stop it: both tools\' plan and the items API', async () => {
    item = await trackedTyped(pool, f);
    await productRowNaming(pool, f, item, wh);
    expect((await update({ clear_typed_quantity: true, dry_run: true })).body).toMatchObject({ outcome: 'updated' });
    expect((await put({ current_qty: 0 })).statusCode).toBe(200);
    expect((await itemState(pool, item)).q).toBe('0');
  });

  it('stock received while the clearing waits for the item is not cleared', async () => {
    item = await trackedTyped(pool, f);
    const [holder, b] = [await pool.connect(), await openRequest(pool, f, f.owner)];
    try {
      await holder.query('BEGIN');
      await holder.query('UPDATE items SET current_qty = 0 WHERE id = $1', [item]);
      await holder.query(`INSERT INTO stock_movements (company_id, item_id, warehouse_id, movement_type, quantity, unit_cost, total_cost, movement_date, reference_type, reference_id, source_line_id)
        VALUES ($1, $2, $3, 'grn', 5, NULL, NULL, '2026-06-01', 'test_document', gen_random_uuid(), gen_random_uuid())`, [f.co, item, wh]);
      await holder.query('UPDATE items SET current_qty = 5 WHERE id = $1', [item]);
      const waiting = settle(b.run(async () => applyItemPlan(f.co, (await planItemBatch(f.co, [{ index: 0, fields: { clearTypedQuantity: true }, targetId: item }])).planned)));
      await waitUntilBlocked(pool, b.pid);
      await holder.query('COMMIT');
      expect((await waiting).err).toMatchObject({ name: 'ItemWriteConflict', code: 'has_stock_movements' });
    } finally { await holder.query('ROLLBACK'); holder.release(); await b.rollback(); }
    expect((await itemState(pool, item)).q).toBe('5');
  });

  it('the items API: 0 clears a tracked item, any other quantity is refused as before', async () => {
    item = await trackedTyped(pool, f);
    for (const current_qty of [26, 25, -1, 0.0001]) expect((await put({ current_qty })).statusCode, String(current_qty)).toBe(422);
    expect((await itemState(pool, item)).q).toBe('25');
    expect((await put({ current_qty: 0, description: 'cleared' })).statusCode).toBe(200);
    await receive();
  });

  it('the items API does not read an empty or odd value as 0, tracked or not', async () => {
    const tracked = await trackedTyped(pool, f);
    await type(item, '25');
    for (const id of [tracked, item]) {
      for (const current_qty of [null, '', ' ', false, true, [], [0], {}, 'abc', 'Infinity']) {
        expect((await put({ id, current_qty })).statusCode, JSON.stringify(current_qty)).toBe(422);
      }
      expect((await itemState(pool, id)).q).toBe('25');
    }
    expect((await put({ current_qty: '7.5' })).statusCode).toBe(200);
    expect((await itemState(pool, item)).q).toBe('7.5');
  });
});
