/**
 * The item-movement report (pages/api/accounting/reports/item-movement.ts; Codex gate at 42de08b3, findings 1 and 2), real PostgreSQL,
 * as app_user through the real route:
 *   - a receipt from before the receipt copied its PO line's product (grn_items.product_id NULL; 1021 backfills nothing) is still
 *     shown: the product is resolved at read time through the item's own PO line (company-scoped through the PO, the product checked
 *     to be the company's), in the unfiltered report and filtered by item_id;
 *   - the running balance is per product: 10 of A then 2 of B shows B at 2, not 12, in the data and in the CSV;
 *   - a PO line naming a catalogue ITEM only (po_items.item_id, product_id NULL: update_purchase_order and the import write these) is
 *     shown under the item's code and description, unfiltered and filtered by the item's id, and keeps its own balance beside a
 *     product line (Codex gate at 4840b1a6, major);
 *   - a line naming both a product and a TRACKED item is shown under the item, where the stock is; with an untracked item, under the product;
 *   - the balance is summed as NUMERIC: 0.1 then 0.2 is 0.3, not 0.30000000000000004 (nit 1).
 * Fixture route: isaflow_schema_fixture (assertDisposable). Never skips.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { callRoute, dropBillFixture, seedBillFixture, type BillFixture } from './helpers/budgetBillFixture';
import { callTool, dropGrnExtras, dropMaintExtras, grnArgs, seedQtyPo } from './helpers/grnHarness';
import { dropStock } from './helpers/stockWorld';
import { createGoodsReceivedTool as create } from '@/lib/mcp/tools/writeCreateGoodsReceived';
import itemMovementRoute from '../../pages/api/accounting/reports/item-movement';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
let f: BillFixture;
let other: BillFixture;
const products: string[] = [];
const items: string[] = [];

beforeAll(async () => { f = await seedBillFixture(pool, 'item-movement'); other = await seedBillFixture(pool, 'item-movement-other'); }, 60_000);
afterAll(async () => {
  try {
    await dropGrnExtras(pool, f);
    await dropStock(pool, f);
    await dropMaintExtras(pool, f);
    await pool.query('UPDATE grn_items SET product_id = NULL WHERE product_id = ANY($1::UUID[])', [products]);
    await pool.query('UPDATE po_items SET product_id = NULL WHERE product_id = ANY($1::UUID[])', [products]);
    await pool.query('DELETE FROM products WHERE id = ANY($1::UUID[])', [products]);
    await pool.query('UPDATE po_items SET item_id = NULL WHERE item_id = ANY($1::UUID[])', [items]);
    await pool.query('DELETE FROM items WHERE id = ANY($1::UUID[])', [items]);
    await dropBillFixture(pool, f);
    await dropBillFixture(pool, other);
  } finally { await pool.end(); }
}, 60_000);

const product = async (code: string, co = f.co) => {
  const id = crypto.randomUUID();
  products.push(id);
  await pool.query('INSERT INTO products (id, company_id, code, name) VALUES ($1, $2, $3, $4)', [id, co, code, `Item ${code}`]);
  return id;
};
const item = async (code: string) => {
  const id = crypto.randomUUID();
  items.push(id);
  await pool.query('INSERT INTO items (id, company_id, code, description) VALUES ($1, $2, $3, $4)', [id, f.co, code, `Catalogue ${code}`]);
  return id;
};
type Move = { reference: string; itemCode: string; itemName: string; kind: string; qtyIn: number; balance: number };
const report = async (query: Record<string, string> = {}) => {
  const r = await callRoute(itemMovementRoute as never, f, f.owner, '/api/accounting/reports/item-movement', undefined,
    { method: 'GET', query: { from: '2026-06-01', to: '2026-06-30', ...query } });
  expect(r.statusCode, JSON.stringify(r.body)).toBe(200);
  return r.body.data as Move[];
};

describe('a receipt from before the product copy (grn_items.product_id NULL)', () => {
  it('is resolved through its PO line, unfiltered and filtered by item_id', async () => {
    const p = await product(`OLD-${crypto.randomUUID().slice(0, 4)}`);
    const po = await seedQtyPo(pool, f, { lines: [{ qty: 5, price: 1 }] });
    await pool.query('UPDATE po_items SET product_id = $2 WHERE id = $1', [po.items[0], p]);
    const r = await callTool(pool, f, create, grnArgs(po, [[0, 3]]));
    expect(r.isError, r.text).toBe(false);
    // As the receipt wrote it before it copied the product (a live note's items may be updated by a superuser; app_user cannot).
    await pool.query('UPDATE grn_items SET product_id = NULL WHERE grn_id = $1', [r.body.grn_id]);
    for (const query of [{}, { item_id: p }]) {
      const rows = (await report(query)).filter((m) => m.reference === String(r.body.grn_number));
      expect(rows, JSON.stringify(query)).toEqual([expect.objectContaining({ qtyIn: 3, balance: 3 })]);
    }
  });
});

describe('a pre-copy receipt whose PO line names ANOTHER company\'s product', () => {
  it('is not shown, even to a user of both companies (row security admits both): the product must be this company\'s', async () => {
    const theirs = await product(`THEIRS-${crypto.randomUUID().slice(0, 4)}`, other.co);
    const po = await seedQtyPo(pool, f, { lines: [{ qty: 5, price: 1 }] });
    await pool.query('UPDATE po_items SET product_id = $2 WHERE id = $1', [po.items[0], theirs]);
    const r = await callTool(pool, f, create, grnArgs(po, [[0, 3]]));
    expect(r.isError, r.text).toBe(false);
    await pool.query('UPDATE grn_items SET product_id = NULL WHERE grn_id = $1', [r.body.grn_id]);
    await pool.query("INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, 'owner')", [other.co, f.owner]);
    try {
      for (const query of [{}, { item_id: theirs }]) {
        expect((await report(query)).filter((m) => m.reference === String(r.body.grn_number)), JSON.stringify(query)).toEqual([]);
      }
    } finally { await pool.query('DELETE FROM company_users WHERE company_id = $1 AND user_id = $2', [other.co, f.owner]); }
  });
});

describe('the running balance is per product', () => {
  it('10 of A then 2 of B: B is 2, not 12, in the data and the CSV', async () => {
    const tag = crypto.randomUUID().slice(0, 4);
    const a = await product(`A-${tag}`);
    const b = await product(`B-${tag}`);
    const po = await seedQtyPo(pool, f, { lines: [{ qty: 10, price: 1 }, { qty: 2, price: 1 }] });
    await pool.query('UPDATE po_items SET product_id = $2 WHERE id = $1', [po.items[0], a]);
    await pool.query('UPDATE po_items SET product_id = $2 WHERE id = $1', [po.items[1], b]);
    const r = await callTool(pool, f, create, grnArgs(po, [[0, 10], [1, 2]]));
    expect(r.isError, r.text).toBe(false);
    const rows = (await report()).filter((m) => m.reference === String(r.body.grn_number));
    expect(rows.map((m) => [m.itemCode, m.qtyIn, m.balance]).sort()).toEqual([[`A-${tag}`, 10, 10], [`B-${tag}`, 2, 2]]);
    // An empty item_id (the page's "all items") is no filter, not a 400 (review of c2110f585e, L1).
    expect((await report({ item_id: '' })).filter((m) => m.reference === String(r.body.grn_number))).toHaveLength(2);
    const csv = await callRoute(itemMovementRoute as never, f, f.owner, '/api/accounting/reports/item-movement', undefined,
      { method: 'GET', query: { from: '2026-06-01', to: '2026-06-30', format: 'csv' } });
    const text = String((csv as unknown as { body: unknown }).body ?? '');
    const line = text.split('\n').find((l) => l.includes(`B-${tag}`));
    expect(line, text.slice(0, 400)).toBeDefined();
    expect(line!.split(',').at(-1)).toBe('2');
  });
});

describe('a PO line naming a catalogue item only (Codex gate at 4840b1a6, major)', () => {
  it('is shown under the item, unfiltered and by item_id, and keeps its own balance beside a product line', async () => {
    const tag = crypto.randomUUID().slice(0, 4);
    const prod = await product(`P-${tag}`);
    const cat = await item(`I-${tag}`);
    const po = await seedQtyPo(pool, f, { lines: [{ qty: 5, price: 1 }, { qty: 5, price: 1 }] });
    await pool.query('UPDATE po_items SET product_id = $2 WHERE id = $1', [po.items[0], prod]);
    await pool.query('UPDATE po_items SET item_id = $2, product_id = NULL WHERE id = $1', [po.items[1], cat]);
    const r = await callTool(pool, f, create, grnArgs(po, [[0, 4], [1, 2]]));
    expect(r.isError, r.text).toBe(false);
    const mine = (rows: Move[]) => rows.filter((m) => m.reference === String(r.body.grn_number))
      .map((m) => [m.kind, m.itemCode, m.itemName, m.qtyIn, m.balance]).sort();
    expect(mine(await report())).toEqual([['item', `I-${tag}`, `Catalogue I-${tag}`, 2, 2], ['product', `P-${tag}`, `Item P-${tag}`, 4, 4]]);
    expect(mine(await report({ item_id: cat }))).toEqual([['item', `I-${tag}`, `Catalogue I-${tag}`, 2, 2]]);
    expect(mine(await report({ item_id: prod }))).toEqual([['product', `P-${tag}`, `Item P-${tag}`, 4, 4]]);
    // The CSV says which catalogue each row is from.
    const csv = await callRoute(itemMovementRoute as never, f, f.owner, '/api/accounting/reports/item-movement', undefined,
      { method: 'GET', query: { from: '2026-06-01', to: '2026-06-30', format: 'csv' } });
    const text = String((csv as unknown as { body: unknown }).body ?? '');
    expect(text.split('\n')[0]).toContain('Catalogue');
    expect(text.split('\n').find((l) => l.includes(`I-${tag}`))).toContain(',item,');
  });

  it('a line naming ANOTHER company\'s item is not shown, even to a user of both companies', async () => {
    const id = crypto.randomUUID();
    items.push(id);
    await pool.query('INSERT INTO items (id, company_id, code, description) VALUES ($1, $2, $3, $4)', [id, other.co, `X-${id.slice(0, 4)}`, 'Theirs']);
    const po = await seedQtyPo(pool, f, { lines: [{ qty: 5, price: 1 }] });
    // 1005's po_items_item_company refuses this row; forged with it off (one transaction) to prove the report's own check.
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query('ALTER TABLE po_items DISABLE TRIGGER po_items_item_company');
      await c.query('UPDATE po_items SET item_id = $2, product_id = NULL WHERE id = $1', [po.items[0], id]);
      await c.query('ALTER TABLE po_items ENABLE TRIGGER po_items_item_company');
      await c.query('COMMIT');
    } catch (err) { await c.query('ROLLBACK'); throw err; } finally { c.release(); }
    const r = await callTool(pool, f, create, grnArgs(po, [[0, 1]]));
    expect(r.isError, r.text).toBe(false);
    await pool.query("INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, 'owner')", [other.co, f.owner]);
    try {
      for (const query of [{}, { item_id: id }]) {
        expect((await report(query)).filter((m) => m.reference === String(r.body.grn_number)), JSON.stringify(query)).toEqual([]);
      }
    } finally { await pool.query('DELETE FROM company_users WHERE company_id = $1 AND user_id = $2', [other.co, f.owner]); }
  });

  it('a line naming both a product and an untracked item is keyed by the product', async () => {
    const tag = crypto.randomUUID().slice(0, 4);
    const prod = await product(`PB-${tag}`);
    const cat = await item(`IB-${tag}`);
    const po = await seedQtyPo(pool, f, { lines: [{ qty: 5, price: 1 }] });
    await pool.query('UPDATE po_items SET product_id = $2, item_id = $3 WHERE id = $1', [po.items[0], prod, cat]);
    const r = await callTool(pool, f, create, grnArgs(po, [[0, 1]]));
    expect(r.isError, r.text).toBe(false);
    const rows = (await report()).filter((m) => m.reference === String(r.body.grn_number));
    expect(rows.map((m) => [m.kind, m.itemCode])).toEqual([['product', `PB-${tag}`]]);
  });

  it('a line naming both a product and a TRACKED item is keyed by the item, which holds the stock: the last balance is its quantity on hand', async () => {
    const tag = crypto.randomUUID().slice(0, 4);
    const prod = await product(`PT-${tag}`);
    const cat = await item(`IT-${tag}`);
    await pool.query('UPDATE items SET inventory_tracked = true WHERE id = $1', [cat]);
    const po = await seedQtyPo(pool, f, { lines: [{ qty: 9, price: 1 }, { qty: 9, price: 1 }, { qty: 9, price: 1 }] });
    await pool.query('UPDATE po_items SET product_id = $2, item_id = $3 WHERE id = $1', [po.items[0], prod, cat]);
    await pool.query('UPDATE po_items SET item_id = $2 WHERE id = $1', [po.items[1], cat]); // the same item, named alone
    await pool.query('UPDATE po_items SET product_id = $2 WHERE id = $1', [po.items[2], prod]); // the product, named alone
    for (const lines of [[[0, 6], [1, 1.5]], [[0, 2], [2, 4]]] as Array<Array<[number, number]>>) {
      const r = await callTool(pool, f, create, grnArgs(po, lines));
      expect(r.isError, r.text).toBe(false);
    }
    const onHand = (await pool.query('SELECT trim_scale(current_qty)::text AS q FROM items WHERE id = $1', [cat])).rows[0].q;
    expect(onHand).toBe('9.5');
    const mine = (rows: Move[]) => rows.filter((m) => m.itemCode.endsWith(`T-${tag}`)).map((m) => [m.kind, m.itemCode, m.qtyIn]).sort();
    const [ofItem, ofProduct] = [await report({ item_id: cat }), await report({ item_id: prod })];
    expect(mine(ofItem)).toEqual([['item', `IT-${tag}`, 1.5], ['item', `IT-${tag}`, 2], ['item', `IT-${tag}`, 6]]);
    expect(mine(ofProduct)).toEqual([['product', `PT-${tag}`, 4]]);
    expect([ofItem.at(-1)!.balance, ofProduct.at(-1)!.balance]).toEqual([Number(onHand), 4]);
    expect(ofItem.at(-1)!.itemName).toBe(`Catalogue IT-${tag}`);
    expect(mine(await report())).toEqual([...mine(ofItem), ...mine(ofProduct)]);
    const csv = await callRoute(itemMovementRoute as never, f, f.owner, '/api/accounting/reports/item-movement', undefined,
      { method: 'GET', query: { from: '2026-06-01', to: '2026-06-30', format: 'csv', item_id: cat } });
    const csvRows = String((csv as unknown as { body: unknown }).body ?? '').split('\n').slice(1).map((l) => l.split(','));
    expect(csvRows.map((c) => [c[3], c[4]!.replaceAll('"', ''), Number(c.at(-1))])).toEqual(ofItem.map((m) => ['item', `IT-${tag}`, m.balance]));
  });
});

describe('the running balance is NUMERIC (Codex gate at 4840b1a6, nit 1)', () => {
  it('0.1 then 0.2 is 0.3, in the data and the CSV', async () => {
    const tag = crypto.randomUUID().slice(0, 4);
    const prod = await product(`D-${tag}`);
    const po = await seedQtyPo(pool, f, { lines: [{ qty: 1, price: 1 }] });
    await pool.query('UPDATE po_items SET product_id = $2 WHERE id = $1', [po.items[0], prod]);
    for (const q of [0.1, 0.2]) expect((await callTool(pool, f, create, grnArgs(po, [[0, q]]))).isError).toBe(false);
    const rows = (await report({ item_id: prod }));
    expect(rows.map((m) => m.balance)).toEqual([0.1, 0.3]);
    const csv = await callRoute(itemMovementRoute as never, f, f.owner, '/api/accounting/reports/item-movement', undefined,
      { method: 'GET', query: { from: '2026-06-01', to: '2026-06-30', format: 'csv', item_id: prod } });
    const lines = String((csv as unknown as { body: unknown }).body ?? '').split('\n').slice(1);
    expect(lines.map((l) => l.split(',').at(-1))).toEqual(['0.1', '0.3']);
  });
});
