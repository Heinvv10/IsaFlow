/**
 * Goods receipts and the stock ledger (Phase C1 slice 1; docs/design/items-inventory-po-mcp.md rules 1-4, 7), real PostgreSQL, through
 * the MCP tools as app_user:
 *   - a receipt line of a tracked item writes one grn movement (quantity received, received date, no cost); any other line writes none;
 *   - its cancel reverses exactly those movements, or is refused with nothing written when the stock has since gone;
 *   - a receipt taken before the item was tracked reverses nothing;
 *   - dry runs refuse what the live calls refuse and write nothing, the default warehouse included.
 * Fixture route: isaflow_schema_fixture (assertDisposable). Never skips.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { callRoute, dropBillFixture, seedBillFixture, type BillFixture } from './helpers/budgetBillFixture';
import { callTool, dropGrnExtras, dropMaintExtras, glCount, grnArgs, grnRows, poState, refusal } from './helpers/grnHarness';
import { dropStock, move, movementsOf, onHand, seedItemPo, seedStockItem, seedWarehouse } from './helpers/stockWorld';
import { STOCK_COUNTS_RECEIPTS_ONLY } from '@/modules/accounting/services/items/stockQuantityNote';
import { createGoodsReceivedTool as create } from '@/lib/mcp/tools/writeCreateGoodsReceived';
import { cancelGoodsReceivedTool as cancel } from '@/lib/mcp/tools/writeCancelGoodsReceived';
import { getItemTool, listItemsTool } from '@/lib/mcp/tools/itemReadTools';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- pages/ is outside the src alias
import goodsReceived from '../../pages/api/accounting/goods-received';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 10 });
let f: BillFixture;
let g: BillFixture;

beforeAll(async () => {
  f = await seedBillFixture(pool, 'stock-receipts');
  g = await seedBillFixture(pool, 'stock-receipts-other');
}, 60_000);
afterAll(async () => {
  try {
    for (const x of [f, g]) { await dropGrnExtras(pool, x); await dropStock(pool, x); await dropMaintExtras(pool, x); await dropBillFixture(pool, x); }
  } finally { await pool.end(); }
}, 60_000);

const defaults = async (co: string) => (await pool.query('SELECT id, code, is_default, location_type FROM warehouses WHERE company_id = $1', [co])).rows;
const receive = async (args: Record<string, unknown>, fx = f) => {
  const r = await callTool(pool, fx, create, args);
  expect(r.isError, r.text).toBe(false);
  return r.body as { grn_id: string; stock?: { movements: number; warehouse_id: string | null } };
};
const cancelNote = (grn: string, extra: Record<string, unknown> = {}) => callTool(pool, f, cancel, { grn_id: grn, reason: 'stock', ...extra });

describe('a receipt', () => {
  it('of untracked and item-less lines writes no movement, no warehouse and no stock answer', async () => {
    const item = await seedStockItem(pool, f, false);
    const po = await seedItemPo(pool, f, [item, null]);
    const r = await receive(grnArgs(po, [[0, 5], [1, 5]]));
    expect(r.stock).toBeUndefined();
    expect(await movementsOf(pool, item)).toEqual([]);
    expect(await onHand(pool, item)).toBe('0');
    expect(await defaults(f.co)).toEqual([]);
  });

  it('dry run of a tracked line passes and keeps nothing: no movement, no default warehouse', async () => {
    const item = await seedStockItem(pool, f);
    const po = await seedItemPo(pool, f, [item]);
    const dry = await callTool(pool, f, create, grnArgs(po, [[0, 5]], { dry_run: true }));
    expect(dry.isError, dry.text).toBe(false);
    expect(dry.body.stock).toEqual({ movements: 1, warehouse_id: null, note: STOCK_COUNTS_RECEIPTS_ONLY });
    expect(await movementsOf(pool, item)).toEqual([]);
    expect(await defaults(f.co)).toEqual([]);
  });

  it('writes one grn movement per tracked line, dated the received date, with no cost, and creates the default warehouse', async () => {
    const [a, b, untracked] = [await seedStockItem(pool, f), await seedStockItem(pool, f), await seedStockItem(pool, f, false)];
    const before = await glCount(pool, f);
    const po = await seedItemPo(pool, f, [a, untracked, a, b, null]);
    const r = await receive(grnArgs(po, [[0, 2.25], [1, 3], [2, 4], [3, 0, 6], [4, 1]]));
    const [main, ...others] = await defaults(f.co);
    expect(others).toEqual([]);
    expect(main).toMatchObject({ code: 'MAIN', is_default: true, location_type: 'warehouse' });
    expect(r.stock).toEqual({ movements: 2, warehouse_id: main.id, note: STOCK_COUNTS_RECEIPTS_ONLY });
    const rows = await movementsOf(pool, a);
    expect(rows.map((m) => m.qty).sort()).toEqual(['2.25', '4']);
    for (const m of rows) expect(m).toMatchObject({ type: 'grn', day: '2026-06-20', warehouse_id: main.id, reference_id: r.grn_id, reverses: null, unit_cost: null, total_cost: null });
    expect(await onHand(pool, a)).toBe('6.25');
    expect(await movementsOf(pool, b)).toEqual([]); // every unit rejected
    expect(await movementsOf(pool, untracked)).toEqual([]);
    expect(await glCount(pool, f)).toEqual(before);
    const lines = (await pool.query(
      `SELECT gi.quantity_received = sm.quantity AS same FROM stock_movements sm JOIN grn_items gi ON gi.id = sm.source_line_id AND gi.grn_id = sm.reference_id WHERE sm.item_id = $1`, [a])).rows;
    expect(lines).toEqual([{ same: true }, { same: true }]);
  });

  it('of a tracked line with received and rejected units: only the received ones become stock, and its cancel takes back just those', async () => {
    const item = await seedStockItem(pool, f);
    const r = await receive(grnArgs(await seedItemPo(pool, f, [item]), [[0, 8, 2]]));
    expect((await pool.query('SELECT quantity_received::float AS received, quantity_rejected::float AS rejected FROM grn_items WHERE grn_id = $1', [r.grn_id])).rows).toEqual([{ received: 8, rejected: 2 }]);
    expect([(await movementsOf(pool, item)).map((m) => m.qty), await onHand(pool, item)]).toEqual([['8'], '8']);
    expect((await cancelNote(r.grn_id)).isError).toBe(false);
    expect([(await movementsOf(pool, item)).map((m) => `${m.type} ${m.qty}`).sort(), await onHand(pool, item)]).toEqual([['grn 8', 'grn_reversal 8'], '0']);
  });

  it('goes to the named warehouse; another company\'s, a seeded one with no company, an inactive or unknown one is refused, nothing written', async () => {
    const item = await seedStockItem(pool, f);
    const po = await seedItemPo(pool, f, [item]);
    const site = await seedWarehouse(pool, f.co, 'SITE-1');
    const seeded = (await pool.query("SELECT id FROM warehouses WHERE company_id IS NULL LIMIT 1")).rows[0]?.id as string | undefined ?? await seedWarehouse(pool, null, 'SEEDED');
    const refused = [await seedWarehouse(pool, g.co, 'OTHER'), seeded, await seedWarehouse(pool, f.co, 'CLOSED', { active: false }), crypto.randomUUID()];
    const notes = (await grnRows(pool, f)).length;
    for (const warehouse_id of refused) {
      for (const dry_run of [true, false]) {
        const r = await callTool(pool, f, create, grnArgs(po, [[0, 1]], { warehouse_id, dry_run }));
        expect(refusal(r.text)).toMatchObject({ code: 'warehouse_not_found', written: false });
      }
    }
    expect((await grnRows(pool, f)).length).toBe(notes);
    expect((await poState(pool, po)).received).toEqual([0]);
    const ok = await receive(grnArgs(po, [[0, 1]], { warehouse_id: site }));
    expect(ok.stock).toEqual({ movements: 1, warehouse_id: site, note: STOCK_COUNTS_RECEIPTS_ONLY });
    expect((await movementsOf(pool, item)).map((m) => m.warehouse_id)).toEqual([site]);
  });

  it('dated in the future is refused for a tracked item (dry run too) and still accepted for an untracked one', async () => {
    const [tracked, untracked] = [await seedStockItem(pool, f), await seedStockItem(pool, f, false)];
    const [po, plain] = [await seedItemPo(pool, f, [tracked]), await seedItemPo(pool, f, [untracked])];
    for (const dry_run of [true, false]) {
      const r = await callTool(pool, f, create, grnArgs(po, [[0, 1]], { received_date: '2999-01-01', dry_run }));
      expect(refusal(r.text)).toMatchObject({ code: 'future_stock_date', written: false });
    }
    expect((await poState(pool, po)).received).toEqual([0]);
    await receive(grnArgs(plain, [[0, 1]], { received_date: '2999-01-01' }));
  });

  it('repeated with the same external reference is refused and writes no second movement', async () => {
    const item = await seedStockItem(pool, f);
    const po = await seedItemPo(pool, f, [item]);
    const args = grnArgs(po, [[0, 3]], { external_system: 'fibreflow', external_ref: 'stock-retry' });
    await receive(args);
    expect(refusal((await callTool(pool, f, create, args)).text).code).toBe('duplicate_external_ref');
    expect(await movementsOf(pool, item)).toHaveLength(1);
    expect(await onHand(pool, item)).toBe('3');
  });

  it('through the app route: warehouseId is honoured, and a refusal answers 400 with nothing committed', async () => {
    const item = await seedStockItem(pool, f);
    const po = await seedItemPo(pool, f, [item]);
    const vehicle = await seedWarehouse(pool, f.co, 'VAN-1');
    const post = (warehouseId: string) => callRoute(goodsReceived, f, f.owner, '/api/accounting/goods-received', {
      purchaseOrderId: po.po, receivedDate: '2026-06-20', warehouseId, items: [{ poItemId: po.items[0], quantityReceived: 7 }],
    });
    const bad = await post(crypto.randomUUID());
    expect(bad.statusCode).toBe(400);
    expect((await poState(pool, po)).received).toEqual([0]);
    expect((await post(vehicle)).statusCode).toBe(201);
    expect(await movementsOf(pool, item)).toMatchObject([{ qty: '7', warehouse_id: vehicle }]);
  });
});

describe('a cancel', () => {
  it('reverses what the receipt wrote, on its own date: the item nets to zero; a second cancel writes nothing more', async () => {
    const item = await seedStockItem(pool, f);
    const po = await seedItemPo(pool, f, [item, item]);
    const { grn_id } = await receive(grnArgs(po, [[0, 2], [1, 3]]));
    const keep = await receive(grnArgs(po, [[0, 10]]));
    const r = await cancelNote(grn_id);
    expect(r.isError, r.text).toBe(false);
    expect(r.body.stock_movements_reversed).toBe(2);
    const rows = await movementsOf(pool, item);
    expect(rows.filter((m) => m.type === 'grn_reversal').map((m) => [m.qty, m.day, m.reference_id, m.unit_cost])).toEqual(
      expect.arrayContaining([['2', '2026-06-20', grn_id, null], ['3', '2026-06-20', grn_id, null]]));
    expect(rows).toHaveLength(5);
    expect(rows.filter((m) => m.reference_id === keep.grn_id)).toHaveLength(1); // the other receipt is untouched
    expect(await onHand(pool, item)).toBe('10');
    expect(refusal((await cancelNote(grn_id)).text).code).toBe('already_cancelled');
    expect(await movementsOf(pool, item)).toHaveLength(5);
  });

  it('after the stock has gone is refused naming the item, live and dry, with nothing written', async () => {
    const item = await seedStockItem(pool, f, true, 'STK-GONE');
    const po = await seedItemPo(pool, f, [item]);
    const { grn_id } = await receive(grnArgs(po, [[0, 10]]));
    await move(pool, f, [{ itemId: item, movementType: 'issue', quantity: 4, movementDate: '2026-06-25' }]);
    for (const dry_run of [true, false]) {
      const out = refusal((await cancelNote(grn_id, { dry_run })).text);
      expect(out).toMatchObject({ code: 'insufficient_stock', written: false, dry_run, items: [{ item_id: item, item_code: 'STK-GONE', date: '2026-06-25', balance: '-4' }] });
    }
    expect((await poState(pool, po))).toEqual({ status: 'partially_received', received: [10] });
    expect((await pool.query('SELECT status FROM goods_received_notes WHERE id = $1', [grn_id])).rows[0].status).toBe('received');
    expect(await onHand(pool, item)).toBe('6');
  });

  it('is refused though a later receipt refilled the shelf: what was issued came out of the cancelled one', async () => {
    const item = await seedStockItem(pool, f);
    const po = await seedItemPo(pool, f, [item]);
    const first = await receive(grnArgs(po, [[0, 5]], { received_date: '2026-06-01' }));
    await move(pool, f, [{ itemId: item, movementType: 'issue', quantity: 5, movementDate: '2026-06-02' }]);
    const later = await receive(grnArgs(po, [[0, 5]], { received_date: '2026-06-03' }));
    expect(refusal((await cancelNote(first.grn_id)).text)).toMatchObject({ code: 'insufficient_stock', items: [{ date: '2026-06-02' }] });
    expect((await cancelNote(later.grn_id)).isError).toBe(false);
    expect(await onHand(pool, item)).toBe('0');
  });

  it('dry run reports the reversal and keeps nothing', async () => {
    const item = await seedStockItem(pool, f);
    const po = await seedItemPo(pool, f, [item]);
    const { grn_id } = await receive(grnArgs(po, [[0, 2]]));
    const dry = await cancelNote(grn_id, { dry_run: true });
    expect(dry.body).toMatchObject({ would_cancel: true, stock_movements_reversed: 1 });
    expect(await movementsOf(pool, item)).toHaveLength(1);
    expect(await onHand(pool, item)).toBe('2');
  });

  it('of a receipt taken before the item was tracked reverses nothing, and leaves the item\'s own stock alone', async () => {
    const item = await seedStockItem(pool, f, false);
    const po = await seedItemPo(pool, f, [item]);
    const early = await receive(grnArgs(po, [[0, 8]]));
    await pool.query('UPDATE items SET inventory_tracked = true WHERE id = $1', [item]);
    await receive(grnArgs(po, [[0, 3]]));
    const r = await cancelNote(early.grn_id);
    expect(r.isError, r.text).toBe(false);
    expect(r.body.stock_movements_reversed).toBeUndefined();
    expect(await movementsOf(pool, item)).toMatchObject([{ type: 'grn', qty: '3' }]);
    expect(await onHand(pool, item)).toBe('3');
  });
});

describe('what list_items and get_item answer', () => {
  const quantities = async (id: string, code: string) => {
    const call = (tool: typeof getItemTool, args: Record<string, unknown>) => callTool(pool, f, tool, args, { scopes: ['read:items'] });
    const ref = { external_system: 'sage', external_ref: code };
    const [list, ...one] = [await call(listItemsTool, { q: code }), await call(getItemTool, { item_id: id }), await call(getItemTool, { code }), await call(getItemTool, ref)];
    const rows = [...(list!.body.rows as Array<Record<string, unknown>>), ...one.map((r) => r.body.item as Record<string, unknown>)];
    expect(rows.map((r) => r.id)).toEqual([id, id, id, id]);
    return rows.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => k.startsWith('quantity'))));
  };
  const seed = async (tracked: boolean, code: string) => {
    const id = await seedStockItem(pool, f, tracked, code);
    await pool.query("UPDATE items SET external_system = 'sage', external_ref = code WHERE id = $1", [id]);
    return id;
  };
  const four = (quantity_on_hand: string) => Array(4).fill({ quantity_on_hand, quantity_note: STOCK_COUNTS_RECEIPTS_ONLY });

  it('is the stock of a tracked item: 0, then what was received, then what is left after a cancel', async () => {
    const id = await seed(true, 'READ-TRACKED');
    const po = await seedItemPo(pool, f, [id]);
    expect(await quantities(id, 'READ-TRACKED')).toEqual(four('0'));
    const first = await receive(grnArgs(po, [[0, 12.5]]));
    const second = await receive(grnArgs(po, [[0, 3]]));
    expect(await quantities(id, 'READ-TRACKED')).toEqual(four('15.5'));
    expect((await cancelNote(first.grn_id)).isError).toBe(false);
    expect(await quantities(id, 'READ-TRACKED')).toEqual(four('3'));
    expect((await cancelNote(second.grn_id)).isError).toBe(false);
    expect(await quantities(id, 'READ-TRACKED')).toEqual(four('0'));
  });

  it('is no quantity for an untracked item, received or typed', async () => {
    const id = await seed(false, 'READ-PLAIN');
    await receive(grnArgs(await seedItemPo(pool, f, [id]), [[0, 4]]));
    await pool.query('UPDATE items SET current_qty = 9 WHERE id = $1', [id]);
    expect(await quantities(id, 'READ-PLAIN')).toEqual([{}, {}, {}, {}]);
  });
});
