/**
 * The purchases-by-item report (pages/api/accounting/reports/purchases-by-item.ts; issue #1709 gap 3), real PostgreSQL, as app_user
 * through the real route. It used to join stock_items, a catalogue no PO line names, so it returned nothing.
 *   - a line counts under its product, else under its catalogue item; one naming both counts under the product;
 *   - a line that names neither (or only another company's) is in one "not linked" row, so the total is not short;
 *   - another company's PO is not counted, even for a user of both companies;
 *   - only approved / partially_received / received / closed orders count;
 *   - a closed order counts in full, even with nothing received;
 *   - the cost is the line total: after discount, before VAT;
 *   - the category is the product's / item's category name (else products.category), never another company's;
 *   - both date bounds are inclusive; the CSV carries the same figures, summed exactly.
 * Each case has its own month. Fixture route: isaflow_schema_fixture (assertDisposable). Never skips.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { callRoute, dropBillFixture, seedBillFixture, type BillFixture } from './helpers/budgetBillFixture';
import { seedQtyPo } from './helpers/grnHarness';
import route from '../../pages/api/accounting/reports/purchases-by-item';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
let f: BillFixture;
let other: BillFixture;
const products: string[] = [];
const items: string[] = [];
const productCategories: string[] = [];
const itemCategories: string[] = [];

beforeAll(async () => {
  f = await seedBillFixture(pool, 'purchases-by-item');
  other = await seedBillFixture(pool, 'purchases-by-item-other');
  // The owner belongs to both companies, so row security alone would admit the other company's rows.
  await pool.query("INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, 'owner')", [other.co, f.owner]);
}, 60_000);
afterAll(async () => {
  try {
    await pool.query('UPDATE po_items SET product_id = NULL WHERE product_id = ANY($1::UUID[])', [products]);
    await pool.query('UPDATE po_items SET item_id = NULL WHERE item_id = ANY($1::UUID[])', [items]);
    await pool.query('DELETE FROM products WHERE id = ANY($1::UUID[])', [products]);
    await pool.query('DELETE FROM items WHERE id = ANY($1::UUID[])', [items]);
    await pool.query('DELETE FROM product_categories WHERE id = ANY($1::UUID[])', [productCategories]);
    await pool.query('DELETE FROM item_categories WHERE id = ANY($1::UUID[])', [itemCategories]);
    await dropBillFixture(pool, f);
    await dropBillFixture(pool, other);
  } finally { await pool.end(); }
}, 60_000);

const tag = () => crypto.randomUUID().slice(0, 6);
const product = async (code: string, co = f.co) => {
  const id = crypto.randomUUID();
  products.push(id);
  await pool.query('INSERT INTO products (id, company_id, code, name) VALUES ($1, $2, $3, $4)', [id, co, code, `Product ${code}`]);
  return id;
};
const item = async (code: string, co = f.co) => {
  const id = crypto.randomUUID();
  items.push(id);
  await pool.query('INSERT INTO items (id, company_id, code, description) VALUES ($1, $2, $3, $4)', [id, co, code, `Catalogue ${code}`]);
  return id;
};
type Line = { qty: number; price: number; product?: string; item?: string };
const po = async (date: string, lines: Line[], opts: { status?: string; co?: BillFixture } = {}) => {
  const co = opts.co ?? f;
  const made = await seedQtyPo(pool, co, { status: opts.status, lines });
  await pool.query('UPDATE purchase_orders SET order_date = $2 WHERE id = $1', [made.po, date]);
  for (const [i, l] of lines.entries()) {
    if (!l.product && !l.item) continue;
    await pool.query('UPDATE po_items SET product_id = $2, item_id = $3 WHERE id = $1', [made.items[i], l.product ?? null, l.item ?? null]);
  }
  return made;
};
type Row = { id: string; kind: string; itemCode: string; name: string; category: string; poCount: number; qtyOrdered: number; totalCost: number; avgCost: number };
const get = (query: Record<string, string>) =>
  callRoute(route as never, f, f.owner, '/api/accounting/reports/purchases-by-item', undefined, { method: 'GET', query });
const report = async (from: string, to: string) => {
  const r = await get({ from, to });
  expect(r.statusCode, JSON.stringify(r.body)).toBe(200);
  return r.body.data as Row[];
};
const brief = (rows: Row[]) => rows.map((r) => [r.kind, r.itemCode, r.poCount, r.qtyOrdered, r.totalCost]);

describe('what a line is counted under', () => {
  it('product, catalogue item, both (the product), neither (one row, last)', async () => {
    const t = tag();
    const p = await product(`P-${t}`);
    const i = await item(`I-${t}`);
    const both = await item(`B-${t}`);
    await po('2026-01-05', [{ qty: 2, price: 100, product: p }, { qty: 3, price: 10, item: i }, { qty: 1, price: 5, product: p, item: both }]);
    await po('2026-01-06', [{ qty: 4, price: 100, product: p }, { qty: 1, price: 900 }, { qty: 2, price: 1 }]);
    const rows = await report('2026-01-01', '2026-01-31');
    expect(brief(rows)).toEqual([['product', `P-${t}`, 2, 7, 605], ['item', `I-${t}`, 1, 3, 30], ['unlinked', '', 1, 3, 902]]);
    expect(rows[0]).toMatchObject({ id: p, name: `Product P-${t}`, avgCost: 605 / 7 });
    expect(rows[1]).toMatchObject({ id: i, name: `Catalogue I-${t}` });
    expect(rows[2]).toMatchObject({ id: 'unlinked', name: 'Not linked to a product or item (2 lines)', avgCost: 0 });
  });
});

describe('another company', () => {
  it('its PO is not counted, and a line naming its product or item is not named', async () => {
    const t = tag();
    const theirProduct = await product(`TP-${t}`, other.co);
    const theirItem = await item(`TI-${t}`, other.co);
    const mine = await item(`M-${t}`);
    await po('2026-02-05', [{ qty: 9, price: 9, product: theirProduct }, { qty: 9, price: 9, item: theirItem }], { co: other });
    // A PO of theirs naming MY item: only the PO's company keeps it out. 1005's trigger refuses the row, so it is forged.
    const forged = await po('2026-02-06', [{ qty: 50, price: 50 }], { co: other });
    const own = await po('2026-02-07', [{ qty: 1, price: 7, product: theirProduct }, { qty: 1, price: 8 }]);
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query('ALTER TABLE po_items DISABLE TRIGGER po_items_item_company');
      await c.query('UPDATE po_items SET item_id = $2 WHERE id = $1', [forged.items[0], mine]);
      await c.query('UPDATE po_items SET item_id = $2 WHERE id = $1', [own.items[1], theirItem]);
      await c.query('ALTER TABLE po_items ENABLE TRIGGER po_items_item_company');
      await c.query('COMMIT');
    } catch (err) { await c.query('ROLLBACK'); throw err; } finally { c.release(); }
    const rows = await report('2026-02-01', '2026-02-28');
    expect(brief(rows)).toEqual([['unlinked', '', 1, 2, 15]]);
    expect(JSON.stringify(rows)).not.toContain(`TI-${t}`);
    expect(JSON.stringify(rows)).not.toContain(`TP-${t}`);
  });
});

describe('which orders are purchases', () => {
  it('approved, partially received, received and closed count; draft, submitted and cancelled do not', async () => {
    const i = await item(`S-${tag()}`);
    const statuses = { approved: 1, partially_received: 2, received: 4, closed: 8, draft: 16, submitted: 32, cancelled: 64 };
    for (const [status, qty] of Object.entries(statuses)) await po('2026-03-10', [{ qty, price: 1, item: i }], { status });
    const rows = await report('2026-03-01', '2026-03-31');
    expect(rows.map((r) => [r.poCount, r.qtyOrdered, r.totalCost])).toEqual([[4, 15, 15]]);
  });
});

describe('a closed order', () => {
  it('counts at its full ordered quantity with nothing received', async () => {
    const i = await item(`C-${tag()}`);
    const made = await po('2026-06-10', [{ qty: 6, price: 2, item: i }], { status: 'closed' });
    const received = await pool.query('SELECT quantity_received::float AS q FROM po_items WHERE id = $1', [made.items[0]]);
    expect(received.rows[0].q).toBe(0);
    expect((await report('2026-06-01', '2026-06-30')).map((r) => [r.poCount, r.qtyOrdered, r.totalCost])).toEqual([[1, 6, 12]]);
  });
});

describe('the amount', () => {
  it('is the line total: after discount, before VAT', async () => {
    const i = await item(`V-${tag()}`);
    const made = await po('2026-04-10', [{ qty: 3, price: 10, item: i }]);
    await pool.query('UPDATE po_items SET line_total = 27, tax_rate = 15, tax_amount = 4.05 WHERE id = $1', [made.items[0]]);
    expect((await report('2026-04-01', '2026-04-30')).map((r) => [r.qtyOrdered, r.totalCost, r.avgCost])).toEqual([[3, 27, 9]]);
  });
});

describe('category', () => {
  const productCategory = async (name: string, co: string) => {
    const id = crypto.randomUUID();
    productCategories.push(id);
    await pool.query('INSERT INTO product_categories (id, company_id, name, code) VALUES ($1, $2, $3, $4)', [id, co, name, `CODE-${tag()}`]);
    return id;
  };
  const itemCategory = async (name: string, co: string) => {
    const id = crypto.randomUUID();
    itemCategories.push(id);
    await pool.query('INSERT INTO item_categories (id, company_id, name) VALUES ($1, $2, $3)', [id, co, name]);
    return id;
  };
  const categorised = async (table: 'products' | 'items', id: string, category: string | null, text?: string) => {
    await pool.query(`UPDATE ${table} SET category_id = $2 WHERE id = $1`, [id, category]);
    if (text) await pool.query('UPDATE products SET category = $2 WHERE id = $1', [id, text]);
    return id;
  };

  it('names the category, falls back to products.category, and never shows another company\'s', async () => {
    const t = tag();
    const named = await categorised('products', await product(`CN-${t}`), await productCategory(`Cables ${t}`, f.co), 'old-code');
    const plain = await categorised('products', await product(`CP-${t}`), null, 'Loose text');
    const foreign = await categorised('products', await product(`CF-${t}`), await productCategory(`Their products ${t}`, other.co), 'Own text');
    const mine = await categorised('items', await item(`CI-${t}`), await itemCategory(`Fittings ${t}`, f.co));
    const theirs = await categorised('items', await item(`CX-${t}`), await itemCategory(`Their items ${t}`, other.co));
    await po('2026-07-05', [{ qty: 1, price: 5, product: named }, { qty: 1, price: 4, product: plain }, { qty: 1, price: 3, product: foreign },
      { qty: 1, price: 2, item: mine }, { qty: 1, price: 1, item: theirs }]);
    expect((await report('2026-07-01', '2026-07-31')).map((r) => [r.itemCode, r.category])).toEqual([
      [`CN-${t}`, `Cables ${t}`], [`CP-${t}`, 'Loose text'], [`CF-${t}`, 'Own text'], [`CI-${t}`, `Fittings ${t}`], [`CX-${t}`, ''],
    ]);
  });
});

describe('date bounds and CSV', () => {
  it('includes both ends and nothing outside; the CSV sums exactly and says the catalogue', async () => {
    const t = tag();
    const p = await product(`D-${t}`);
    for (const [date, price] of [['2026-08-31', 1000], ['2026-09-01', 0.1], ['2026-09-30', 0.2], ['2026-10-01', 1000]] as const) {
      await po(date, [{ qty: 1, price, product: p }]);
    }
    await po('2026-09-15', [{ qty: 1, price: 3 }]);
    expect(brief(await report('2026-09-01', '2026-09-30'))).toEqual([['product', `D-${t}`, 2, 2, 0.3], ['unlinked', '', 1, 1, 3]]);
    const csv = await get({ from: '2026-09-01', to: '2026-09-30', format: 'csv' });
    expect(String((csv as unknown as { body: unknown }).body).split('\n')).toEqual([
      'Catalogue,Item Code,Name,Category,PO Count,Qty Ordered,Total Cost,Avg Cost',
      `product,"D-${t}","Product D-${t}","",2,2,0.30,0.15`,
      ',"","Not linked to a product or item (1 line)","",1,1,3.00,',
    ]);
  });
});
