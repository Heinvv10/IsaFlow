/**
 * The stock ledger's rules in the service and in the database (Phase C1 slice 1, migration 1070; docs/design/items-inventory-po-mcp.md
 * rules 1-3, 7-9), real PostgreSQL, as app_user: never negative on the day or later, one line one movement, tenant isolation, append-only
 * rows, no cost. What the item master may no longer do: stock-ledger-item-master.int.test.ts. Fixture route: isaflow_schema_fixture (assertDisposable). Never skips.
 */
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool, type PoolClient } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { dropBillFixture, openRequest, seedBillFixture, type BillFixture } from './helpers/budgetBillFixture';
import { dropGrnExtras, dropMaintExtras } from './helpers/grnHarness';
import { outcome } from './helpers/lockWait';
import { dropStock, move, movementsOf, moves, onHand, seedStockItem, seedWarehouse } from './helpers/stockWorld';
import { prepareStock, prepareStockReversal, writeStock } from '@/modules/accounting/services/items/stockLedgerService';

assertDisposable();
const MIGRATION = readFileSync('scripts/migrations/sql/1070_stock_ledger_item_rows.sql', 'utf8');
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 10 });
let f: BillFixture;
let g: BillFixture;
let item: string;
let wh: string;

beforeAll(async () => {
  f = await seedBillFixture(pool, 'stock-guards');
  g = await seedBillFixture(pool, 'stock-guards-other');
  wh = await seedWarehouse(pool, f.co, 'GUARD', { isDefault: true });
}, 60_000);
beforeEach(async () => { item = await seedStockItem(pool, f); });
afterAll(async () => {
  try {
    for (const x of [f, g]) { await dropGrnExtras(pool, x); await dropStock(pool, x); await dropMaintExtras(pool, x); await dropBillFixture(pool, x); }
  } finally { await pool.end(); }
}, 60_000);

const inn = (quantity: number | string, movementDate: string, extra = {}) => ({ itemId: item, movementType: 'grn', quantity, movementDate, ...extra });
const out = (quantity: number | string, movementDate: string, extra = {}) => ({ itemId: item, movementType: 'issue', quantity, movementDate, ...extra });

/** One statement as app_user of `fx`, rolled back; its SQLSTATE[:constraint] or 'ok'. */
async function asApp(fx: BillFixture, fn: (c: PoolClient) => Promise<unknown>): Promise<string> {
  const req = await openRequest(pool, fx, fx.owner);
  try { return await outcome(fn(req.client)); } finally { await req.rollback(); }
}
const ROW = { company_id: () => f.co, item_id: () => item, warehouse_id: () => wh, movement_type: () => 'grn', quantity: () => '1', movement_date: () => '2026-06-01', unit_cost: () => null, total_cost: () => null, reference_type: () => 'test_document', reference_id: () => crypto.randomUUID(), source_line_id: () => crypto.randomUUID() } as Record<string, () => unknown>;
const insertRow = (c: Pick<PoolClient, 'query'>, over: Record<string, unknown> = {}) => {
  const row: Record<string, unknown> = { ...Object.fromEntries(Object.entries(ROW).map(([k, v]) => [k, v()])), ...over };
  const cols = Object.keys(row);
  return c.query(`INSERT INTO stock_movements (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`, Object.values(row));
};

describe('never below zero (rule 7)', () => {
  it('a back-dated issue is refused when a LATER day would go negative, though its own day has enough', async () => {
    await move(pool, f, [inn(10, '2026-06-01')]);
    await move(pool, f, [out(8, '2026-06-20')]);
    await expect(move(pool, f, [out(3, '2026-06-10')])).rejects.toMatchObject({
      refusal: 'insufficient_stock', shortfalls: [{ itemId: item, warehouseId: wh, date: '2026-06-20', balance: '-1' }],
    });
    await move(pool, f, [out(2, '2026-06-10')]);
    expect(await onHand(pool, item)).toBe('0');
  });

  it('an issue before the stock arrived is refused though today has enough; receipts and issues of one day net', async () => {
    await move(pool, f, [inn(5, '2026-06-10')]);
    await expect(move(pool, f, [out(1, '2026-06-09')])).rejects.toMatchObject({ shortfalls: [{ date: '2026-06-09' }] });
    await move(pool, f, [out(5, '2026-06-10')]);
    await expect(move(pool, f, [out('0.0001', '2026-06-11')])).rejects.toMatchObject({ refusal: 'insufficient_stock' });
  });

  it('is judged per warehouse, over every line of the call together, to four exact decimals', async () => {
    const site = await seedWarehouse(pool, f.co, `S-${item.slice(0, 6)}`);
    await move(pool, f, [inn('0.1', '2026-06-01'), inn('0.2', '2026-06-01'), inn(5, '2026-06-01', { warehouseId: site })]);
    await expect(move(pool, f, [out('0.2', '2026-06-02'), out('0.1001', '2026-06-02')])).rejects.toMatchObject({ shortfalls: [{ warehouseId: wh, balance: '-0.0001' }] });
    await move(pool, f, [out('0.2', '2026-06-02'), out('0.1', '2026-06-02')]);
    expect(await onHand(pool, item)).toBe('5');
    // What arrives in one warehouse in the same call does not cover what leaves another.
    await expect(move(pool, f, [inn(3, '2026-06-02', { warehouseId: site }), out(1, '2026-06-02')])).rejects.toMatchObject({ shortfalls: [{ warehouseId: wh, balance: '-1' }] });
  });

  it('a legacy product row that also names the item is not part of its stock', async () => {
    const product = String((await pool.query("INSERT INTO products (company_id, code, name) VALUES ($1, $2, 'p') RETURNING id", [f.co, `L-${item.slice(0, 6)}`])).rows[0].id);
    try {
      await pool.query("INSERT INTO stock_movements (company_id, product_id, item_id, warehouse_id, movement_type, quantity, movement_date) VALUES ($1, $2, $3, $4, 'purchase', 50, '2026-06-01')", [f.co, product, item, wh]);
      await expect(move(pool, f, [out(1, '2026-06-02')])).rejects.toMatchObject({ shortfalls: [{ balance: '-1' }] });
      await move(pool, f, [inn(2, '2026-06-01')]);
      expect(await onHand(pool, item)).toBe('2');
    } finally {
      await pool.query('DELETE FROM stock_movements WHERE product_id = $1', [product]);
      await pool.query('DELETE FROM products WHERE id = $1', [product]);
    }
  });

  it('a future date is refused; an untracked item writes nothing', async () => {
    await expect(move(pool, f, [inn(1, '2999-01-01')])).rejects.toMatchObject({ refusal: 'future_stock_date' });
    const plain = await seedStockItem(pool, f, false);
    await move(pool, f, [inn(1, '2026-06-01', { itemId: plain })]);
    expect(await movementsOf(pool, plain)).toEqual([]);
  });
});

describe('one source line, one movement', () => {
  it('a retry of the same line is refused by the index and writes no duplicate; the same reversal twice writes one', async () => {
    const sourceLineId = crypto.randomUUID();
    await move(pool, f, [inn(4, '2026-06-01', { sourceLineId })]);
    await expect(move(pool, f, [inn(4, '2026-06-01', { sourceLineId })])).rejects.toMatchObject({ code: '23505', constraint: 'stock_movements_source_line_key' });
    expect(await onHand(pool, item)).toBe('4');
    const doc = (await movementsOf(pool, item))[0]!.reference_id;
    const undo = async () => {
      const req = await openRequest(pool, f, f.owner);
      const n = await req.run(async () => {
        const p = await prepareStockReversal(f.co, { type: 'test_document', id: doc });
        if (p) await writeStock(p, { type: 'test_document', id: doc }, f.owner);
        return p?.movements.length ?? 0;
      });
      await req.commit();
      return n;
    };
    expect([await undo(), await undo()]).toEqual([1, 0]);
    expect(await movementsOf(pool, item)).toHaveLength(2);
    expect(await onHand(pool, item)).toBe('0');
  });
});

describe('the database refuses, as app_user', () => {
  it('another company\'s item or warehouse, a warehouse with no company, another company\'s row', async () => {
    const foreignItem = await seedStockItem(pool, g);
    const foreignWh = await seedWarehouse(pool, g.co, `F-${item.slice(0, 6)}`);
    const noCompany = await seedWarehouse(pool, null, `N-${item.slice(0, 6)}`);
    try {
      expect(await asApp(f, (c) => insertRow(c))).toBe('ok');
      expect(await asApp(f, (c) => insertRow(c, { item_id: foreignItem }))).toBe('23503:stock_movements_company_item_fkey');
      expect(await asApp(f, (c) => insertRow(c, { warehouse_id: foreignWh }))).toBe('23503:stock_movements_company_warehouse_fkey');
      expect(await asApp(f, (c) => insertRow(c, { warehouse_id: noCompany }))).toBe('23503:stock_movements_company_warehouse_fkey');
      expect(await asApp(f, (c) => insertRow(c, { company_id: g.co, item_id: foreignItem, warehouse_id: foreignWh }))).toBe('42501');
      const req = await openRequest(pool, f, f.owner);
      try {
        const seen = (await req.client.query('SELECT DISTINCT company_id FROM warehouses')).rows;
        expect(seen).toEqual([{ company_id: f.co }]);
        expect(await req.run(() => prepareStock(f.co, moves([{ ...inn(1, '2026-06-01'), itemId: foreignItem }])))).toBeNull();
      } finally { await req.rollback(); }
    } finally { await pool.query('DELETE FROM warehouses WHERE id = $1', [noCompany]); }
  });

  it('an item row without its company, date or warehouse, with a cost, a non-positive or NaN quantity, no source line, or a type the ledger does not write; a row naming nothing', async () => {
    const bad: Array<Record<string, unknown>> = [{ movement_date: null }, { warehouse_id: null }, { unit_cost: 0 }, { total_cost: 0 }, { quantity: '0' }, { quantity: '-1' }, { quantity: 'NaN' }, { source_line_id: null },
      ...['count', 'purchase', 'sale', 'return_in', 'return_out', 'write_off'].map((movement_type) => ({ movement_type }))];
    for (const over of bad) expect(await asApp(f, (c) => insertRow(c, over)), JSON.stringify(over)).toBe('23514:stock_movements_item_row');
    // The company-filling trigger finds no product: company_id stays NULL and the row is refused, for the owner too.
    expect(await outcome(insertRow(pool, { company_id: null }))).toBe('23514:stock_movements_item_row');
    expect(await outcome(insertRow(pool, { item_id: null }))).toBe('23514:stock_movements_product_or_item');
  });

  it('a reversal that is not of its own original: another item, quantity or company, itself, or none', async () => {
    await move(pool, f, [inn(5, '2026-06-01')]);
    const original = (await pool.query('SELECT id FROM stock_movements WHERE item_id = $1', [item])).rows[0].id;
    const other = await seedStockItem(pool, f);
    const rev = { movement_type: 'grn_reversal', quantity: '5', reverses_movement_id: original };
    expect(await asApp(f, (c) => insertRow(c, rev))).toBe('ok');
    expect(await asApp(f, (c) => insertRow(c, { ...rev, quantity: '4' }))).toBe('23503:stock_movements_reversal_fkey');
    expect(await asApp(f, (c) => insertRow(c, { ...rev, item_id: other }))).toBe('23503:stock_movements_reversal_fkey');
    expect(await asApp(f, (c) => insertRow(c, { ...rev, reverses_movement_id: null }))).toBe('23514:stock_movements_reversal_shape');
    const self = crypto.randomUUID();
    expect(await asApp(f, (c) => insertRow(c, { ...rev, id: self, reverses_movement_id: self }))).toBe('23514:stock_movements_reversal_shape');
    const [gi, gw] = [await seedStockItem(pool, g), await seedWarehouse(pool, g.co, `R-${item.slice(0, 6)}`)];
    expect(await asApp(g, (c) => insertRow(c, { ...rev, company_id: g.co, item_id: gi, warehouse_id: gw }))).toBe('23503:stock_movements_reversal_fkey');
  });

  it('changing or deleting an item row; a legacy product row keeps only its item link writable', async () => {
    await move(pool, f, [inn(5, '2026-06-01')]);
    const other = await seedStockItem(pool, f);
    expect(await asApp(f, (c) => c.query('UPDATE stock_movements SET quantity = 6 WHERE item_id = $1', [item]))).toBe('42501');
    expect(await asApp(f, (c) => c.query('UPDATE stock_movements SET item_id = $2 WHERE item_id = $1', [item, other]))).toBe('23514:stock_movements_item_rows_append_only');
    expect(await asApp(f, (c) => c.query('DELETE FROM stock_movements WHERE item_id = $1', [item]))).toBe('42501');
    // Not even the owner updates one: no role is exempt.
    expect(await outcome(pool.query('UPDATE stock_movements SET quantity = 6 WHERE item_id = $1', [item]))).toBe('23514:stock_movements_item_rows_append_only');
    for (const role of ['app_service', 'platform_admin']) {
      const p = (await pool.query("SELECT has_table_privilege($1, 'stock_movements', 'DELETE') AS d, has_table_privilege($1, 'stock_movements', 'UPDATE') AS u", [role])).rows[0];
      expect(p, role).toEqual({ d: false, u: false });
    }
    expect((await pool.query('SELECT * FROM public.app_service_policy_drift()')).rows).toEqual([]);
  });
});

describe('migration 1070', () => {
  /** The migration again, over `before`, in a transaction that is rolled back; `after` reads the result. */
  const again = async (before: (c: PoolClient) => Promise<unknown>, after: (c: PoolClient) => Promise<unknown>) => {
    const c = await pool.connect();
    try { await c.query('BEGIN'); await before(c); await after(c); } finally { await c.query('ROLLBACK'); c.release(); }
  };
  const notValidated = async (c: PoolClient) =>
    (await c.query("SELECT conname FROM pg_constraint WHERE conrelid = 'stock_movements'::regclass AND NOT convalidated")).rows;

  it('is idempotent on a database with item rows', async () => {
    await move(pool, f, [inn(5, '2026-06-01')]);
    await again((c) => c.query(MIGRATION), async (c) => expect(await notValidated(c)).toEqual([]));
  });

  it('stops when a company has two default warehouses: it does not choose one', async () => {
    await again(async (c) => {
      await c.query('DROP INDEX warehouses_company_default_key');
      await c.query("INSERT INTO warehouses (company_id, code, name, is_default) VALUES ($1, 'SECOND', 'second', true)", [f.co]);
      await c.query('SAVEPOINT s');
    }, async (c) => {
      await expect(c.query(MIGRATION)).rejects.toThrow('1070: 1 company(ies) have more than one default warehouse, so nothing was changed');
      await c.query('ROLLBACK TO SAVEPOINT s');
      expect((await c.query('SELECT count(*)::int AS n FROM warehouses WHERE company_id = $1 AND is_default', [f.co])).rows).toEqual([{ n: 2 }]);
    });
  });

  it('carries on over an old product row in a warehouse that is not the company\'s, says so, and changes neither the row nor a typed quantity', async () => {
    const notices: string[] = [];
    await again(async (c) => {
      c.on('notice', (n) => { notices.push(String(n.message)); });
      await c.query('ALTER TABLE stock_movements DROP CONSTRAINT stock_movements_company_warehouse_fkey');
      await c.query('ALTER TABLE items DISABLE TRIGGER items_current_qty_is_stock');
      await c.query('UPDATE items SET current_qty = 25 WHERE id = $1', [item]);
      const seeded = (await c.query("INSERT INTO warehouses (code, name) VALUES ($1, 'no company') RETURNING id", [`SEED-${item.slice(0, 6)}`])).rows[0].id;
      const product = (await c.query("INSERT INTO products (company_id, code, name) VALUES ($1, $2, 'p') RETURNING id", [f.co, `P-${item.slice(0, 6)}`])).rows[0].id;
      const row = (await c.query("INSERT INTO stock_movements (company_id, product_id, warehouse_id, movement_type, quantity) VALUES ($1, $2, $3, 'purchase', 2) RETURNING id", [f.co, product, seeded])).rows[0].id;
      const read = async () => (await c.query('SELECT to_jsonb(sm) AS row, (SELECT current_qty FROM items WHERE id = $2) AS qty FROM stock_movements sm WHERE id = $1', [row, item])).rows;
      const before = await read();
      await c.query(MIGRATION);
      expect(await read()).toEqual(before);
      expect(Number(before[0].qty)).toBe(25);
    }, async (c) => {
      expect(await notValidated(c)).toEqual([{ conname: 'stock_movements_company_warehouse_fkey' }]);
      expect(notices.join()).toContain("naming a warehouse that is not the company's");
      c.removeAllListeners('notice');
    });
  });

  /** `held` runs in a transaction that has written a movement, while the migration is trying to start. */
  const besideAWriter = async (budget: string, held: (h: PoolClient, migrating: Promise<unknown>) => Promise<void>) => {
    expect(MIGRATION).toContain("interval '10 seconds'");
    const h = await pool.connect();
    try {
      await h.query('BEGIN');
      await insertRow(h);
      await again(async () => undefined, async (c) => {
        const migrating = c.query(MIGRATION.replace("interval '10 seconds'", `interval '${budget}'`)).then(() => 'done', (e: { code: string; message: string }) => `${e.code} ${e.message}`);
        await held(h, migrating);
      });
    } finally { await h.query('ROLLBACK'); h.release(); }
  };

  it('gives up when the tables stay in use, and says that nothing was changed', async () => {
    await besideAWriter('200 milliseconds', async (_h, migrating) => {
      expect(await migrating).toMatch(/^55P03 1070: .* stayed in use, so nothing was changed/);
    });
  });

  it('holds no lock while it waits: the writer it waits for, and everybody else, carries on', async () => {
    await besideAWriter('10 seconds', async (h, migrating) => {
      await new Promise((r) => { setTimeout(r, 300); });
      await h.query("SET LOCAL lock_timeout = '500ms'");
      await h.query('LOCK TABLE warehouses, items IN ROW EXCLUSIVE MODE'); // what a stock write takes after stock_movements
      await pool.query("BEGIN; SET LOCAL lock_timeout = '500ms'; SELECT count(*) FROM stock_movements; COMMIT");
      await h.query('ROLLBACK');
      expect(await migrating).toBe('done');
    });
  });

  it('aborts when the owner of goods_received_note_cancel does not bypass row security', async () => {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query('ALTER ROLE migration_admin NOBYPASSRLS');
      await expect(c.query(MIGRATION)).rejects.toThrow('migration_admin owns goods_received_note_cancel but does not bypass row security');
    } finally { await c.query('ROLLBACK'); c.release(); }
  });

  it('leaves the previous release writing: a product row with the column defaults, and its item link re-pointed', async () => {
    const product = String((await pool.query("INSERT INTO products (company_id, code, name) VALUES ($1, $2, 'p') RETURNING id", [f.co, `P-${item.slice(0, 6)}`])).rows[0].id);
    try {
      const req = await openRequest(pool, f, f.owner);
      try {
        const row = (await req.client.query("INSERT INTO stock_movements (company_id, product_id, item_id, movement_type, quantity) VALUES ($1, $2, $3, 'purchase', 2) RETURNING id, unit_cost", [f.co, product, item])).rows[0];
        expect(row.unit_cost).toBe('0.00');
        const other = (await req.client.query("INSERT INTO items (company_id, code, description) VALUES ($1, $2, 'x') RETURNING id", [f.co, `X-${item.slice(0, 6)}`])).rows[0].id;
        expect((await req.client.query('UPDATE stock_movements SET item_id = $2 WHERE id = $1', [row.id, other])).rowCount).toBe(1);
      } finally { await req.rollback(); }
    } finally { await pool.query('DELETE FROM products WHERE id = $1', [product]); }
  });
});
