/**
 * An item created with an opening quantity (New Item, POST /api/accounting/items), then tracked, then received (Phase C1, migration 1070;
 * docs/design/items-inventory-po-mcp.md rule 11), real PostgreSQL, through the routes the page calls and the MCP tools:
 *   - turning tracking on is refused, starting with the opening quantity, and says which number clears it;
 *   - clearing sets the quantity on hand alone: the opening quantity, cost and date stay for the opening-stock work;
 *   - no create path sets tracking and a quantity in one step; the database refuses it from raw SQL;
 *   - the items API says what a tracked quantity counts, and says nothing of an untracked one.
 * Fixture route: isaflow_schema_fixture (assertDisposable). Never skips.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { callRoute, dropBillFixture, openRequest, seedBillFixture, type BillFixture } from './helpers/budgetBillFixture';
import { callTool, dropGrnExtras, dropMaintExtras, grnArgs, refusal } from './helpers/grnHarness';
import { outcome } from './helpers/lockWait';
import { dropStock, itemCode, itemState, movementsOf, seedItemPo, trackedTyped } from './helpers/stockWorld';
import { bulkUpsertItemsTool, updateItemTool } from '@/lib/mcp/tools/itemWriteTools';
import { createGoodsReceivedTool as create } from '@/lib/mcp/tools/writeCreateGoodsReceived';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- pages/ is outside the src alias
import itemsRoute from '../../pages/api/accounting/items';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- pages/ is outside the src alias
import goodsReceived from '../../pages/api/accounting/goods-received';

assertDisposable();
const NOTE = 'Counts goods received only; sales are not taken off yet.';
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 10 });
let f: BillFixture;

beforeAll(async () => { f = await seedBillFixture(pool, 'stock-opening-qty'); }, 60_000);
afterAll(async () => {
  try { await dropGrnExtras(pool, f); await dropStock(pool, f); await dropMaintExtras(pool, f); await dropBillFixture(pool, f); } finally { await pool.end(); }
}, 60_000);

type Row = Record<string, unknown>;
const items = (method: string, body: Row, query: Record<string, string> = {}) => callRoute(itemsRoute, f, f.owner, '/api/accounting/items', body, { method, query });
const dataOf = (r: { body: unknown }) => (r.body as { data: Row }).data;
/** As New Item sends it. */
async function newItem(over: Row = {}): Promise<string> {
  const r = await items('POST', { description: 'Cable drum', item_type: 'physical', opening_qty: 25, opening_cost: 100, opening_date: '2026-03-01', ...over });
  expect(r.statusCode, JSON.stringify(r.body)).toBe(201);
  return String(dataOf(r).id);
}
const opening = async (id: string) => (await pool.query(
  `SELECT trim_scale(opening_qty)::text AS qty, trim_scale(opening_cost)::text AS cost, to_char(opening_date, 'YYYY-MM-DD') AS day FROM items WHERE id = $1`, [id])).rows[0];
const update = (item_id: string, args: Row) => callTool(pool, f, updateItemTool, { item_id, ...args }, { scopes: ['write:items'] });
const bulk = (rows: Row[], dry_run: boolean) => callTool(pool, f, bulkUpsertItemsTool, { items: rows, dry_run }, { scopes: ['write:items'] });
const startsWithOpening = (n: string) => new RegExp(`^typed_quantity: This item has an opening quantity of ${n}\\. It is not counted yet\\.`);

describe('an item created with an opening quantity', () => {
  it('is refused tracking, naming the opening quantity; cleared by its number, it keeps the opening figures and then receives goods', async () => {
    const id = await newItem();
    expect(await itemState(pool, id)).toEqual({ q: '25', t: false });
    for (const dry_run of [true, false]) {
      const r = await update(id, { inventory_tracked: true, dry_run });
      expect(r.text).toMatch(startsWithOpening('25'));
      expect(r.text).toContain(`Item ${await itemCode(pool, id)} shows a quantity of 25`);
      expect(r.text).toContain('clear_typed_quantity: 25');
    }
    const cleared = await update(id, { inventory_tracked: true, clear_typed_quantity: 25 });
    expect(cleared.isError, cleared.text).toBe(false);
    expect(await itemState(pool, id)).toEqual({ q: '0', t: true });
    expect(await opening(id)).toEqual({ qty: '25', cost: '100', day: '2026-03-01' });

    const po = await seedItemPo(pool, f, [id]);
    const received = await callRoute(goodsReceived, f, f.owner, '/api/accounting/goods-received', {
      purchaseOrderId: po.po, receivedDate: '2026-06-20', items: [{ poItemId: po.items[0], quantityReceived: 5 }],
    });
    expect(received.statusCode, JSON.stringify(received.body)).toBeLessThan(300);
    expect(await itemState(pool, id)).toEqual({ q: '5', t: true });
    expect(await movementsOf(pool, id)).toMatchObject([{ type: 'grn', qty: '5' }]);
    expect((await opening(id)).qty).toBe('25');
    const second = await callTool(pool, f, create, grnArgs(po, [[0, 2]]));
    expect(second.body.stock).toMatchObject({ movements: 1, note: NOTE });
  });

  it('cleared through the items API, the opening figures stay too', async () => {
    const id = await newItem();
    expect((await items('PUT', { id, clear_typed_quantity: 25 })).statusCode).toBe(200);
    expect(await itemState(pool, id)).toEqual({ q: '0', t: false });
    expect(await opening(id)).toEqual({ qty: '25', cost: '100', day: '2026-03-01' });
  });

  it('whose quantity on hand was changed since: both numbers are named, and only the one on hand clears it', async () => {
    const id = await newItem();
    expect((await items('PUT', { id, current_qty: 18 })).statusCode).toBe(200);
    const r = await update(id, { inventory_tracked: true });
    expect(r.text).toMatch(startsWithOpening('25'));
    expect(r.text).toContain('shows a quantity of 18');
    expect(r.text).toContain('clear_typed_quantity: 18');
    expect(r.text).not.toContain('clear_typed_quantity: 25');
    expect((await update(id, { clear_typed_quantity: 25 })).text).toMatch(/^typed_quantity_mismatch: /);
    expect((await update(id, { clear_typed_quantity: 18 })).isError).toBe(false);
  });

  it('bulk_upsert_items says the same of its row', async () => {
    const id = await newItem();
    for (const dry_run of [true, false]) {
      const out = JSON.parse((await bulk([{ code: await itemCode(pool, id), inventory_tracked: true }], dry_run)).text) as { refusals: Array<{ code: string; reason: string }> };
      expect(out.refusals).toMatchObject([{ code: 'typed_quantity', reason: expect.stringMatching(/^This item has an opening quantity of 25\. It is not counted yet\./) }]);
    }
  });

  it('tracked before 1070: the first receipt is refused the same way, and names the item among several lines', async () => {
    const [a, b] = [await trackedTyped(pool, f, '25'), await trackedTyped(pool, f, '3')];
    await pool.query('UPDATE items SET opening_qty = 25 WHERE id = $1', [a]);
    const one = await seedItemPo(pool, f, [a, null]);
    const alone = refusal((await callTool(pool, f, create, grnArgs(one, [[0, 1], [1, 1]]))).text);
    expect(alone.message).toMatch(/^This item has an opening quantity of 25\. It is not counted yet\./);
    expect(alone.message).toContain(`Item ${await itemCode(pool, a)} shows a quantity of 25`);
    const two = await seedItemPo(pool, f, [a, b]);
    const both = refusal((await callTool(pool, f, create, grnArgs(two, [[0, 1], [1, 1]]))).text);
    expect(both.message).toContain(`Item ${await itemCode(pool, a)} has an opening quantity of 25. It is not counted yet.`);
    expect(both.message).toContain(`${await itemCode(pool, a)} (25), ${await itemCode(pool, b)} (3)`);
  });
});

describe('no create sets tracking and a quantity in one step', () => {
  it('POST /api/accounting/items ignores inventory_tracked: the item is created untracked', async () => {
    const id = await newItem({ inventory_tracked: true, current_qty: 40 });
    expect(await itemState(pool, id)).toEqual({ q: '25', t: false });
  });

  it('a bulk_upsert_items create takes no quantity of any name, dry or live; a tracked one starts at 0', async () => {
    const code = `OPEN-${crypto.randomUUID().slice(0, 8)}`;
    const count = async () => (await pool.query('SELECT count(*)::int AS n FROM items WHERE company_id = $1 AND code = $2', [f.co, code])).rows[0].n as number;
    for (const field of ['opening_qty', 'current_qty', 'quantity', 'quantity_on_hand', 'clear_typed_quantity']) {
      for (const dry_run of [true, false]) {
        const r = await bulk([{ code, description: 'x', inventory_tracked: true, [field]: 25 }], dry_run);
        expect(r.text, field).toContain(field === 'clear_typed_quantity' ? 'clear_one_item_only' : field);
        expect(await count(), field).toBe(0);
      }
    }
    expect((await bulk([{ code, description: 'x', inventory_tracked: true }], false)).isError).toBe(false);
    const id = String((await pool.query('SELECT id FROM items WHERE company_id = $1 AND code = $2', [f.co, code])).rows[0].id);
    expect(await itemState(pool, id)).toEqual({ q: '0', t: true });
  });

  it('raw SQL as app_user: a tracked item inserted with a quantity and no movements is refused; untracked, or at 0, it is not', async () => {
    const insert = async (tracked: boolean, qty: string) => {
      const req = await openRequest(pool, f, f.owner);
      try {
        return await outcome(req.client.query(
          `INSERT INTO items (company_id, code, description, inventory_tracked, opening_qty, current_qty) VALUES ($1, 'RAW-OPEN', 'x', $2, 25, $3)`, [f.co, tracked, qty]));
      } finally { await req.rollback(); }
    };
    for (const qty of ['25', '-1', 'NaN']) expect(await insert(true, qty), qty).toBe('23514:items_current_qty_is_stock');
    for (const [tracked, qty] of [[true, '0'], [false, '25']] as const) expect(await insert(tracked, qty), `${tracked} ${qty}`).toBe('ok');
  });
});

describe('the items API says what a tracked quantity counts', () => {
  it('on a tracked item, in the item, the list and an edit; not on an untracked one', async () => {
    const [tracked, plain] = [await newItem({ opening_qty: 0, description: 'Note drum' }), await newItem({ opening_qty: 5, description: 'Note drum' })];
    expect((await update(tracked, { inventory_tracked: true })).isError).toBe(false);
    const list = dataOf(await items('GET', {}, { q: 'Note drum' })) as unknown as Row[];
    expect(list).toHaveLength(2);
    const notes = async (id: string) => [
      list.find((r) => r.id === id)!.quantity_note,
      dataOf(await items('GET', {}, { id })).quantity_note,
      dataOf(await items('PUT', { id, notes: 'x' })).quantity_note,
    ];
    expect(await notes(tracked)).toEqual([NOTE, NOTE, NOTE]);
    expect(await notes(plain)).toEqual([undefined, undefined, undefined]);
  });
});
