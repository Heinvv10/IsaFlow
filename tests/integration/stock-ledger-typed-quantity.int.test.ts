/**
 * A quantity typed by hand on an item is never replaced silently (Phase C1, migration 1070; docs/design/items-inventory-po-mcp.md rule 11),
 * real PostgreSQL, through the MCP tools, the app routes and raw SQL as app_user:
 *   - tracking is not turned on over it, and the first receipt of an item tracked before 1070 does not write over it: both are refused,
 *     naming the item and the quantity, with nothing written;
 *   - a cancel is not blocked by it.
 * Clearing it is in stock-ledger-typed-quantity-clear.int.test.ts.
 * Fixture route: isaflow_schema_fixture (assertDisposable). Never skips.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool, type PoolClient } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { callRoute, dropBillFixture, openRequest, seedBillFixture, type BillFixture } from './helpers/budgetBillFixture';
import { callTool, dropGrnExtras, dropMaintExtras, grnArgs, grnRows, poState, refusal } from './helpers/grnHarness';
import { outcome, waitUntilBlocked } from './helpers/lockWait';
import { dropStock, itemCode, itemState, move, movementsOf, moves, productRowNaming, seedItemPo, seedStockItem, seedWarehouse, trackedTyped } from './helpers/stockWorld';
import { withUserTriggersOff } from './helpers/triggerModes';
import { prepareStock } from '@/modules/accounting/services/items/stockLedgerService';
import { applyItemPlan, planItemBatch } from '@/modules/accounting/services/items/itemUpsertService';
import { bulkUpsertItemsTool, updateItemTool } from '@/lib/mcp/tools/itemWriteTools';
import { createGoodsReceivedTool as create } from '@/lib/mcp/tools/writeCreateGoodsReceived';
import { cancelGoodsReceivedTool as cancel } from '@/lib/mcp/tools/writeCancelGoodsReceived';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- pages/ is outside the src alias
import goodsReceived from '../../pages/api/accounting/goods-received';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 10 });
let f: BillFixture;
let wh: string;
let item: string;

beforeAll(async () => {
  f = await seedBillFixture(pool, 'stock-typed-qty');
  wh = await seedWarehouse(pool, f.co, 'TYPED', { isDefault: true });
}, 60_000);
beforeEach(async () => { item = await seedStockItem(pool, f, false); });
afterAll(async () => {
  try { await dropGrnExtras(pool, f); await dropStock(pool, f); await dropMaintExtras(pool, f); await dropBillFixture(pool, f); } finally { await pool.end(); }
}, 60_000);

const type = (id: string, qty: string | null) => pool.query('UPDATE items SET current_qty = $2 WHERE id = $1', [id, qty]);
const update = (args: Record<string, unknown>) => callTool(pool, f, updateItemTool, { item_id: item, ...args }, { scopes: ['write:items'] });
const bulk = (items: Array<Record<string, unknown>>, dry_run: boolean) => callTool(pool, f, bulkUpsertItemsTool, { items, dry_run }, { scopes: ['write:items'] });
const post = (po: { po: string; items: string[] }, quantities: number[]) => callRoute(goodsReceived, f, f.owner, '/api/accounting/goods-received', {
  purchaseOrderId: po.po, receivedDate: '2026-06-20', items: quantities.map((quantityReceived, i) => ({ poItemId: po.items[i], quantityReceived })),
});
/** Statements as app_user, rolled back; the last one's SQLSTATE[:constraint] or 'ok'. */
async function asApp(fn: (c: PoolClient) => Promise<unknown>): Promise<string> {
  const req = await openRequest(pool, f, f.owner);
  try { return await outcome(fn(req.client)); } finally { await req.rollback(); }
}
/** One statement with a row per item. */
const insertMovements = (c: PoolClient, ids: string[], returning = '') => c.query(
  `INSERT INTO stock_movements (company_id, item_id, warehouse_id, movement_type, quantity, unit_cost, total_cost, movement_date, reference_type, reference_id, source_line_id)
   SELECT $1, x, $2, 'grn', 5, NULL, NULL, '2026-06-01', 'test_document', gen_random_uuid(), gen_random_uuid() FROM unnest($3::uuid[]) AS x ${returning}`, [f.co, wh, ids]);
const settle = <T>(p: Promise<T>) => p.then((value) => ({ value, err: undefined }), (err: Record<string, unknown>) => ({ value: undefined, err }));

/** What every refusal says: the item, its quantity, why it cannot be kept, and how to clear it. */
async function expectSaysWhy(text: string, id: string, qty = '25') {
  expect(text).toContain(`Item ${await itemCode(pool, id)} shows a quantity of ${qty} that was entered on the item, with no stock movements behind it`);
  expect(text).toContain('Tracked stock does not count it yet');
  expect(text).not.toContain('opening quantity');
  expect(text).toContain(`write ${qty} down, because it has to be entered again when opening stock can be counted`);
  expect(text).toContain(`update_item with clear_typed_quantity: ${qty}`);
}

describe('turning tracking on over a typed quantity', () => {
  it('update_item refuses it, dry and live, and changes nothing', async () => {
    await type(item, '25');
    for (const dry_run of [true, false]) {
      const r = await update({ inventory_tracked: true, description: 'changed', dry_run });
      expect(r.isError, r.text).toBe(true);
      expect(r.text).toMatch(/^typed_quantity: /);
      await expectSaysWhy(r.text, item);
      expect(await itemState(pool, item)).toEqual({ q: '25', t: false });
    }
  });

  it('bulk_upsert_items names the row, dry and live, and writes no row of the batch', async () => {
    await type(item, '2.5');
    const other = await seedStockItem(pool, f, false);
    const rows = [{ code: await itemCode(pool, other), inventory_tracked: true }, { code: await itemCode(pool, item), inventory_tracked: true }];
    for (const dry_run of [true, false]) {
      const r = await bulk(rows, dry_run);
      expect(JSON.parse(r.text)).toMatchObject({ refused: true, written: false, dry_run, refusals: [{ index: 1, code: 'typed_quantity' }] });
      await expectSaysWhy(r.text, item, '2.5');
      expect([await itemState(pool, other), await itemState(pool, item)]).toEqual([{ q: '0', t: false }, { q: '2.5', t: false }]);
    }
  });

  it('a typed 0, or no quantity at all, still turns on at 0: update_item and raw SQL', async () => {
    for (const qty of ['0', null]) {
      item = await seedStockItem(pool, f, false);
      await type(item, qty);
      expect((await update({ inventory_tracked: true })).isError).toBe(false);
      expect(await itemState(pool, item)).toEqual({ q: '0', t: true });
      const raw = await seedStockItem(pool, f, false);
      await type(raw, qty);
      await pool.query('UPDATE items SET inventory_tracked = true WHERE id = $1', [raw]);
      expect(await itemState(pool, raw)).toEqual({ q: '0', t: true });
    }
  });

  it('the database refuses it from any writer (the previous release, raw SQL as app_user), unless the same statement clears it', async () => {
    const turnOn = (also = '') => asApp((c) => c.query(`UPDATE items SET inventory_tracked = true${also} WHERE id = $1`, [item]));
    for (const qty of ['25', '-3', '0.0001', 'NaN']) {
      await type(item, qty);
      expect(await turnOn(), qty).toBe('23514:items_typed_quantity_kept');
      expect(await turnOn(', current_qty = 0'), qty).toBe('ok');
    }
  });

  it('a quantity typed while update_item waits for the item is refused the same way', async () => {
    const [holder, b] = [await pool.connect(), await openRequest(pool, f, f.owner)];
    try {
      await holder.query('BEGIN');
      await holder.query('UPDATE items SET current_qty = 25 WHERE id = $1', [item]);
      const waiting = settle(b.run(async () => {
        const plan = await planItemBatch(f.co, [{ index: 0, fields: { inventoryTracked: true }, targetId: item }]);
        expect(plan.refusals).toEqual([]); // it still reads 0
        return applyItemPlan(f.co, plan.planned);
      }));
      await waitUntilBlocked(pool, b.pid);
      await holder.query('COMMIT');
      const { err } = await waiting;
      expect(err).toMatchObject({ name: 'ItemWriteConflict', code: 'typed_quantity', index: 0 });
      await expectSaysWhy(String(err!.reason), item);
    } finally { await holder.query('ROLLBACK'); holder.release(); await b.rollback(); }
    expect(await itemState(pool, item)).toEqual({ q: '25', t: false });
  });
});

describe('the first receipt of an item tracked before 1070 with a typed quantity', () => {
  it('is refused by the MCP tool, dry and live, and by the app route, with nothing written', async () => {
    item = await trackedTyped(pool, f);
    const po = await seedItemPo(pool, f, [item]);
    const notes = (await grnRows(pool, f)).length;
    for (const dry_run of [true, false]) {
      const r = await callTool(pool, f, create, grnArgs(po, [[0, 5]], { dry_run }));
      expect(refusal(r.text)).toMatchObject({ code: 'typed_quantity', written: false });
      await expectSaysWhy(refusal(r.text).message, item);
    }
    const route = await post(po, [5]);
    expect(route.statusCode).toBe(400);
    await expectSaysWhy(JSON.stringify(route.body), item);
    expect((await grnRows(pool, f)).length).toBe(notes);
    expect(await poState(pool, po)).toEqual({ status: 'approved', received: [0] });
    expect(await movementsOf(pool, item)).toEqual([]);
    expect(await itemState(pool, item)).toEqual({ q: '25', t: true });
  });

  it('one such item among several lines: the whole receipt writes nothing, and only that item is named', async () => {
    item = await trackedTyped(pool, f);
    const [stocked, fresh] = [await seedStockItem(pool, f), await seedStockItem(pool, f)];
    await move(pool, f, [{ itemId: stocked, movementType: 'grn', quantity: 3, movementDate: '2026-06-01' }]);
    const po = await seedItemPo(pool, f, [stocked, item, fresh, null]);
    const out = refusal((await callTool(pool, f, create, grnArgs(po, [[0, 1], [1, 1], [2, 1], [3, 1]]))).text);
    expect(out.code).toBe('typed_quantity');
    await expectSaysWhy(out.message, item);
    for (const other of [stocked, fresh]) expect(out.message).not.toContain(await itemCode(pool, other));
    expect((await poState(pool, po)).received).toEqual([0, 0, 0, 0]);
    expect(await movementsOf(pool, stocked)).toHaveLength(1);
    expect([await itemState(pool, stocked), await itemState(pool, item), await itemState(pool, fresh)].map((s) => s.q)).toEqual(['3', '25', '0']);
    // A line with everything rejected moves no stock, so it is not refused; the other items are received.
    expect((await callTool(pool, f, create, grnArgs(po, [[0, 1], [1, 0, 1], [2, 1]]))).isError).toBe(false);
    expect((await itemState(pool, item)).q).toBe('25');
  });

  it('an old product row that names the item is not a movement of it: still refused, by the service and by the database', async () => {
    item = await trackedTyped(pool, f);
    await productRowNaming(pool, f, item, wh);
    const po = await seedItemPo(pool, f, [item]);
    expect(refusal((await callTool(pool, f, create, grnArgs(po, [[0, 1]]))).text).code).toBe('typed_quantity');
    expect(await asApp((c) => insertMovements(c, [item]))).toBe('23514:stock_movements_typed_quantity_kept');
  });

  it('names every such item once', async () => {
    const [a, b] = [await trackedTyped(pool, f, '25'), await trackedTyped(pool, f, '-1.5')];
    const po = await seedItemPo(pool, f, [a, b, a]);
    const { message } = refusal((await callTool(pool, f, create, grnArgs(po, [[0, 1], [1, 1], [2, 1]]))).text);
    expect(message).toMatch(/^Items /);
    for (const [id, qty] of [[a, '25'], [b, '-1.5']] as const) expect(message.split(`${await itemCode(pool, id)} (${qty})`)).toHaveLength(2);
  });

  it('typed while the receipt waits for the item: judged on the locked row, and refused', async () => {
    item = await seedStockItem(pool, f);
    const [holder, b] = [await pool.connect(), await openRequest(pool, f, f.owner)];
    try {
      await holder.query('BEGIN');
      await holder.query('SET LOCAL session_replication_role = replica'); // as before 1070: nothing refuses the typing
      await holder.query('UPDATE items SET current_qty = 25 WHERE id = $1', [item]);
      const waiting = settle(b.run(() => prepareStock(f.co, moves([{ itemId: item, movementType: 'grn', quantity: 5, movementDate: '2026-06-01' }]))));
      await waitUntilBlocked(pool, b.pid);
      await holder.query('COMMIT');
      expect((await waiting).err).toMatchObject({ refusal: 'typed_quantity' });
    } finally { await holder.query('ROLLBACK'); holder.release(); await b.rollback(); }
  });

  it('a cancel is not blocked: of a note from before the item was tracked, and of one whose item has movements beside a stray quantity', async () => {
    item = await seedStockItem(pool, f, false);
    const po = await seedItemPo(pool, f, [item]);
    const early = String((await callTool(pool, f, create, grnArgs(po, [[0, 5]]))).body.grn_id);
    await withUserTriggersOff(pool, 'items', () => pool.query('UPDATE items SET inventory_tracked = true, current_qty = 25 WHERE id = $1', [item]));
    const first = await callTool(pool, f, cancel, { grn_id: early, reason: 'x' });
    expect(first.isError, first.text).toBe(false);
    expect(await itemState(pool, item)).toEqual({ q: '25', t: true });

    item = await seedStockItem(pool, f);
    const stocked = await seedItemPo(pool, f, [item]);
    const note = String((await callTool(pool, f, create, grnArgs(stocked, [[0, 5]]))).body.grn_id);
    await withUserTriggersOff(pool, 'items', () => type(item, '40'));
    const second = await callTool(pool, f, cancel, { grn_id: note, reason: 'x' });
    expect(second.isError, second.text).toBe(false);
    expect(second.body.stock_movements_reversed).toBe(1);
    expect((await itemState(pool, item)).q).toBe('0');
  });
});

describe('the database refuses the first movement of such an item from any writer', () => {
  const REFUSED = '23514:stock_movements_typed_quantity_kept';
  it('alone, twice in one statement, or beside another item; not once it is cleared, untracked, or has a movement', async () => {
    item = await trackedTyped(pool, f);
    const fresh = await seedStockItem(pool, f);
    for (const ids of [[item], [item, item], [fresh, item]]) expect(await asApp((c) => insertMovements(c, ids)), String(ids.length)).toBe(REFUSED);
    expect(await asApp(async (c) => { await c.query('UPDATE items SET current_qty = 0 WHERE id = $1', [item]); await insertMovements(c, [item]); await insertMovements(c, [item]); })).toBe('ok');
    const plain = await seedStockItem(pool, f, false);
    await type(plain, '25');
    expect(await asApp((c) => insertMovements(c, [plain]))).toBe('ok');
    await move(pool, f, [{ itemId: fresh, movementType: 'grn', quantity: 3, movementDate: '2026-06-01' }]);
    expect(await asApp((c) => insertMovements(c, [fresh]))).toBe('ok');
  });

  it('a statement that changes its own claims so the item cannot be read is refused, not passed', async () => {
    item = await trackedTyped(pool, f);
    expect(await asApp((c) => insertMovements(c, [item], "RETURNING set_config('request.jwt.claims', '{}', true)"))).toBe('42501');
  });
});
