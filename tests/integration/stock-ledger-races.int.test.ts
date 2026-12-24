/**
 * Two requests on the same stock (Phase C1 rules 7-9), real PostgreSQL, two connections each: the item lock comes before the balance is
 * read, items are locked in id order, and one default warehouse is created. Each race waits until the second backend is really blocked.
 * Fixture route: isaflow_schema_fixture (assertDisposable). Never skips.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { dropBillFixture, openRequest, seedBillFixture, type BillFixture } from './helpers/budgetBillFixture';
import { callTool, dropGrnExtras, dropMaintExtras, grnArgs } from './helpers/grnHarness';
import { waitUntilAnotherBlockedBy, waitUntilBlocked } from './helpers/lockWait';
import { dropStock, move, movementsOf, moves, onHand, seedItemPo, seedStockItem, type Move } from './helpers/stockWorld';
import { ensureDefaultWarehouse, prepareStock, prepareStockReversal, writeStock } from '@/modules/accounting/services/items/stockLedgerService';
import { mergeEntities } from '@/modules/accounting/services/core/duplicateMergeService';
import { receiveGoods } from '@/modules/accounting/services/ap/goodsReceivedService';
import { updateItem } from '@/modules/accounting/services/items/itemService';
import { applyItemPlan } from '@/modules/accounting/services/items/itemUpsertService';
import { createGoodsReceivedTool as create } from '@/lib/mcp/tools/writeCreateGoodsReceived';
import { updateItemTool } from '@/lib/mcp/tools/itemWriteTools';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 12 });
let f: BillFixture;

beforeAll(async () => { f = await seedBillFixture(pool, 'stock-races'); }, 60_000);
afterAll(async () => {
  try { await dropGrnExtras(pool, f); await dropStock(pool, f); await dropMaintExtras(pool, f); await dropBillFixture(pool, f); } finally { await pool.end(); }
}, 60_000);

const issue = (itemId: string, quantity: number): Move => ({ itemId, movementType: 'issue', quantity, movementDate: '2026-06-10' });
const receiveInto = (itemId: string, quantity: number): Move => ({ itemId, movementType: 'grn', quantity, movementDate: '2026-06-01' });
const settle = <T>(p: Promise<T>) => p.then((value) => ({ value, err: undefined }), (err: { refusal?: string; code?: string; message?: string }) => ({ value: undefined, err }));
/** A request that has prepared and written `list`, not committed. */
async function holding(list: Move[]) {
  const req = await openRequest(pool, f, f.owner);
  await req.run(async () => { const p = await prepareStock(f.co, moves(list)); await writeStock(p!, { type: 'test_document', id: crypto.randomUUID() }, f.owner); });
  return req;
}

describe('stock races', () => {
  it('two first receipts of a company create ONE default warehouse; the second waits and uses it', async () => {
    const [a, b] = [await openRequest(pool, f, f.owner), await openRequest(pool, f, f.owner)];
    const first = await a.run(() => ensureDefaultWarehouse(f.co));
    const second = settle(b.run(() => ensureDefaultWarehouse(f.co)));
    await waitUntilBlocked(pool, b.pid);
    await a.commit();
    expect((await second).value).toBe(first);
    await b.commit();
    expect((await pool.query('SELECT id FROM warehouses WHERE company_id = $1', [f.co])).rows).toEqual([{ id: first }]);
  });

  it('two issues of the last unit: one wins, the other is refused after it waited', async () => {
    const item = await seedStockItem(pool, f);
    await move(pool, f, [receiveInto(item, 1)]);
    const a = await holding([issue(item, 1)]);
    const b = await openRequest(pool, f, f.owner);
    const second = settle(b.run(() => prepareStock(f.co, moves([issue(item, 1)]))));
    await waitUntilBlocked(pool, b.pid);
    await a.commit();
    expect((await second).err).toMatchObject({ refusal: 'insufficient_stock' });
    await b.rollback();
    expect(await onHand(pool, item)).toBe('0');
    expect(await movementsOf(pool, item)).toHaveLength(2);
  });

  it('two reversals of one source: the second waits, finds it reversed and has nothing to write', async () => {
    const item = await seedStockItem(pool, f);
    const source = { type: 'test_document', id: await move(pool, f, [receiveInto(item, 3)]) };
    const [a, b] = [await openRequest(pool, f, f.owner), await openRequest(pool, f, f.owner)];
    await a.run(async () => writeStock((await prepareStockReversal(f.co, source))!, source, f.owner));
    const second = settle(b.run(() => prepareStockReversal(f.co, source)));
    await waitUntilBlocked(pool, b.pid);
    await a.commit();
    expect(await second).toEqual({ value: null, err: undefined });
    await b.rollback();
    expect(await onHand(pool, item)).toBe('0');
  });

  it('two documents naming the same items in opposite order both complete, ten rounds', async () => {
    const [x, y] = [await seedStockItem(pool, f), await seedStockItem(pool, f)];
    await move(pool, f, [receiveInto(x, 100), receiveInto(y, 100)]);
    for (let i = 0; i < 10; i++) {
      const done = await Promise.all([settle(move(pool, f, [issue(x, 1), issue(y, 1)])), settle(move(pool, f, [issue(y, 1), issue(x, 1)]))]);
      expect(done.map((d) => d.err)).toEqual([undefined, undefined]);
    }
    expect([await onHand(pool, x), await onHand(pool, y)]).toEqual(['80', '80']);
  });

  it('items are locked in id order: a request blocked on the lower id does not yet hold the higher one', async () => {
    const tail = crypto.randomUUID().slice(8);
    const [high, low] = [`ffffffff${tail}`, `00000000${tail}`];
    for (const id of [high, low]) { // the high id first: first in the heap, where a scan without ORDER BY starts
      await pool.query('INSERT INTO items (id, company_id, code, description, inventory_tracked) VALUES ($1::uuid, $2, $1::text, $1::text, true)', [id, f.co]);
    }
    const holder = await pool.connect();
    const b = await openRequest(pool, f, f.owner);
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM items WHERE id = $1 FOR UPDATE', [low]);
      const waiting = settle(b.run(() => prepareStock(f.co, moves([receiveInto(high, 1), receiveInto(low, 1)]))));
      await waitUntilBlocked(pool, b.pid);
      await holder.query('SELECT id FROM items WHERE id = $1 FOR UPDATE NOWAIT', [high]); // 55P03 if b already held it
      await holder.query('COMMIT');
      expect((await waiting).err).toBeUndefined();
    } finally { await b.rollback(); await holder.query('ROLLBACK'); holder.release(); }
  });

  it('a held item ends in the typed, retryable lock timeout with nothing written', async () => {
    const item = await seedStockItem(pool, f);
    const po = await seedItemPo(pool, f, [item]);
    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM items WHERE id = $1 FOR UPDATE', [item]);
      await expect(callTool(pool, f, create, grnArgs(po, [[0, 1]]))).rejects.toMatchObject({ code: 'ROW_LOCK_TIMEOUT' });
    } finally { await holder.query('ROLLBACK'); holder.release(); }
    expect((await pool.query('SELECT 1 FROM goods_received_notes WHERE purchase_order_id = $1', [po.po])).rowCount).toBe(0);
  }, 20_000);

  it('tracking turned off while a receipt is writing is refused once the receipt commits (update_item and a raw UPDATE)', async () => {
    const item = await seedStockItem(pool, f);
    const a = await holding([receiveInto(item, 1)]);
    const b = await openRequest(pool, f, f.owner);
    const raw = settle(b.client.query('UPDATE items SET inventory_tracked = false WHERE id = $1', [item]));
    await waitUntilBlocked(pool, b.pid);
    // update_item planned while the movement was not yet visible: the refusal comes from the write, typed.
    const tool = settle(callTool(pool, f, updateItemTool, { item_id: item, inventory_tracked: false }, { scopes: ['write:items'] }));
    await waitUntilAnotherBlockedBy(pool, [a.pid, b.pid]); // the tool has planned and waits for the item
    await a.commit();
    expect((await raw).err).toMatchObject({ code: '23514', constraint: 'items_keep_tracking_with_stock' });
    await b.rollback();
    expect((await tool).value).toMatchObject({ isError: true, text: expect.stringContaining('has_stock_movements') });
    expect((await pool.query('SELECT inventory_tracked FROM items WHERE id = $1', [item])).rows[0].inventory_tracked).toBe(true);
  });

  it('a merge of an item a receipt is putting into stock waits for it and is then refused, with no deadlock', async () => {
    const [keep, dup] = [await seedStockItem(pool, f), await seedStockItem(pool, f)];
    const a = await holding([receiveInto(dup, 1)]);
    const b = await openRequest(pool, f, f.owner);
    const merging = settle(b.run(() => mergeEntities(f.co, 'item', keep, dup, f.owner, {} as never)));
    await waitUntilBlocked(pool, b.pid);
    await a.commit();
    expect((await merging).err).toMatchObject({ code: 'ITEM_STOCK_REFUSED' });
    await b.rollback();
  });

  describe('a document line naming the items (its foreign key holds them FOR KEY SHARE)', () => {
    /** An open transaction of another document: `add(item)` writes a line naming it. */
    async function document(items: number) {
      const po = await seedItemPo(pool, f, Array.from({ length: items }, () => null));
      const req = await openRequest(pool, f, f.owner);
      return { req, add: (itemId: string, line: number) => req.client.query('UPDATE po_items SET item_id = $2 WHERE id = $1', [po.items[line], itemId]) };
    }

    it('a receipt of A then B and an open document naming B then A both complete', async () => {
      const [a, b] = [await seedStockItem(pool, f), await seedStockItem(pool, f)].sort() as [string, string];
      const po = await seedItemPo(pool, f, [a, b]);
      const doc = await document(2);
      const rec = await openRequest(pool, f, f.owner);
      try {
        await doc.add(b, 0);
        const receiving = settle(rec.run(() => receiveGoods(f.co, f.owner, {
          purchaseOrderId: po.po, receivedDate: '2026-06-20', items: po.items.map((poItemId) => ({ poItemId, quantityReceived: 1 })),
        })));
        // Written (the lock modes agree) or stuck behind the document, already holding A: either way the document now names A.
        await Promise.race([receiving, waitUntilBlocked(pool, rec.pid).catch(() => undefined)]);
        const naming = settle(doc.add(a, 1));
        expect({ receipt: (await receiving).err, document: (await naming).err }).toEqual({ receipt: undefined, document: undefined });
        await rec.commit();
        await doc.req.commit();
      } finally { await rec.rollback(); await doc.req.rollback(); } // no-ops once committed; an open one would block afterAll
      expect([await onHand(pool, a), await onHand(pool, b)]).toEqual(['1', '1']);
    }, 20_000);

    it('an item edit that keeps the code does not wait for it (no BEFORE UPDATE trigger on items)', async () => {
      const item = await seedStockItem(pool, f);
      const doc = await document(1);
      const edit = await openRequest(pool, f, f.owner);
      try {
        await doc.add(item, 0);
        await edit.client.query("SET LOCAL lock_timeout = '1s'");
        expect((await settle(edit.run(() => updateItem(f.co, { id: item, description: 'edited' })))).err).toBeUndefined();
      } finally { await edit.rollback(); await doc.req.rollback(); }
    });
  });

  describe('what changed while the lock was waited for is read from the locked row', () => {
    /** Runs `fn` in a request that blocks on `item` while `change` is uncommitted, then lets `change` commit. */
    async function behind<T>(item: string, change: string, fn: () => Promise<T>) {
      const [holder, b] = [await pool.connect(), await openRequest(pool, f, f.owner)];
      try {
        await holder.query('BEGIN');
        await holder.query(`UPDATE items SET ${change} WHERE id = $1`, [item]);
        const waiting = settle(b.run(fn));
        await waitUntilBlocked(pool, b.pid);
        await holder.query('COMMIT');
        return await waiting;
      } finally { await holder.query('ROLLBACK'); holder.release(); await b.rollback(); }
    }

    it('tracking turned off: the receipt writes no movement', async () => {
      const item = await seedStockItem(pool, f);
      expect(await behind(item, 'inventory_tracked = false', () => prepareStock(f.co, moves([receiveInto(item, 1)])))).toEqual({ value: null, err: undefined });
    });

    it('tracking turned on: the quantity edit is refused', async () => {
      const item = await seedStockItem(pool, f, false);
      expect((await behind(item, 'inventory_tracked = true', () => updateItem(f.co, { id: item, current_qty: { quantity: '9', userId: f.owner } }))).err).toMatchObject({ field: 'current_qty' });
    });

    it('deleted: the merge and the item update are refused', async () => {
      const [keep, dup] = [await seedStockItem(pool, f), await seedStockItem(pool, f)];
      expect((await behind(keep, 'deleted_at = now()', () => mergeEntities(f.co, 'item', keep, dup, f.owner, {} as never))).err).toMatchObject({ code: 'ITEM_STOCK_REFUSED', message: expect.stringContaining('may have been deleted or merged') });
      const plan = [{ index: 0, outcome: 'updated', itemId: dup, code: 'x', changed: ['description'], values: { description: 'y' } }] as unknown as Parameters<typeof applyItemPlan>[1];
      expect((await behind(dup, 'deleted_at = now()', () => applyItemPlan(f.co, plan))).err).toMatchObject({ code: 'item_deleted' });
    });
  });
});
