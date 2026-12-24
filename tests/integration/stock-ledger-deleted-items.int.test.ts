/**
 * Stock never lands where nobody sees it (Phase C1 slice 1), real PostgreSQL, through the tools and routes as app_user: not on a deleted
 * item, not in an inactive default warehouse, and an item with stock is not deleted. Then the item merge and the GL account merge, which
 * re-point items and the lines naming them: what a merge refuses, and the order the locks are taken in.
 * Fixture route: isaflow_schema_fixture (assertDisposable). Never skips.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { callRoute, dropBillFixture, openRequest, seedBillFixture, type BillFixture } from './helpers/budgetBillFixture';
import { callTool, dropGrnExtras, dropMaintExtras, grnArgs, grnRows, poState, refusal } from './helpers/grnHarness';
import { waitUntilBlocked } from './helpers/lockWait';
import { dropStock, move, movementsOf, moves, onHand, seedItemPo, seedStockItem, seedWarehouse } from './helpers/stockWorld';
import { withUserTriggersOff } from './helpers/triggerModes';
import { createGoodsReceivedTool as create } from '@/lib/mcp/tools/writeCreateGoodsReceived';
import { cancelGoodsReceivedTool as cancel } from '@/lib/mcp/tools/writeCancelGoodsReceived';
import { updateItemTool } from '@/lib/mcp/tools/itemWriteTools';
import { ensureDefaultWarehouse, lockStockItems, prepareStock } from '@/modules/accounting/services/items/stockLedgerService';
import { assertItemHasNoStock } from '@/modules/accounting/services/items/itemStockGuards';
import { mergeEntities } from '@/modules/accounting/services/core/duplicateMergeService';
import { repointDocumentRows } from '@/modules/accounting/services/gl/accountMergeDocumentRows';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- pages/ is outside the src alias
import itemsRoute from '../../pages/api/accounting/items';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- pages/ is outside the src alias
import softDeleteRoute from '../../pages/api/accounting/soft-delete';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- pages/ is outside the src alias
import mergeRoute from '../../pages/api/accounting/duplicates-merge';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 12 });
let f: BillFixture;

beforeAll(async () => { f = await seedBillFixture(pool, 'stock-deleted'); }, 60_000);
afterAll(async () => {
  try { await dropGrnExtras(pool, f); await dropStock(pool, f); await dropMaintExtras(pool, f); await dropBillFixture(pool, f); } finally { await pool.end(); }
}, 60_000);

const inn = (itemId: string, quantity = 5) => ({ itemId, movementType: 'grn', quantity, movementDate: '2026-06-01' });
const settle = <T>(p: Promise<T>) => p.then((value) => ({ value, err: undefined }), (err: { code?: string; refusal?: string; field?: string; message?: string }) => ({ value: undefined, err }));
const row = async (id: string) => (await pool.query('SELECT is_active, deleted_at IS NOT NULL AS deleted FROM items WHERE id = $1', [id])).rows[0];
const merge = (primaryId: string, duplicateId: string) => mergeEntities(f.co, 'item', primaryId, duplicateId, f.owner, {} as never);

describe('a deleted item', () => {
  it('takes no stock: the receipt is refused before any write, dry and live, naming it; restored, it is received', async () => {
    const [gone, kept] = [await seedStockItem(pool, f, true, 'STK-DELETED'), await seedStockItem(pool, f)];
    const po = await seedItemPo(pool, f, [kept, gone]);
    await pool.query('UPDATE items SET deleted_at = now() WHERE id = $1', [gone]);
    const notes = (await grnRows(pool, f)).length;
    for (const dry_run of [true, false]) {
      const out = refusal((await callTool(pool, f, create, grnArgs(po, [[0, 1], [1, 7]], { dry_run }))).text);
      expect(out).toMatchObject({ code: 'item_deleted', written: false });
      expect(out.message).toMatch(/STK-DELETED.*Leave its line out, or contact support/);
    }
    expect((await grnRows(pool, f)).length).toBe(notes);
    expect((await poState(pool, po)).received).toEqual([0, 0]);
    expect([await movementsOf(pool, kept), await movementsOf(pool, gone)]).toEqual([[], []]);
    await pool.query('UPDATE items SET deleted_at = NULL WHERE id = $1', [gone]);
    expect((await callTool(pool, f, create, grnArgs(po, [[0, 1], [1, 7]]))).isError).toBe(false);
    expect(await onHand(pool, gone)).toBe('7');
  });

  it('that is not tracked does not stop a receipt', async () => {
    const item = await seedStockItem(pool, f, false);
    const po = await seedItemPo(pool, f, [item]);
    await pool.query('UPDATE items SET deleted_at = now() WHERE id = $1', [item]);
    expect((await callTool(pool, f, create, grnArgs(po, [[0, 1]]))).isError).toBe(false);
  });

  it('that still has stock (deleted before migration 1070, or restored so) does not stop the cancel of its receipt', async () => {
    const item = await seedStockItem(pool, f);
    const po = await seedItemPo(pool, f, [item]);
    const r = await callTool(pool, f, create, grnArgs(po, [[0, 3]]));
    await withUserTriggersOff(pool, 'items', () => pool.query('UPDATE items SET deleted_at = now() WHERE id = $1', [item]));
    const undone = await callTool(pool, f, cancel, { grn_id: r.body.grn_id, reason: 'item deleted since' });
    expect(undone.isError, undone.text).toBe(false);
    expect(undone.body.stock_movements_reversed).toBe(1);
    expect(await onHand(pool, item)).toBe('0');
  });
});

describe('deleting an item with stock', () => {
  const viaItems = (id: string) => callRoute(itemsRoute, f, f.owner, '/api/accounting/items', { id }, { method: 'DELETE' });
  const viaSoftDelete = (entityId: string) => callRoute(softDeleteRoute, f, f.owner, '/api/accounting/soft-delete', { entityType: 'item', entityId });

  it('the two ways out the refusal names both work: update_item with is_active false, and cancel_goods_received, after which it is deleted', async () => {
    const item = await seedStockItem(pool, f);
    const r = await callTool(pool, f, create, grnArgs(await seedItemPo(pool, f, [item]), [[0, 5]]));
    const said = JSON.stringify((await viaSoftDelete(item)).body);
    expect(said).toMatch(/has 5 in stock.*Make it inactive instead \(update_item with is_active false\), or first cancel the goods receipts its stock came from \(cancel_goods_received\)/);
    const off = await callTool(pool, f, updateItemTool, { item_id: item, is_active: false }, { scopes: ['write:items'] });
    expect(off.isError, off.text).toBe(false);
    expect(off.body).toMatchObject({ outcome: 'updated', changed: ['is_active'] });
    expect([await row(item), await onHand(pool, item)]).toEqual([{ is_active: false, deleted: false }, '5']);
    const undone = await callTool(pool, f, cancel, { grn_id: r.body.grn_id, reason: 'to delete the item' });
    expect(undone.isError, undone.text).toBe(false);
    expect((await viaSoftDelete(item)).statusCode).toBe(200);
    expect((await row(item)).deleted).toBe(true);
  });

  it('POST /soft-delete refuses it, naming what can be done, and takes it at zero stock or untracked', async () => {
    const item = await seedStockItem(pool, f);
    await move(pool, f, [inn(item)]);
    const refused = await viaSoftDelete(item);
    expect(refused.statusCode).toBe(400);
    expect(JSON.stringify(refused.body)).toMatch(/has 5 in stock.*Make it inactive instead/);
    expect(await row(item)).toEqual({ is_active: true, deleted: false });
    await move(pool, f, [{ ...inn(item), movementType: 'issue', movementDate: '2026-06-02' }]);
    const plain = await seedStockItem(pool, f, false);
    await pool.query('UPDATE items SET current_qty = 9 WHERE id = $1', [plain]);
    for (const id of [item, plain]) {
      const ok = await viaSoftDelete(id);
      expect(ok.statusCode, JSON.stringify(ok.body)).toBe(200);
      expect(await row(id)).toEqual({ is_active: true, deleted: true });
    }
  });

  it('the items API DELETE only deactivates: allowed with stock, and the inactive item still receives what is on order', async () => {
    const item = await seedStockItem(pool, f);
    const po = await seedItemPo(pool, f, [item]);
    await move(pool, f, [inn(item)]);
    expect((await viaItems(item)).statusCode).toBe(200);
    expect(await row(item)).toEqual({ is_active: false, deleted: false });
    const r = await callTool(pool, f, create, grnArgs(po, [[0, 7]]));
    expect(r.isError, r.text).toBe(false);
    expect(await onHand(pool, item)).toBe('12');
    expect((await viaItems(item)).statusCode).toBe(200);
  });

  it('locks an untracked item too, so tracking and stock cannot arrive between the check and the delete', async () => {
    const item = await seedStockItem(pool, f, false);
    const [del, b] = [await openRequest(pool, f, f.owner), await openRequest(pool, f, f.owner)];
    try {
      await del.run(() => assertItemHasNoStock(f.co, item));
      const tracking = settle(b.client.query('UPDATE items SET inventory_tracked = true WHERE id = $1', [item]));
      await waitUntilBlocked(pool, b.pid);
      await del.rollback();
      expect((await tracking).err).toBeUndefined();
    } finally { await del.rollback(); await b.rollback(); }
  });

  it('judges the movements, not a stale current_qty, and waits for a receipt that is writing', async () => {
    const item = await seedStockItem(pool, f);
    const [a, b] = [await openRequest(pool, f, f.owner), await openRequest(pool, f, f.owner)];
    await a.run(() => lockStockItems(f.co, [item], { trackedOnly: true }));
    const deleting = settle(b.run(() => assertItemHasNoStock(f.co, item)));
    await waitUntilBlocked(pool, b.pid);
    const wh = await a.run(() => ensureDefaultWarehouse(f.co));
    await a.client.query("INSERT INTO stock_movements (company_id, item_id, warehouse_id, movement_type, quantity, unit_cost, total_cost, movement_date, reference_type, reference_id, source_line_id) VALUES ($1, $2, $3, 'grn', 2, NULL, NULL, '2026-06-01', 'test_document', gen_random_uuid(), gen_random_uuid())", [f.co, item, wh]);
    await a.commit(); // current_qty still says 0
    expect((await deleting).err).toMatchObject({ code: 'ITEM_STOCK_REFUSED', field: 'id' });
    await b.rollback();
  });
});

describe('an inactive default warehouse', () => {
  it('receives nothing: a receipt naming no warehouse is refused before any write; one naming an active warehouse goes through', async () => {
    const item = await seedStockItem(pool, f);
    await move(pool, f, [inn(item, 1)]); // makes sure there is a default
    const main = (await pool.query('UPDATE warehouses SET is_active = false WHERE company_id = $1 AND is_default RETURNING id', [f.co])).rows[0].id;
    try {
      const po = await seedItemPo(pool, f, [item]);
      for (const dry_run of [true, false]) expect(refusal((await callTool(pool, f, create, grnArgs(po, [[0, 1]], { dry_run }))).text)).toMatchObject({ code: 'default_warehouse_inactive', written: false });
      expect((await poState(pool, po)).received).toEqual([0]);
      const open = await seedWarehouse(pool, f.co, 'OPEN-1');
      expect((await callTool(pool, f, create, grnArgs(po, [[0, 1]], { warehouse_id: open }))).isError).toBe(false);
    } finally { await pool.query('UPDATE warehouses SET is_active = true WHERE id = $1', [main]); }
  });

  it('MAIN stands in when no warehouse is marked default, for the check and the write alike; an inactive MAIN is refused by both', async () => {
    const g = await seedBillFixture(pool, 'stock-main');
    try {
      const main = await seedWarehouse(pool, g.co, 'MAIN', { active: false });
      const item = await seedStockItem(pool, g);
      await expect(move(pool, g, [inn(item)])).rejects.toMatchObject({ refusal: 'default_warehouse_inactive' });
      const req = await openRequest(pool, g, g.owner);
      try { await expect(req.run(() => ensureDefaultWarehouse(g.co))).rejects.toMatchObject({ refusal: 'default_warehouse_inactive' }); } finally { await req.rollback(); }
      await pool.query('UPDATE warehouses SET is_active = true WHERE id = $1', [main]);
      await move(pool, g, [{ ...inn(item), warehouseId: main }]); // named, so that nothing marks MAIN as the default on the way
      // Judged where it will be written: an issue naming no warehouse finds what MAIN holds, and no more.
      await expect(move(pool, g, [{ ...inn(item, 6), movementType: 'issue' }])).rejects.toMatchObject({ refusal: 'insufficient_stock', shortfalls: [{ warehouseId: main, balance: '-1' }] });
      await move(pool, g, [{ ...inn(item), movementType: 'issue', movementDate: '2026-06-02' }]);
      expect(await movementsOf(pool, item)).toMatchObject([{ warehouse_id: main }, { type: 'issue', warehouse_id: main }]);
      expect((await pool.query('SELECT id FROM warehouses WHERE company_id = $1', [g.co])).rows).toEqual([{ id: main }]);
    } finally { await dropGrnExtras(pool, g); await dropStock(pool, g); await dropMaintExtras(pool, g); await dropBillFixture(pool, g); }
  });
});

describe('the first default warehouse', () => {
  it('is refused when another request has just committed an inactive MAIN', async () => {
    const g = await seedBillFixture(pool, 'stock-main-race');
    const [a, b] = [await openRequest(pool, g, g.owner), await openRequest(pool, g, g.owner)];
    try {
      await a.client.query("INSERT INTO warehouses (company_id, code, name, is_active) VALUES ($1, 'MAIN', 'm', false)", [g.co]);
      const making = settle(b.run(() => ensureDefaultWarehouse(g.co)));
      await waitUntilBlocked(pool, b.pid);
      await a.commit();
      expect((await making).err).toMatchObject({ refusal: 'default_warehouse_inactive' });
    } finally { await a.rollback(); await b.rollback(); await dropStock(pool, g); await dropMaintExtras(pool, g); await dropBillFixture(pool, g); }
  });
});

describe('an item merge', () => {
  it('of a tracked duplicate into an untracked item is refused with nothing changed; the other way, or both tracked, it goes through', async () => {
    const [plain, tracked, both] = [await seedStockItem(pool, f, false, 'KEEP-PLAIN'), await seedStockItem(pool, f, true, 'DUP-TRACKED'), await seedStockItem(pool, f)];
    const po = await seedItemPo(pool, f, [tracked]);
    const lineItem = async () => (await pool.query('SELECT item_id FROM po_items WHERE id = $1', [po.items[0]])).rows[0].item_id;
    const run = async (p: string, d: string) => {
      const req = await openRequest(pool, f, f.owner);
      const r = await settle(req.run(() => merge(p, d)));
      await (r.err ? req.rollback() : req.commit());
      return r;
    };
    const refused = await run(plain, tracked);
    expect(refused.err).toMatchObject({ code: 'ITEM_STOCK_REFUSED', field: 'duplicateId', message: expect.stringMatching(/DUP-TRACKED.*KEEP-PLAIN.*merge the other way/) });
    expect(await lineItem()).toBe(tracked);
    expect((await run(both, tracked)).err).toBeUndefined();
    expect(await lineItem()).toBe(both);
    expect((await run(both, plain)).err).toBeUndefined();
  });

  it('of an item already deleted is a 400 naming what happened, whichever side it is on', async () => {
    const [keep, gone] = [await seedStockItem(pool, f), await seedStockItem(pool, f)];
    await pool.query('UPDATE items SET deleted_at = now() WHERE id = $1', [gone]);
    for (const [primaryId, duplicateId] of [[keep, gone], [gone, keep]]) {
      const r = await callRoute(mergeRoute, f, f.owner, '/api/accounting/duplicates-merge', { entityType: 'item', primaryId, duplicateId });
      expect(r.statusCode).toBe(400);
      expect(JSON.stringify(r.body)).toContain('may have been deleted or merged');
    }
    expect(await row(keep)).toEqual({ is_active: true, deleted: false });
  });

  it('waits for a document that has just named the duplicate, then moves that line too', async () => {
    const [keep, dup] = [await seedStockItem(pool, f), await seedStockItem(pool, f)];
    const po = await seedItemPo(pool, f, [null]);
    const [doc, b] = [await openRequest(pool, f, f.owner), await openRequest(pool, f, f.owner)];
    await doc.client.query('UPDATE po_items SET item_id = $2 WHERE id = $1', [po.items[0], dup]);
    const merging = settle(b.run(() => merge(keep, dup)));
    await waitUntilBlocked(pool, b.pid);
    await doc.commit();
    expect((await merging).err).toBeUndefined();
    await b.commit();
    expect((await pool.query('SELECT item_id FROM po_items WHERE id = $1', [po.items[0]])).rows[0].item_id).toBe(keep);
  });

  it('locks the lines naming the duplicate before any item, as a receipt and the GL account merge do', async () => {
    const [keep, dup] = [await seedStockItem(pool, f), await seedStockItem(pool, f)];
    const po = await seedItemPo(pool, f, [dup]);
    const [holder, b] = [await pool.connect(), await openRequest(pool, f, f.owner)];
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM po_items WHERE id = $1 FOR UPDATE', [po.items[0]]);
      const merging = settle(b.run(() => merge(keep, dup)));
      await waitUntilBlocked(pool, b.pid);
      await holder.query('SELECT 1 FROM items WHERE id = ANY($1::uuid[]) FOR UPDATE NOWAIT', [[keep, dup]]); // 55P03 if the merge already held one
      await holder.query('COMMIT');
      expect((await merging).err).toBeUndefined();
    } finally { await holder.query('ROLLBACK'); holder.release(); await b.rollback(); }
  });
});

describe('a GL account merge', () => {
  it('locks the items it re-points in id order, so it cannot deadlock with a receipt', async () => {
    const tail = crypto.randomUUID().slice(8);
    const [high, low] = [`ffffffff${tail}`, `00000000${tail}`];
    for (const id of [high, low]) { // the high id first: first in the heap, where a plain UPDATE starts
      await pool.query('INSERT INTO items (id, company_id, code, description, inventory_tracked, sales_account_id, purchases_account_id) VALUES ($1::uuid, $2, $1::text, $1::text, true, $3, $3)', [id, f.co, f.acc.travel]);
    }
    const [holder, m] = [await pool.connect(), await openRequest(pool, f, f.owner)];
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM items WHERE id = $1 FOR UPDATE', [low]);
      const merging = settle(m.run(() => repointDocumentRows(f.co, f.acc.travel, f.acc.nob)));
      await waitUntilBlocked(pool, m.pid);
      await holder.query('SELECT 1 FROM items WHERE id = $1 FOR UPDATE NOWAIT', [high]); // 55P03 if the merge already held it
      await holder.query('COMMIT');
      expect((await merging).value).toMatchObject({ item_sales_accounts: expect.arrayContaining([low, high]), item_purchases_accounts: expect.arrayContaining([low, high]) });
      // And a receipt of both, waiting behind it, then runs.
      const rec = await openRequest(pool, f, f.owner);
      const receiving = settle(rec.run(() => prepareStock(f.co, moves([inn(high), inn(low)]))));
      await waitUntilBlocked(pool, rec.pid);
      await m.commit();
      expect((await receiving).err).toBeUndefined();
      await rec.rollback();
    } finally { await holder.query('ROLLBACK'); holder.release(); await m.rollback(); }
  }, 20_000);
});
