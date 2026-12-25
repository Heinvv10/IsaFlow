/**
 * Clearing a quantity typed by hand (Phase C1, migration 1070; docs/design/items-inventory-po-mcp.md rule 11), real PostgreSQL, as app_user:
 * one item a call (update_item or the items API), by naming the number the item has when it is locked. It sets 0, writes no movement and an
 * audit row in the same transaction, and is refused when the item has movements. No batch can do it. Fixture route:
 * isaflow_schema_fixture (assertDisposable). Never skips.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool, type PoolClient } from 'pg';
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

const audit = async (id: string) => (await pool.query(
  `SELECT action, user_id, entity_ref, changes, created_at > now() - interval '5 minutes' AS recent FROM audit_log WHERE entity_type = 'item' AND entity_id = $1 AND company_id = $2`, [id, f.co])).rows;
const row = async (source: string, old = '25') => [{
  action: 'update', user_id: f.owner, entity_ref: await itemCode(pool, item), recent: true,
  changes: { fields: [{ field: 'current_qty', old, new: '0', label: 'Quantity on hand' }], metadata: { source, reason: 'typed quantity cleared' } },
}];

describe('clearing a typed quantity', () => {
  const receive = async () => {
    const po = await seedItemPo(pool, f, [item]);
    const r = await callTool(pool, f, create, grnArgs(po, [[0, 5]]));
    expect(r.isError, r.text).toBe(false);
    expect(await itemState(pool, item)).toEqual({ q: '5', t: true });
  };

  it('update_item: the dry run shows the number and writes nothing; the live call sets 0, with no movement and one audit row; goods are then received', async () => {
    item = await trackedTyped(pool, f);
    for (const dry_run of [true, false]) {
      const r = await update({ clear_typed_quantity: 25, dry_run });
      expect(r.isError, r.text).toBe(false);
      expect(r.body).toMatchObject({ outcome: 'updated', changed: ['quantity_on_hand'], typed_quantity_cleared: '25', note: expect.stringContaining('Write it down') });
      expect((await itemState(pool, item)).q).toBe(dry_run ? '25' : '0');
      expect(await audit(item)).toEqual(dry_run ? [] : await row('mcp:update_item'));
    }
    expect(await movementsOf(pool, item)).toEqual([]);
    expect((await update({ clear_typed_quantity: 0 })).body).toMatchObject({ outcome: 'unchanged' });
    expect((await update({ clear_typed_quantity: 25 })).text).toMatch(/^typed_quantity_mismatch: /);
    expect(await audit(item)).toHaveLength(1);
    await receive();
  });

  it('turning tracking on and clearing in one call', async () => {
    await type(item, '2.5');
    for (const dry_run of [true, false]) {
      const r = await update({ inventory_tracked: true, clear_typed_quantity: '2.50', dry_run });
      expect(r.isError, r.text).toBe(false);
      expect(r.body.changed).toEqual(['inventory_tracked', 'quantity_on_hand']);
    }
    expect(await audit(item)).toEqual(await row('mcp:update_item', '2.5'));
    await receive();
  });

  it('another number is refused, dry and live, naming the one the item has; nothing of the call is written', async () => {
    await type(item, '25');
    const wrong = async (quantity: unknown) => {
      for (const dry_run of [true, false]) {
        const r = await update({ clear_typed_quantity: quantity, inventory_tracked: true, dry_run });
        expect(r.text).toMatch(/^typed_quantity_mismatch: /);
        expect(r.text).toContain('has a quantity of 25, not');
      }
      const api = await put({ clear_typed_quantity: quantity, description: 'changed' });
      expect(api.statusCode).toBe(422);
      expect(JSON.stringify(api.body)).toContain('has a quantity of 25, not');
    };
    for (const quantity of [24, 0, -25, 25.0001]) await wrong(quantity);
    for (const quantity of [true, '', 'all', null]) {
      expect((await update({ clear_typed_quantity: quantity })).text, String(quantity)).toMatch(/^invalid_field: /);
      expect((await put({ clear_typed_quantity: quantity })).statusCode, String(quantity)).toBe(422);
    }
    expect(await itemState(pool, item)).toEqual({ q: '25', t: false });
    expect((await pool.query('SELECT description FROM items WHERE id = $1', [item])).rows[0].description).not.toBe('changed');
    expect(await audit(item)).toEqual([]);
  });

  it('a batch cannot: bulk_upsert_items refuses the field, dry and live, for one row or many, and writes no row', async () => {
    await type(item, '25');
    const other = await seedStockItem(pool, f, false);
    const clear = { code: await itemCode(pool, item), inventory_tracked: true, clear_typed_quantity: 25 };
    for (const dry_run of [true, false]) {
      for (const rows of [[clear], [{ code: await itemCode(pool, other), description: 'changed' }, clear]]) {
        const r = await bulk(rows, dry_run);
        expect(r.isError).toBe(true);
        expect(JSON.parse(r.text)).toMatchObject({ written: false, refusals: [{ index: rows.length - 1, code: 'clear_one_item_only' }] });
      }
    }
    // The services behind it: a plan for a row matched by code, and an apply with nobody named.
    const req = await openRequest(pool, f, f.owner);
    try {
      const plan = (extra: object) => req.run(() => planItemBatch(f.co, [{ index: 0, fields: { code: clear.code }, clearTypedQuantity: '25', ...extra }]));
      expect((await plan({})).refusals).toMatchObject([{ code: 'clear_one_item_only' }]);
      const one = await plan({ targetId: item });
      await expect(req.run(() => applyItemPlan(f.co, one.planned))).rejects.toThrow('for a named user only');
    } finally { await req.rollback(); }
    expect(await itemState(pool, item)).toEqual({ q: '25', t: false });
    expect(await audit(item)).toEqual([]);
  });

  it('is refused, dry and live, when the item has movements', async () => {
    item = await seedStockItem(pool, f);
    await move(pool, f, [{ itemId: item, movementType: 'grn', quantity: 5, movementDate: '2026-06-01' }]);
    for (const dry_run of [true, false]) expect((await update({ clear_typed_quantity: 5, dry_run })).text).toMatch(/^has_stock_movements: /);
    expect((await put({ clear_typed_quantity: 5 })).statusCode).toBe(422);
    expect((await itemState(pool, item)).q).toBe('5');
    expect(await audit(item)).toEqual([]);
  });

  it('an old product row that names the item does not stop it: update_item and the items API', async () => {
    for (const clear of [() => update({ clear_typed_quantity: 25 }).then((r) => !r.isError), () => put({ clear_typed_quantity: 25 }).then((r) => r.statusCode === 200)]) {
      item = await trackedTyped(pool, f);
      await productRowNaming(pool, f, item, wh);
      expect(await clear()).toBe(true);
      expect((await itemState(pool, item)).q).toBe('0');
    }
  });

  describe('what happened while it waited for the item is judged', () => {
    /** update_item's plan reads 25, then its write waits until `change` commits. */
    async function behind(change: (c: PoolClient) => Promise<unknown>) {
      const [holder, b] = [await pool.connect(), await openRequest(pool, f, f.owner)];
      try {
        await holder.query('BEGIN');
        await change(holder);
        const waiting = settle(b.run(async () => {
          const plan = await planItemBatch(f.co, [{ index: 0, fields: {}, targetId: item, clearTypedQuantity: '25' }]);
          expect(plan.refusals).toEqual([]);
          return applyItemPlan(f.co, plan.planned, { userId: f.owner, source: 'test' });
        }));
        await waitUntilBlocked(pool, b.pid);
        await holder.query('COMMIT');
        return (await waiting).err;
      } finally { await holder.query('ROLLBACK'); holder.release(); await b.rollback(); }
    }

    it('another number typed: refused, naming the new one', async () => {
      await type(item, '25');
      const err = await behind((c) => c.query('UPDATE items SET current_qty = 30 WHERE id = $1', [item]));
      expect(err).toMatchObject({ name: 'ItemWriteConflict', code: 'typed_quantity_mismatch', reason: expect.stringContaining('has a quantity of 30, not 25') });
      expect((await itemState(pool, item)).q).toBe('30');
    });

    it('the same number, now from a receipt: refused', async () => {
      item = await trackedTyped(pool, f);
      const err = await behind(async (c) => {
        await c.query('UPDATE items SET current_qty = 0 WHERE id = $1', [item]);
        await c.query(`INSERT INTO stock_movements (company_id, item_id, warehouse_id, movement_type, quantity, unit_cost, total_cost, movement_date, reference_type, reference_id, source_line_id)
          VALUES ($1, $2, $3, 'grn', 25, NULL, NULL, '2026-06-01', 'test_document', gen_random_uuid(), gen_random_uuid())`, [f.co, item, wh]);
        await c.query('UPDATE items SET current_qty = 25 WHERE id = $1', [item]);
      });
      expect(err).toMatchObject({ name: 'ItemWriteConflict', code: 'has_stock_movements' });
      expect((await itemState(pool, item)).q).toBe('25');
    });
  });

  it('the items API: a tracked item takes no current_qty, 0 included; clear_typed_quantity clears it, with the audit row', async () => {
    item = await trackedTyped(pool, f);
    for (const current_qty of [0, 26, 25, -1, null]) expect((await put({ current_qty })).statusCode, String(current_qty)).toBe(422);
    expect((await put({ current_qty: 0, clear_typed_quantity: 25 })).statusCode).toBe(422);
    expect((await itemState(pool, item)).q).toBe('25');
    expect(await audit(item)).toEqual([]);
    expect((await put({ clear_typed_quantity: 25, description: 'cleared' })).statusCode).toBe(200);
    expect(await audit(item)).toEqual(await row('app'));
    await receive();
  });

  it('an untracked item\'s quantity is still typed as before, 0 included', async () => {
    for (const current_qty of [25, 30, 0]) {
      expect((await put({ current_qty })).statusCode).toBe(200);
      expect((await itemState(pool, item)).q).toBe(String(current_qty));
    }
  });

  it('when the audit row cannot be written, the quantity is not cleared: update_item and the items API', async () => {
    await type(item, '25');
    await pool.query("ALTER TABLE audit_log ADD CONSTRAINT zz_no_item CHECK (entity_type <> 'item') NOT VALID");
    try {
      await expect(update({ clear_typed_quantity: 25 })).rejects.toMatchObject({ constraint: 'zz_no_item' });
      expect((await put({ clear_typed_quantity: 25 })).statusCode).toBe(500);
    } finally { await pool.query('ALTER TABLE audit_log DROP CONSTRAINT zz_no_item'); }
    expect((await itemState(pool, item)).q).toBe('25');
  });
});
