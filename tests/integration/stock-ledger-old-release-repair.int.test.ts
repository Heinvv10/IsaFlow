/**
 * The repair in the header of migration 1070 for a receipt the release before it took of a tracked item, which wrote no movement: the
 * header's own query and SQL, read from the file. The receipt is taken here while the item is untracked, and tracking is then turned on: the
 * same rows. Fixture route: isaflow_schema_fixture (assertDisposable). Never skips.
 */
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { dropBillFixture, seedBillFixture, type BillFixture } from './helpers/budgetBillFixture';
import { callTool, dropGrnExtras, dropMaintExtras, grnArgs, poState } from './helpers/grnHarness';
import { dropStock, itemCode, itemState, move, movementsOf, onHand, seedItemPo, seedStockItem, seedWarehouse, trackedTyped } from './helpers/stockWorld';
import { cancelGoodsReceivedTool as cancel } from '@/lib/mcp/tools/writeCancelGoodsReceived';
import { closePurchaseOrderTool as close } from '@/lib/mcp/tools/writeClosePurchaseOrder';
import { createGoodsReceivedTool as create } from '@/lib/mcp/tools/writeCreateGoodsReceived';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 6 });
const header = readFileSync('scripts/migrations/sql/1070_stock_ledger_item_rows.sql', 'utf8').split('\n').filter((l) => l.startsWith('--')).map((l) => l.replace(/^-- ?/, '')).join('\n');
const FIND = header.match(/SELECT DISTINCT g\.company_id, g\.id AS note_id[\s\S]*?;/)![0].replace('<rolled back>', "now() - interval '1 hour'").replace('<rolled forward>', 'now()');
const REPAIR = header.match(/DO \$\$ DECLARE note uuid[\s\S]*?END \$\$;/)![0];
const repair = (note: string) => pool.query(REPAIR.replace('<note_id>', note));
let f: BillFixture;
let wh: string;
beforeAll(async () => {
  f = await seedBillFixture(pool, 'stock-old-repair');
  wh = await seedWarehouse(pool, f.co, 'HOME', { isDefault: true });
  await seedWarehouse(pool, f.co, 'MAIN');
}, 60_000);
afterAll(async () => {
  try { await dropGrnExtras(pool, f); await dropStock(pool, f); await dropMaintExtras(pool, f); await dropBillFixture(pool, f); } finally { await pool.end(); }
}, 60_000);

const found = async () => (await pool.query(FIND)).rows.filter((r) => r.company_id === f.co);
const call = async (tool: Parameters<typeof callTool>[2], args: Record<string, unknown>) => { const r = await callTool(pool, f, tool, args); expect(r.isError, r.text).toBe(false); return r.body; };
const track = (...ids: string[]) => pool.query('UPDATE items SET inventory_tracked = true WHERE id = ANY($1::uuid[])', [ids]);

/** A PO of two items, `a` on two lines, received as the old release does it (4 + 1 of `a`, 2.5 of `b`), then closed or not. */
async function oldReceipt(closed: boolean) {
  const [a, b] = [await seedStockItem(pool, f, false), await seedStockItem(pool, f, false)];
  const po = await seedItemPo(pool, f, [a, b, a, null], 10);
  const note = String((await call(create, grnArgs(po, [[0, 4], [1, 2.5], [2, 1], [3, 9]]))).grn_id);
  if (closed) await call(close, { po_id: po.po, reason: 'nothing more is coming' });
  await track(a, b);
  return { a, b, po, note };
}

describe('a receipt the old release took of a tracked item', () => {
  it('on a closed PO: the header SQL writes what the release left out, the note and the PO stay, and a cancel then reverses it', async () => {
    const x = await oldReceipt(true);
    const item = await seedStockItem(pool, f);
    await move(pool, f, [{ itemId: x.a, movementType: 'grn', quantity: 7, movementDate: '2026-06-01' }, { itemId: item, movementType: 'grn', quantity: 1, movementDate: '2026-06-01' }]);
    expect(await found()).toEqual(expect.arrayContaining([expect.objectContaining({ note_id: x.note, po_number: x.po.number, po_status: 'closed' })]));
    expect((await found()).filter((r) => r.note_id === x.note)).toHaveLength(2); // one row an item
    const before = await poState(pool, x.po);
    await repair(x.note);
    expect((await found()).filter((r) => r.note_id === x.note)).toEqual([]);
    expect([await onHand(pool, x.a), await onHand(pool, x.b), await onHand(pool, item)]).toEqual(['12', '2.5', '1']);
    const day = (await pool.query("SELECT to_char(received_date, 'YYYY-MM-DD') AS d FROM goods_received_notes WHERE id = $1", [x.note])).rows[0].d;
    const mine = (await movementsOf(pool, x.a)).filter((m) => m.reference_id === x.note);
    expect(mine.map((m) => m.qty).sort()).toEqual(['1', '4']);
    for (const m of mine) expect(m).toMatchObject({ type: 'grn', day, warehouse_id: wh, reverses: null, unit_cost: null, total_cost: null });
    expect(await poState(pool, x.po)).toEqual(before);
    await expect(repair(x.note)).rejects.toThrow(/nothing to repair/); // twice adds nothing
    expect(await onHand(pool, x.a)).toBe('12');
    await call(cancel, { grn_id: x.note, reason: 'never came' });
    expect([await onHand(pool, x.a), await onHand(pool, x.b)]).toEqual(['7', '0']);
  });

  it('cancelling it instead loses the receipt, which is why the header says not to', async () => {
    const x = await oldReceipt(true);
    await call(cancel, { grn_id: x.note, reason: 'repair' });
    const again = await callTool(pool, f, create, grnArgs(x.po, [[0, 4]]));
    expect(again.isError).toBe(true);
    expect(again.text).toContain('po_not_receivable');
    await expect(repair(x.note)).rejects.toThrow(/nothing to repair/);
    expect(await onHand(pool, x.a)).toBe('0');
  });

  it('on an open PO: the SQL refuses, and cancelling and receiving again puts it right', async () => {
    const x = await oldReceipt(false);
    expect((await found()).find((r) => r.note_id === x.note)!.po_status).toBe('partially_received');
    await expect(repair(x.note)).rejects.toThrow(/nothing to repair/);
    await call(cancel, { grn_id: x.note, reason: 'repair' });
    await call(create, grnArgs(x.po, [[0, 4], [1, 2.5], [2, 1], [3, 9]]));
    expect([await onHand(pool, x.a), await onHand(pool, x.b)]).toEqual(['5', '2.5']);
  });

  it.each([['one of its items', false], ['every item of it', true]])('a note with %s deleted: it stops as a whole with its own message; restored, it is repaired', async (_name, both) => {
    const x = await oldReceipt(true);
    await pool.query('UPDATE items SET deleted_at = now() WHERE id = ANY($1::uuid[])', [both ? [x.a, x.b] : [x.b]]);
    const shown = (await found()).filter((r) => r.note_id === x.note).map((r) => [r.code, r.deleted_at !== null]);
    expect(Object.fromEntries(shown)).toEqual({ [await itemCode(pool, x.a)]: both, [await itemCode(pool, x.b)]: true });
    await expect(repair(x.note)).rejects.toThrow(/deleted item/);
    for (const id of [x.a, x.b]) expect([await onHand(pool, id), await movementsOf(pool, id)]).toEqual(['0', []]);
    await pool.query('UPDATE items SET deleted_at = NULL WHERE id = ANY($1::uuid[])', [[x.a, x.b]]);
    await repair(x.note);
    expect([await onHand(pool, x.a), await onHand(pool, x.b)]).toEqual(['5', '2.5']);
  });

  it('a deleted item the note would not book does not stop it: every unit rejected, or untracked', async () => {
    const [a, rejected, plain] = [await seedStockItem(pool, f, false), await seedStockItem(pool, f, false), await seedStockItem(pool, f, false)];
    const po = await seedItemPo(pool, f, [a, rejected, plain], 10);
    const note = String((await call(create, grnArgs(po, [[0, 4], [1, 0, 3], [2, 1]]))).grn_id);
    await call(close, { po_id: po.po, reason: 'nothing more is coming' });
    await track(a, rejected);
    await pool.query('UPDATE items SET deleted_at = now() WHERE id = ANY($1::uuid[])', [[rejected, plain]]);
    await repair(note);
    expect([await onHand(pool, a), await onHand(pool, rejected), await onHand(pool, plain)]).toEqual(['4', '0', '0']);
  });

  it('over a typed quantity, or with no active default warehouse, it stops with nothing written', async () => {
    const x = await oldReceipt(true);
    const typed = await trackedTyped(pool, f);
    await pool.query('UPDATE po_items SET item_id = $2 WHERE id = $1', [x.po.items[1], typed]);
    await expect(repair(x.note)).rejects.toMatchObject({ code: '23514' });
    await pool.query('UPDATE po_items SET item_id = $2 WHERE id = $1', [x.po.items[1], x.b]);
    await pool.query('UPDATE warehouses SET is_active = false WHERE id = $1', [wh]);
    try { await expect(repair(x.note)).rejects.toThrow(/no active default warehouse/); } finally { await pool.query('UPDATE warehouses SET is_active = true WHERE id = $1', [wh]); }
    for (const id of [x.a, x.b]) { expect(await onHand(pool, id)).toBe('0'); expect(await movementsOf(pool, id)).toEqual([]); }
    expect(await itemState(pool, typed)).toEqual({ q: '25', t: true });
  });
});
