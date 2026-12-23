/**
 * Review fixes for Phase A against a real database (migration 1005 as the throwaway cluster applies it):
 *  - a writer that names no company_id still writes a company-scoped stock row (BEFORE INSERT trigger); a product with no
 *    company yields a NULL-company row only for a superuser, and the tenant policy refuses it;
 *  - items.sales_account_id / purchases_account_id are foreign keys (so the account-merge sweep sees them) and are held to the
 *    line guards' account rules; the migration re-applies idempotently and adds a missing FK when the column predates it;
 *  - items_tracked_needs_physical, the UI update path, mergeItems, the soft-delete purge, the demo wipe's stock steps;
 *  - the PO PUT, quote conversion, and item VAT on the lines.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { Pool } from 'pg';
import purchaseOrders from '../../pages/api/accounting/purchase-orders';
import purchaseOrderDetail from '../../pages/api/accounting/purchase-orders/[id]';
import quotesAction from '../../pages/api/accounting/customer-quotes-action';
import quotesRoute from '../../pages/api/accounting/customer-quotes';
import invoiceDetail from '../../pages/api/accounting/customer-invoices-detail';
import itemsRoute from '../../pages/api/accounting/items';
import { restoreTriggerModes, userTriggerModes } from './helpers/triggerModes';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { as, cleanupWorld, itemsWorld, type ItemsWorld } from './helpers/itemsWorld';
import { callRoute } from './helpers/onboardingSetupFixture';
import { inAppUserTx } from './helpers/appUserTx';
import { text } from './helpers/mcpBudgetFixture';
import { mergeEntities } from '../../src/modules/accounting/services/core/duplicateMergeService';
import { purgeExpiredDeletes } from '../../src/modules/accounting/services/core/softDeleteService';
import { findConfigurationReferences } from '../../src/modules/accounting/services/gl/accountMergeReferences';
import { als } from '../../src/lib/als';
import { getStockValuation } from '../../src/modules/accounting/services/items/stockValuationService';
import { WIPE_STEPS, deleteSql } from '../../scripts/lib/demoReseed/wipePlan';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 });

let w: ItemsWorld;
let A: ReturnType<typeof as>;
let payable: string;
let itemId: string;
const MIGRATION = readFileSync('scripts/migrations/sql/1005_items_canonical_model.sql', 'utf8');
const idOf = async (code: string, side = A) => String(((await side.ok('get_item', { code })).item as { id: string }).id);
const upsert = async (rows: Array<Record<string, unknown>>) => A.ok('bulk_upsert_items', { items: rows });
let orphanSeq = 0;
/** A product with no company, made by the test that needs it (cleaned in afterAll by its IR- code). */
const makeOrphan = async (): Promise<string> =>
  String((await pool.query(`INSERT INTO products (company_id, code, name) VALUES (NULL, $1, 'orphan') RETURNING id`, [`IR-ORPHAN-${++orphanSeq}`])).rows[0].id);

beforeAll(async () => {
  w = await itemsWorld(pool);
  A = as(pool, w.a);
  payable = String((await pool.query(
    `INSERT INTO gl_accounts (company_id, account_code, account_name, account_type, account_subtype, normal_balance)
     VALUES ($1, 'IA-2000', 'IA Trade Payables', 'liability', 'payable', 'credit') RETURNING id`, [w.a.u.homeCompanyId])).rows[0].id);
  await upsert([{ code: 'R-1', description: 'Review item', sales_account_id: w.a.revenue, purchases_account_id: w.a.expense }]);
  itemId = await idOf('R-1');
}, 120000);
afterAll(async () => {
  try {
    await pool.query('DELETE FROM stock_levels WHERE company_id = $1 OR product_id IN (SELECT id FROM products WHERE company_id IS NULL)', [w.a.u.homeCompanyId]);
    await pool.query('DELETE FROM stock_movements WHERE company_id = $1 OR product_id IN (SELECT id FROM products WHERE company_id IS NULL)', [w.a.u.homeCompanyId]);
    await pool.query('DELETE FROM warehouses WHERE company_id = $1', [w.a.u.homeCompanyId]);
    await pool.query('DELETE FROM products WHERE company_id IS NULL AND code LIKE $1', ['IR-%']);
    await cleanupWorld(pool, w);
    await pool.query('DELETE FROM gl_accounts WHERE id = $1', [payable]);
  } finally {
    await pool.end();
  }
}, 120000);

const asAppUser = async <T>(company: string, user: string, fn: (q: (s: string, p?: unknown[]) => Promise<{ rows: any[] }>) => Promise<T>): Promise<T> => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE app_user');
    await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: user, role: 'authenticated', company_id: company })]);
    await client.query(`SELECT set_config('app.current_company_id', $1, true)`, [company]);
    return await fn((s, p) => client.query(s, p));
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
};

describe('stock rows: the company_id trigger (urgent fix)', () => {
  it('a writer that names no company_id gets its product\'s company (movements and levels)', async () => {
    const product = String((await pool.query(`INSERT INTO products (company_id, code, name) VALUES ($1, 'IR-P1', 'IR-P1') RETURNING id`, [w.a.u.homeCompanyId])).rows[0].id);
    const wh = String((await pool.query(`INSERT INTO warehouses (company_id, name, code) VALUES ($1, 'IR store', 'IR-W1') RETURNING id`, [w.a.u.homeCompanyId])).rows[0].id);
    const sm = await pool.query(`INSERT INTO stock_movements (product_id, movement_type, quantity) VALUES ($1, 'purchase', 3) RETURNING company_id`, [product]);
    const sl = await pool.query('INSERT INTO stock_levels (product_id, warehouse_id, quantity) VALUES ($1, $2, 3) RETURNING company_id', [product, wh]);
    expect(sm.rows[0].company_id).toBe(w.a.u.homeCompanyId);
    expect(sl.rows[0].company_id).toBe(w.a.u.homeCompanyId);
  });

  it('a product with no company gives a NULL-company row to a superuser (master\'s orphan tests), and the tenant policy refuses it', async () => {
    const orphan = await makeOrphan();
    const row = await pool.query(`INSERT INTO stock_movements (product_id, movement_type, quantity) VALUES ($1, 'purchase', 1) RETURNING company_id`, [orphan]);
    expect(row.rows[0].company_id).toBeNull();
    await expect(asAppUser(w.a.u.homeCompanyId, w.a.u.userId, (q) => q(`INSERT INTO stock_movements (product_id, movement_type, quantity) VALUES ($1, 'purchase', 1)`, [orphan]))).rejects.toThrow(/row-level security/);
  });

  it('another company\'s product is invisible to the trigger under a tenant session, so the row is refused', async () => {
    const bProduct = String((await pool.query(`INSERT INTO products (company_id, code, name) VALUES ($1, 'IR-PB', 'IR-PB') RETURNING id`, [w.b.u.homeCompanyId])).rows[0].id);
    await expect(asAppUser(w.a.u.homeCompanyId, w.a.u.userId, (q) => q(`INSERT INTO stock_movements (product_id, movement_type, quantity) VALUES ($1, 'purchase', 1)`, [bProduct]))).rejects.toThrow(/row-level security/);
    await pool.query('DELETE FROM products WHERE id = $1', [bProduct]);
  });

  it('the trigger is SECURITY INVOKER (no definer-registry entry needed)', async () => {
    const r = await pool.query(`SELECT prosecdef FROM pg_proc WHERE proname = 'stock_row_fill_company'`);
    expect(r.rows).toEqual([{ prosecdef: false }]);
  });
});

describe('items: a tracked item is physical, accounts are foreign keys held to the line guards', () => {
  it('items_tracked_needs_physical refuses a tracked service in SQL; the UI update turns a tracked item into an untracked service', async () => {
    await expect(pool.query(`INSERT INTO items (company_id, code, description, item_type, inventory_tracked) VALUES ($1, 'IR-BAD', 'x', 'service', true)`, [w.a.u.homeCompanyId]))
      .rejects.toThrow(/items_tracked_needs_physical/);
    await upsert([{ code: 'R-TRK', description: 'tracked', inventory_tracked: true }]);
    const id = await idOf('R-TRK');
    const r = await callRoute(itemsRoute, w.a.u, { id, item_type: 'service' }, '/api/accounting/items', 'PUT');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect((await pool.query('SELECT item_type, inventory_tracked FROM items WHERE id = $1', [id])).rows[0]).toEqual({ item_type: 'service', inventory_tracked: false });
  });

  it('refuses a purchases default a bill line would refuse (AP control) and a sales default that is not revenue', async () => {
    const r = await A.run('bulk_upsert_items', { items: [
      { code: 'R-A1', description: 'x', purchases_account_id: payable },
      { code: 'R-A2', description: 'x', sales_account_id: w.a.expense },
      { code: 'R-A3', description: 'x', sales_account_id: w.a.revenue, purchases_account_id: w.a.expense },
    ] });
    const refusals = JSON.parse(text(r)).refusals as Array<{ index: number; code: string; reason: string }>;
    expect(refusals.map((x) => `${x.index}:${x.code}`)).toEqual(['0:account_not_allowed', '1:account_not_allowed']);
    expect(refusals[0]!.reason).toMatch(/^purchases_account_id: A bill line cannot be coded to IA-2000/);
    expect(refusals[1]!.reason).toMatch(/^sales_account_id: An invoice line cannot be coded to IA-5000/);
  });

  it('an upper-case id is the same id: created once, then unchanged (never "updated" forever)', async () => {
    const cat = await A.ok('upsert_item_category', { name: 'Upper', code: 'upper' });
    const row = { code: 'R-UP', description: 'u', category_id: String(cat.id).toUpperCase(), sales_account_id: w.a.revenue.toUpperCase(), purchases_account_id: w.a.expense.toUpperCase() };
    expect((await upsert([row])).counts).toMatchObject({ created: 1 });
    expect((await upsert([row])).counts).toMatchObject({ unchanged: 1, updated: 0 });
    const got = await A.ok('get_item', { item_id: (await idOf('R-UP')).toUpperCase() });
    expect((got.item as { code: string }).code).toBe('R-UP');
  });

  it('the database refuses to delete an account an item names, and the merge sweep leaves items to the repoint (accountMergeDocumentRows)', async () => {
    await expect(pool.query('DELETE FROM gl_accounts WHERE id = $1', [w.a.revenue])).rejects.toThrow(/items_sales_account_id_fkey|foreign key/);
    const refs = await findConfigurationReferences(w.a.u.homeCompanyId, w.a.revenue);
    expect(refs.map((r) => r.table)).not.toContain('items');
    const purchases = await findConfigurationReferences(w.a.u.homeCompanyId, w.a.expense);
    expect(purchases.map((r) => `${r.table}.${r.column}`)).not.toContain('items.purchases_account_id');
  });
});

describe('migration 1005 re-applies and repairs', () => {
  const inTx = async (fn: (q: (s: string, p?: unknown[]) => Promise<{ rows: any[] }>) => Promise<void>) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await fn((s, p) => client.query(s, p));
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  };
  const fk = async (q: (s: string, p?: unknown[]) => Promise<{ rows: any[] }>, table: string) => (await q(
    `SELECT convalidated FROM pg_constraint WHERE conrelid = $1::regclass AND contype = 'f' AND confrelid = 'items'::regclass`, [table])).rows;

  it('runs a second time with no error', async () => {
    await inTx(async (q) => { await q(MIGRATION); });
  });

  it('adds the FK when the column already exists without one, and validates it when no row is orphaned', async () => {
    await inTx(async (q) => {
      await q('ALTER TABLE customer_invoice_items DROP CONSTRAINT customer_invoice_items_item_id_fkey');
      expect(await fk(q, 'customer_invoice_items')).toEqual([]);
      await q(MIGRATION);
      expect(await fk(q, 'customer_invoice_items')).toEqual([{ convalidated: true }]);
    });
  });

  it('leaves the FK NOT VALID (and says so) when an existing row names no item', async () => {
    const inv = String((await A.ok('create_draft_invoice', { customer_id: w.a.customer, items: [{ description: 'orphan', unit_price: 1 }] })).id);
    await inTx(async (q) => {
      await q('ALTER TABLE customer_invoice_items DROP CONSTRAINT customer_invoice_items_item_id_fkey');
      await q('DROP TRIGGER customer_invoice_items_item_company ON customer_invoice_items'); // the migration re-creates it
      await q('UPDATE customer_invoice_items SET item_id = gen_random_uuid() WHERE invoice_id = $1', [inv]);
      await q(MIGRATION);
      expect(await fk(q, 'customer_invoice_items')).toEqual([{ convalidated: false }]);
    });
  });

  it('stops, naming the column, when item_id exists with another type', async () => {
    await inTx(async (q) => {
      await q('ALTER TABLE po_items DROP CONSTRAINT po_items_item_id_fkey');
      await q('DROP TRIGGER po_items_item_company ON po_items');
      await q('ALTER TABLE po_items ALTER COLUMN item_id TYPE TEXT');
      await expect(q(MIGRATION)).rejects.toThrow(/po_items\.item_id is text \(expected uuid\)/);
    });
  });
});

/** An item merge in a request transaction, as app_user; `role` null stays the owner, who alone sees a movement of no company. */
const mergeItem = async (primary: string, duplicate: string, role: 'app_user' | null = 'app_user') => {
  const [company, user] = [w.a.u.homeCompanyId, w.a.u.userId];
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (role) await client.query('SET LOCAL ROLE app_user');
    await client.query(`SELECT set_config('request.jwt.claims', $1, true), set_config('app.current_company_id', $2, true)`, [JSON.stringify({ sub: user }), company]);
    const result = await als.run({ client, userId: user, companyId: company, claims: { sub: user } } as never, () => mergeEntities(company, 'item', primary, duplicate, user, (async () => undefined) as never));
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
};

describe('merge and purge', () => {
  it('mergeItems repoints item_id on every line table and on stock movements, scoped to the company', async () => {
    await upsert([{ code: 'M-P', description: 'primary' }, { code: 'M-D', description: 'duplicate' }]);
    const [p, d] = [await idOf('M-P'), await idOf('M-D')];
    const inv = String((await A.ok('create_draft_invoice', { customer_id: w.a.customer, items: [{ description: 'l', unit_price: 1, item_id: d }] })).id);
    const bill = String((await A.ok('create_supplier_invoice', { supplier_id: w.a.supplier, invoice_number: 'MERGE-1', invoice_date: '2026-11-10', lines: [{ description: 'l', quantity: 1, unit_price: 1, item_id: d }] })).id);
    const quote = String((await A.ok('create_draft_quote', { customer_name: 'M', items: [{ description: 'l', unit_price: 1, item_id: d }] }) as { id: string }).id);
    const po = await callRoute(purchaseOrders, w.a.u, { supplierId: w.a.supplier, items: [{ description: 'l', quantity: 1, unitPrice: 1, taxRate: 15, itemId: d }] }, '/api/accounting/purchase-orders');
    const poId = String((po.body.data as { id: string }).id);
    const product = String((await pool.query(`INSERT INTO products (company_id, code, name) VALUES ($1, 'IR-MP', 'IR-MP') RETURNING id`, [w.a.u.homeCompanyId])).rows[0].id);
    await pool.query(`INSERT INTO stock_movements (product_id, item_id, movement_type, quantity) VALUES ($1, $2, 'purchase', 1)`, [product, d]);

    const result = await mergeItem(p, d);
    expect(result.reassignedTransactions).toBe(5);
    for (const [table, fkCol, id] of [['customer_invoice_items', 'invoice_id', inv], ['supplier_invoice_items', 'supplier_invoice_id', bill],
      ['customer_quote_lines', 'quote_id', quote], ['po_items', 'purchase_order_id', poId]] as const) {
      expect((await pool.query(`SELECT item_id FROM ${table} WHERE ${fkCol} = $1`, [id])).rows, table).toEqual([{ item_id: p }]);
    }
    expect((await pool.query('SELECT item_id FROM stock_movements WHERE product_id = $1', [product])).rows).toEqual([{ item_id: p }]);
    expect((await pool.query('SELECT deleted_at FROM items WHERE id = $1', [d])).rows[0].deleted_at).not.toBeNull();
  });

  it('mergeItems also repoints a legacy NULL-company stock movement that names the duplicate, so the duplicate can then be purged', async () => {
    await upsert([{ code: 'M-P2', description: 'primary' }, { code: 'M-D2', description: 'duplicate' }]);
    const [p, d] = [await idOf('M-P2'), await idOf('M-D2')];
    const orphan = await makeOrphan();
    const row = String((await pool.query(
      `INSERT INTO stock_movements (product_id, item_id, movement_type, quantity) VALUES ($1, $2, 'purchase', 1) RETURNING id`, [orphan, d])).rows[0].id);
    expect((await pool.query('SELECT company_id FROM stock_movements WHERE id = $1', [row])).rows[0].company_id).toBeNull();

    const result = await mergeItem(p, d, null);
    expect(result.reassignedTransactions).toBe(1);
    expect((await pool.query('SELECT item_id FROM stock_movements WHERE id = $1', [row])).rows).toEqual([{ item_id: p }]);

    await pool.query(`UPDATE items SET deleted_at = NOW() - INTERVAL '1 hour' WHERE id = $1`, [d]);
    await purgeExpiredDeletes(w.a.u.homeCompanyId);
    expect((await pool.query('SELECT 1 FROM items WHERE id = $1', [d])).rowCount).toBe(0);
  });

  it('the purge skips a deleted item a line still names, and removes one nothing names (it no longer fails the purge)', async () => {
    await upsert([{ code: 'P-USED', description: 'used' }, { code: 'P-FREE', description: 'free' }]);
    const [used, free] = [await idOf('P-USED'), await idOf('P-FREE')];
    await A.ok('create_draft_quote', { customer_name: 'P', items: [{ description: 'l', unit_price: 1, item_id: used }] });
    await pool.query(`UPDATE items SET deleted_at = NOW() - INTERVAL '1 hour' WHERE id = ANY($1)`, [[used, free]]);
    await purgeExpiredDeletes(w.a.u.homeCompanyId);
    const left = (await pool.query('SELECT id FROM items WHERE id = ANY($1)', [[used, free]])).rows.map((r) => r.id);
    expect(left).toEqual([used]);
  });
});

describe('purge as app_user: a hidden reference does not fail the purge (L2)', () => {
  it('RLS hides a NULL-company movement naming a deleted item from the purge probe; the DELETE hits the FK, that item is skipped and logged, the others are purged', async () => {
    await upsert([{ code: 'P-HID', description: 'hidden ref' }, { code: 'P-OK', description: 'free' }]);
    const [hidden, free] = [await idOf('P-HID'), await idOf('P-OK')];
    const orphan = await makeOrphan();
    await pool.query(`INSERT INTO stock_movements (product_id, item_id, movement_type, quantity) VALUES ($1, $2, 'purchase', 1)`, [orphan, hidden]);
    await pool.query(`UPDATE items SET deleted_at = NOW() - INTERVAL '1 hour' WHERE id = ANY($1)`, [[hidden, free]]);
    const fx = { pool, userId: w.a.u.userId, companyId: w.a.u.homeCompanyId } as never;
    const purged = await inAppUserTx(fx, () => purgeExpiredDeletes(w.a.u.homeCompanyId));
    expect(purged).toBeGreaterThanOrEqual(1);
    const left = (await pool.query('SELECT id FROM items WHERE id = ANY($1)', [[hidden, free]])).rows.map((r) => r.id);
    expect(left).toEqual([hidden]);
  });
});

describe('demo wipe: stock steps', () => {
  it('a NULL-company movement and level tied to the company\'s warehouse are removed by the stock steps, so the warehouses delete is not blocked', async () => {
    const wh = String((await pool.query(`INSERT INTO warehouses (company_id, name, code) VALUES ($1, 'IR wipe', 'IR-W2') RETURNING id`, [w.a.u.homeCompanyId])).rows[0].id);
    const orphan = await makeOrphan();
    await pool.query(`INSERT INTO stock_movements (product_id, warehouse_id, movement_type, quantity) VALUES ($1, $2, 'purchase', 1)`, [orphan, wh]);
    await pool.query('INSERT INTO stock_levels (product_id, warehouse_id, quantity) VALUES ($1, $2, 1)', [orphan, wh]);
    await expect(pool.query('DELETE FROM warehouses WHERE id = $1', [wh])).rejects.toThrow(/foreign key/);
    for (const t of ['stock_levels', 'stock_movements']) await pool.query(deleteSql(WIPE_STEPS.find((s) => s.table === t)!), [w.a.u.homeCompanyId]);
    await pool.query('DELETE FROM warehouses WHERE id = $1', [wh]);
    expect((await pool.query('SELECT 1 FROM warehouses WHERE id = $1', [wh])).rowCount).toBe(0);
  });
});

describe('purchase order PUT and GET', () => {
  const url = (id: string) => `/api/accounting/purchase-orders/${id}`;
  const putPo = (id: string, items: Array<Record<string, unknown>>, user = w.a.u) => callRoute(purchaseOrderDetail, user, { items }, url(id), 'PUT', { id });
  const row = { description: 'po line', quantity: 2, unit_price: 10, tax_rate: 15 };
  let poId: string;
  let inactive: string;
  let foreign: string;
  const linesOf = async () => (await pool.query('SELECT item_id, gl_account_id, tax_rate FROM po_items WHERE purchase_order_id = $1 ORDER BY sort_order', [poId])).rows;

  beforeAll(async () => {
    const po = await callRoute(purchaseOrders, w.a.u, { supplierId: w.a.supplier, items: [{ description: 'seed', quantity: 1, unitPrice: 1, taxRate: 15 }] }, '/api/accounting/purchase-orders');
    poId = String((po.body.data as { id: string }).id);
    await upsert([{ code: 'PO-OFF', description: 'off', purchases_account_id: w.a.expense }]);
    inactive = await idOf('PO-OFF');
    await A.ok('deactivate_item', { item_id: inactive });
    foreign = String(((await as(pool, w.b).ok('bulk_upsert_items', { items: [{ code: 'PO-B', description: 'b' }] })).rows as Array<{ id: string }>)[0]!.id);
  });

  it('a NEW item is stored and defaults the purchases account; a re-sent line without item_id keeps it, even after the item is deactivated; null clears', async () => {
    expect((await putPo(poId, [{ ...row, item_id: itemId }])).status).toBe(200);
    expect(await linesOf()).toEqual([{ item_id: itemId, gl_account_id: w.a.expense, tax_rate: '15.00' }]);
    await A.ok('deactivate_item', { item_id: itemId });
    expect((await putPo(poId, [{ ...row, gl_account_id: w.a.expense }])).status).toBe(200);
    expect((await linesOf())[0]).toMatchObject({ item_id: itemId });
    expect((await putPo(poId, [{ ...row, gl_account_id: w.a.expense, item_id: null }])).status).toBe(200);
    expect((await linesOf())[0]).toMatchObject({ item_id: null });
    await A.ok('update_item', { item_id: itemId, is_active: true });
  });

  it('answers 400 for an inactive or another company\'s item and changes nothing; GET returns item_id', async () => {
    await putPo(poId, [{ ...row, item_id: itemId }]);
    for (const item_id of [inactive, foreign]) {
      const r = await putPo(poId, [{ ...row, item_id }]);
      expect(r.status).toBe(400);
      expect(JSON.stringify(r.body)).toMatch(/item_id is (an inactive item|not an item of your company)/);
    }
    expect((await linesOf())[0]).toMatchObject({ item_id: itemId });
    const got = await callRoute(purchaseOrderDetail, w.a.u, {}, url(poId), 'GET', { id: poId });
    expect(got.status).toBe(200);
    expect(JSON.stringify(got.body)).toContain(itemId);
  });

  it('a defaulted account a bill line would refuse (AP control) is refused on POST and PUT, naming the line', async () => {
    await upsert([{ code: 'PO-AP', description: 'ap default' }]);
    const apItem = await idOf('PO-AP');
    await pool.query('UPDATE items SET purchases_account_id = $2 WHERE id = $1', [apItem, payable]); // as the UI could have stored it
    const post = await callRoute(purchaseOrders, w.a.u, { supplierId: w.a.supplier, items: [{ description: 'x', quantity: 1, unitPrice: 1, taxRate: 15, itemId: apItem }] }, '/api/accounting/purchase-orders');
    expect(post.status).toBe(400);
    expect(JSON.stringify(post.body)).toMatch(/items\[0\]\.item_id: the item's purchases account is not acceptable on a purchase order line/);
    const put = await putPo(poId, [{ ...row, item_id: apItem }]);
    expect(put.status).toBe(400);
    expect((await linesOf())[0]).toMatchObject({ item_id: itemId });
  });
});

describe('quote to invoice conversion', () => {
  const convert = (id: string) => callRoute(quotesAction, w.a.u, { id, action: 'convert' }, '/api/accounting/customer-quotes-action');
  const accept = (id: string) => callRoute(quotesAction, w.a.u, { id, action: 'accept' }, '/api/accounting/customer-quotes-action');

  it('copies the line\'s item_id (the VALUE) onto the invoice line', async () => {
    const quote = String((await A.ok('create_draft_quote', { customer_name: 'C', customer_id: w.a.customer, items: [{ description: 'conv', unit_price: 7, item_id: itemId }] }) as { id: string }).id);
    expect((await accept(quote)).status).toBe(200);
    const r = await convert(quote);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const invoiceId = String((r.body.data as { invoiceId: string }).invoiceId);
    const lines = (await pool.query('SELECT item_id, gl_account_id FROM customer_invoice_items WHERE invoice_id = $1', [invoiceId])).rows;
    expect(lines).toEqual([{ item_id: itemId, gl_account_id: w.a.revenue }]);
  });

  it('refuses the conversion (400, nothing created) when the item was deactivated since the quote was written', async () => {
    await upsert([{ code: 'CV-OFF', description: 'soon off', sales_account_id: w.a.revenue }]);
    const off = await idOf('CV-OFF');
    const quote = String((await A.ok('create_draft_quote', { customer_name: 'C2', customer_id: w.a.customer, items: [{ description: 'conv', unit_price: 7, item_id: off }] }) as { id: string }).id);
    await accept(quote);
    await A.ok('deactivate_item', { item_id: off });
    const r = await convert(quote);
    expect(r.status).toBe(400);
    expect(JSON.stringify(r.body)).toMatch(/quote line 1\.item_id is an inactive item/);
    expect((await pool.query('SELECT status FROM customer_quotes WHERE id = $1', [quote])).rows[0].status).toBe('accepted');
  });
});

describe('item VAT on the lines', () => {
  let zero: string;
  let exempt: string;
  let standard: string;
  beforeAll(async () => {
    await upsert([
      { code: 'V-ZERO', description: 'zero', vat_on_purchases: 'zero', vat_on_sales: 'zero', purchases_account_id: w.a.expense, sales_account_id: w.a.revenue },
      { code: 'V-EX', description: 'exempt', vat_on_purchases: 'exempt', vat_on_sales: 'exempt' },
      { code: 'V-STD', description: 'std', vat_on_purchases: 'standard', vat_on_sales: 'standard' },
    ]);
    [zero, exempt, standard] = [await idOf('V-ZERO'), await idOf('V-EX'), await idOf('V-STD')];
  });
  const billLines = async (id: string) => (await pool.query('SELECT tax_rate, vat_classification, tax_amount FROM supplier_invoice_items WHERE supplier_invoice_id = $1 ORDER BY created_at', [id])).rows;

  it('a bill line with an item and no rate takes the item\'s purchases VAT; an explicit rate (line or invoice) wins', async () => {
    const lines = [{ description: 'z', quantity: 1, unit_price: 100, item_id: zero }, { description: 'e', quantity: 1, unit_price: 100, item_id: exempt },
      { description: 's', quantity: 1, unit_price: 100, item_id: standard }, { description: 'x', quantity: 1, unit_price: 100, item_id: zero, tax_rate: 15 }];
    const bill = await A.ok('create_supplier_invoice', { supplier_id: w.a.supplier, invoice_number: 'VAT-1', invoice_date: '2026-11-10', lines });
    expect(await billLines(String(bill.id))).toEqual([
      { tax_rate: '0.00', vat_classification: 'zero_rated', tax_amount: '0.00' }, { tax_rate: '0.00', vat_classification: 'exempt', tax_amount: '0.00' },
      { tax_rate: '15.00', vat_classification: 'standard', tax_amount: '15.00' }, { tax_rate: '15.00', vat_classification: 'standard', tax_amount: '15.00' },
    ]);
    const explicitHeader = await A.ok('create_supplier_invoice', { supplier_id: w.a.supplier, invoice_number: 'VAT-2', invoice_date: '2026-11-10', tax_rate: 15, lines: [lines[0]] });
    expect((await billLines(String(explicitHeader.id)))[0]).toMatchObject({ tax_rate: '15.00' });
  });

  it('a draft edit gives a NEW item line the item\'s rate; PO POST and quote lines too', async () => {
    const bill = String((await A.ok('create_supplier_invoice', { supplier_id: w.a.supplier, invoice_number: 'VAT-3', invoice_date: '2026-11-10', lines: [{ description: 'p', quantity: 1, unit_price: 10 }] })).id);
    await A.ok('update_supplier_invoice', { invoice_id: bill, lines: [{ description: 'z', quantity: 1, unit_price: 100, item_id: zero }] });
    expect((await billLines(bill))[0]).toMatchObject({ tax_rate: '0.00', vat_classification: 'zero_rated' });

    const po = await callRoute(purchaseOrders, w.a.u, { supplierId: w.a.supplier, items: [{ description: 'z', quantity: 1, unitPrice: 100, itemId: zero }, { description: 's', quantity: 1, unitPrice: 100, itemId: standard }] }, '/api/accounting/purchase-orders');
    const poId = String((po.body.data as { id: string }).id);
    expect((await pool.query('SELECT tax_rate FROM po_items WHERE purchase_order_id = $1 ORDER BY sort_order', [poId])).rows).toEqual([{ tax_rate: '0.00' }, { tax_rate: '15.00' }]);
    expect(Number((po.body.data as { tax_amount: string }).tax_amount)).toBe(15);

    const quote = String((await A.ok('create_draft_quote', { customer_name: 'V', items: [{ description: 'z', unit_price: 100, item_id: zero }, { description: 's', unit_price: 100, item_id: standard }] }) as { id: string }).id);
    expect((await pool.query('SELECT tax_rate FROM customer_quote_lines WHERE quote_id = $1 ORDER BY sort_order', [quote])).rows).toEqual([{ tax_rate: '0.00' }, { tax_rate: '15.00' }]);
  });
});

describe('1005 does not add warehouses.location_type (Phase C1 does, migration 1070)', () => {
  it('the 1005 text does not create it; the column that is there is 1070\'s, checked', async () => {
    expect(MIGRATION).not.toMatch(/location_type/);
    const check = (await pool.query(`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'warehouses_location_type_check'`)).rows;
    expect(check).toEqual([{ def: expect.stringMatching(/warehouse.*site.*vehicle/) }]);
  });
});

describe('an item named by a row belongs to the row\'s company (breaker)', () => {
  let bItem: string;
  beforeAll(async () => {
    bItem = String(((await as(pool, w.b).ok('bulk_upsert_items', { items: [{ code: 'X-B', description: 'b item' }] })).rows as Array<{ id: string }>)[0]!.id);
  });

  it('as app_user, a stock movement in company A that names company B\'s item is refused by the composite FK', async () => {
    const product = String((await pool.query(`INSERT INTO products (company_id, code, name) VALUES ($1, 'IR-XT', 'IR-XT') RETURNING id`, [w.a.u.homeCompanyId])).rows[0].id);
    await expect(asAppUser(w.a.u.homeCompanyId, w.a.u.userId, (q) => q(
      `INSERT INTO stock_movements (company_id, product_id, item_id, movement_type, quantity) VALUES ($1, $2, $3, 'purchase', 1)`, [w.a.u.homeCompanyId, product, bItem],
    ))).rejects.toThrow(/stock_movements_company_item_fkey/);
    await asAppUser(w.a.u.homeCompanyId, w.a.u.userId, (q) => q(
      `INSERT INTO stock_movements (company_id, product_id, item_id, movement_type, quantity) VALUES ($1, $2, $3, 'purchase', 1)`, [w.a.u.homeCompanyId, product, itemId]));
  });

  it('the four line tables refuse another company\'s item on INSERT-time and UPDATE-time alike', async () => {
    const inv = String((await A.ok('create_draft_invoice', { customer_id: w.a.customer, items: [{ description: 'l', unit_price: 1 }] })).id);
    const bill = String((await A.ok('create_supplier_invoice', { supplier_id: w.a.supplier, invoice_number: 'XCO-1', invoice_date: '2026-11-10', lines: [{ description: 'l', quantity: 1, unit_price: 1 }] })).id);
    const quote = String((await A.ok('create_draft_quote', { customer_name: 'X', items: [{ description: 'l', unit_price: 1 }] }) as { id: string }).id);
    const po = await callRoute(purchaseOrders, w.a.u, { supplierId: w.a.supplier, items: [{ description: 'l', quantity: 1, unitPrice: 1, taxRate: 15 }] }, '/api/accounting/purchase-orders');
    const poId = String((po.body.data as { id: string }).id);
    for (const [table, fkCol, id] of [['customer_invoice_items', 'invoice_id', inv], ['supplier_invoice_items', 'supplier_invoice_id', bill],
      ['customer_quote_lines', 'quote_id', quote], ['po_items', 'purchase_order_id', poId]] as const) {
      await expect(pool.query(`UPDATE ${table} SET item_id = $2 WHERE ${fkCol} = $1`, [id, bItem]), table).rejects.toThrow(/not the document's company's/);
      await pool.query(`UPDATE ${table} SET item_id = $2 WHERE ${fkCol} = $1`, [id, itemId]); // its own company's item is fine
      expect((await pool.query(`SELECT item_id FROM ${table} WHERE ${fkCol} = $1`, [id])).rows, table).toEqual([{ item_id: itemId }]);
    }
  });

  it('both guards are SECURITY INVOKER', async () => {
    expect((await pool.query(`SELECT proname, prosecdef FROM pg_proc WHERE proname IN ('line_item_same_company', 'stock_row_fill_company') ORDER BY 1`)).rows)
      .toEqual([{ proname: 'line_item_same_company', prosecdef: false }, { proname: 'stock_row_fill_company', prosecdef: false }]);
  });
});

describe('an empty item_id on the REST draft edits (breaker)', () => {
  it('PO PUT and quote PUT take "" as no item (stored NULL, not a 500); the invoice PUT refuses it (4xx)', async () => {
    const po = await callRoute(purchaseOrders, w.a.u, { supplierId: w.a.supplier, items: [{ description: 'e', quantity: 1, unitPrice: 1, taxRate: 15, itemId }] }, '/api/accounting/purchase-orders');
    const poId = String((po.body.data as { id: string }).id);
    const put = await callRoute(purchaseOrderDetail, w.a.u, { items: [{ description: 'e', quantity: 1, unit_price: 1, tax_rate: 15, item_id: '' }] }, `/api/accounting/purchase-orders/${poId}`, 'PUT', { id: poId });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect((await pool.query('SELECT item_id FROM po_items WHERE purchase_order_id = $1', [poId])).rows).toEqual([{ item_id: null }]);

    const quote = String((await A.ok('create_draft_quote', { customer_name: 'E', items: [{ description: 'e', unit_price: 1, item_id: itemId }] }) as { id: string }).id);
    const qput = await callRoute(quotesRoute, w.a.u, { id: quote, customerName: 'E', lines: [{ description: 'e', quantity: 1, unitPrice: 1, taxRate: 15, itemId: '' }] }, '/api/accounting/customer-quotes', 'PUT');
    expect(qput.status, JSON.stringify(qput.body)).toBe(200);
    expect((await pool.query('SELECT item_id FROM customer_quote_lines WHERE quote_id = $1', [quote])).rows).toEqual([{ item_id: null }]);

    const inv = String((await A.ok('create_draft_invoice', { customer_id: w.a.customer, items: [{ description: 'e', unit_price: 1, item_id: itemId }] })).id);
    const iput = await callRoute(invoiceDetail, w.a.u, { id: inv, items: [{ description: 'e', quantity: 1, unitPrice: 1, itemId: '' }] }, '/api/accounting/customer-invoices-detail', 'PUT');
    expect(iput.status).toBeGreaterThanOrEqual(400);
    expect(iput.status).toBeLessThan(500);
  });
});

describe('round 2 breaker: VAT on resent lines, merged refs, header-FK trigger, stock company, non-string item_id', () => {
  let exemptItem: string;
  beforeAll(async () => {
    await upsert([{ code: 'R2-EX', description: 'exempt', vat_on_purchases: 'exempt', vat_on_sales: 'exempt', purchases_account_id: w.a.expense, sales_account_id: w.a.revenue }]);
    exemptItem = await idOf('R2-EX');
  });

  it('an identical resend of a saved draft keeps an exempt item line at 0 on the PO PUT, the quote edit and the bill edit', async () => {
    const po = await callRoute(purchaseOrders, w.a.u, { supplierId: w.a.supplier, items: [{ description: 'x', quantity: 1, unitPrice: 100, itemId: exemptItem }] }, '/api/accounting/purchase-orders');
    const poId = String((po.body.data as { id: string }).id);
    const put = await callRoute(purchaseOrderDetail, w.a.u, { items: [{ description: 'x', quantity: 1, unit_price: 100 }] }, `/api/accounting/purchase-orders/${poId}`, 'PUT', { id: poId });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect((await pool.query('SELECT item_id, tax_rate FROM po_items WHERE purchase_order_id = $1', [poId])).rows).toEqual([{ item_id: exemptItem, tax_rate: '0.00' }]);

    const quote = String((await A.ok('create_draft_quote', { customer_name: 'R2', items: [{ description: 'x', unit_price: 100, item_id: exemptItem }] }) as { id: string }).id);
    const qput = await callRoute(quotesRoute, w.a.u, { id: quote, customerName: 'R2', lines: [{ description: 'x', quantity: 1, unitPrice: 100 }] }, '/api/accounting/customer-quotes', 'PUT');
    expect(qput.status, JSON.stringify(qput.body)).toBe(200);
    expect((await pool.query('SELECT item_id, tax_rate FROM customer_quote_lines WHERE quote_id = $1', [quote])).rows).toEqual([{ item_id: exemptItem, tax_rate: '0.00' }]);

    // A bill's draft edit already refuses to replace an 'exempt' line (its classification would not survive), so the bill case uses a zero-rated item.
    await upsert([{ code: 'R2-ZR', description: 'zero', vat_on_purchases: 'zero', vat_on_sales: 'zero', purchases_account_id: w.a.expense }]);
    const zeroItem = await idOf('R2-ZR');
    const bill = String((await A.ok('create_supplier_invoice', { supplier_id: w.a.supplier, invoice_number: 'R2-1', invoice_date: '2026-11-10', lines: [{ description: 'x', quantity: 1, unit_price: 100, item_id: zeroItem }] })).id);
    await A.ok('update_supplier_invoice', { invoice_id: bill, lines: [{ description: 'x', quantity: 1, unit_price: 100 }] });
    expect((await pool.query('SELECT item_id, tax_rate, vat_classification FROM supplier_invoice_items WHERE supplier_invoice_id = $1', [bill])).rows)
      .toEqual([{ item_id: zeroItem, tax_rate: '0.00', vat_classification: 'zero_rated' }]);
  });

  it('a bill written with tax_rate 0 stays at 0 when its item lines are sent again, changed, or joined by a new item line, with no rate', async () => {
    await upsert([{ code: 'R2-STD', description: 'std', vat_on_purchases: 'standard', vat_on_sales: 'standard', purchases_account_id: w.a.expense }]);
    const std = await idOf('R2-STD');
    const rows = async (id: string) => (await pool.query('SELECT description, tax_rate, tax_amount FROM supplier_invoice_items WHERE supplier_invoice_id = $1 ORDER BY description', [id])).rows;
    const header = async (id: string) => (await pool.query('SELECT tax_rate, tax_amount FROM supplier_invoices WHERE id = $1', [id])).rows[0];
    const bill = String((await A.ok('create_supplier_invoice', { supplier_id: w.a.supplier, invoice_number: 'R2-NOVAT', invoice_date: '2026-11-10', tax_rate: 0,
      lines: [{ description: 'a', quantity: 1, unit_price: 100, item_id: std }] })).id);
    expect(await rows(bill)).toEqual([{ description: 'a', tax_rate: '0.00', tax_amount: '0.00' }]);
    // the same line again, and a second line naming the item: no rate anywhere in the edit
    await A.ok('update_supplier_invoice', { invoice_id: bill, lines: [{ description: 'a', quantity: 1, unit_price: 100 }, { description: 'b', quantity: 1, unit_price: 50, item_id: std }] });
    expect(await rows(bill)).toEqual([{ description: 'a', tax_rate: '0.00', tax_amount: '0.00' }, { description: 'b', tax_rate: '0.00', tax_amount: '0.00' }]);
    expect(await header(bill)).toEqual({ tax_rate: '0.00', tax_amount: '0.00' });

    // a bill written with NO rate, whose line named 0 itself: the line keeps its own stored rate on a resend
    const own = String((await A.ok('create_supplier_invoice', { supplier_id: w.a.supplier, invoice_number: 'R2-LINE0', invoice_date: '2026-11-10',
      lines: [{ description: 'a', quantity: 1, unit_price: 100, item_id: std, tax_rate: 0 }] })).id);
    await A.ok('update_supplier_invoice', { invoice_id: own, lines: [{ description: 'a', quantity: 1, unit_price: 100 }, { description: 'b', quantity: 1, unit_price: 50 }] });
    expect(await rows(own)).toEqual([{ description: 'a', tax_rate: '0.00', tax_amount: '0.00' }, { description: 'b', tax_rate: '15.00', tax_amount: '7.50' }]);
  });

  it('a resent line with no tax_rate takes the ITEM\'s VAT, not the rate the stored line carried', async () => {
    const po = await callRoute(purchaseOrders, w.a.u, { supplierId: w.a.supplier, items: [{ description: 'k', quantity: 1, unitPrice: 100, taxRate: 15, itemId: exemptItem }] }, '/api/accounting/purchase-orders');
    const poId = String((po.body.data as { id: string }).id);
    expect((await pool.query('SELECT tax_rate FROM po_items WHERE purchase_order_id = $1', [poId])).rows).toEqual([{ tax_rate: '15.00' }]); // explicit rate wins at create
    const put = await callRoute(purchaseOrderDetail, w.a.u, { items: [{ description: 'k', quantity: 1, unit_price: 100 }] }, `/api/accounting/purchase-orders/${poId}`, 'PUT', { id: poId });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect((await pool.query('SELECT item_id, tax_rate FROM po_items WHERE purchase_order_id = $1', [poId])).rows).toEqual([{ item_id: exemptItem, tax_rate: '0.00' }]);
  });

  it('PO PUT answers 400 (not a 500 on the UUID cast) for a non-string item_id', async () => {
    const po = await callRoute(purchaseOrders, w.a.u, { supplierId: w.a.supplier, items: [{ description: 'n', quantity: 1, unitPrice: 1, taxRate: 15 }] }, '/api/accounting/purchase-orders');
    const poId = String((po.body.data as { id: string }).id);
    for (const bad of [123, true, {}]) {
      const r = await callRoute(purchaseOrderDetail, w.a.u, { items: [{ description: 'n', quantity: 1, unit_price: 1, tax_rate: 15, item_id: bad }] }, `/api/accounting/purchase-orders/${poId}`, 'PUT', { id: poId });
      expect(r.status, JSON.stringify(r.body)).toBe(400);
      expect(JSON.stringify(r.body)).toMatch(/item_id must be a UUID/);
    }
  });

  it('a merge gives the duplicate\'s external ref to a primary that has none, so a re-sync of that ref matches the primary', async () => {
    await upsert([{ code: 'R2-P', description: 'primary' }, { code: 'R2-D', description: 'dup', external_system: 'sage', external_ref: 'SAGE-R2-D' }]);
    const [p, d] = [await idOf('R2-P'), await idOf('R2-D')];
    await mergeItem(p, d);
    expect((await pool.query('SELECT external_system, external_ref FROM items WHERE id = $1', [p])).rows).toEqual([{ external_system: 'sage', external_ref: 'SAGE-R2-D' }]);
    expect((await pool.query('SELECT external_ref FROM items WHERE id = $1', [d])).rows).toEqual([{ external_ref: null }]);
    const again = await A.ok('bulk_upsert_items', { items: [{ code: 'R2-P', description: 'primary again', external_system: 'sage', external_ref: 'SAGE-R2-D' }] });
    expect(JSON.stringify(again)).toContain(p);
  });

  it('a primary with its own ref keeps it; the duplicate\'s is cleared and noted, and no longer blocks a new item with that ref', async () => {
    await upsert([{ code: 'R2-P2', description: 'primary', external_system: 'sage', external_ref: 'SAGE-P2' }, { code: 'R2-D2', description: 'dup', external_system: 'sage', external_ref: 'SAGE-D2' }]);
    const [p, d] = [await idOf('R2-P2'), await idOf('R2-D2')];
    await mergeItem(p, d);
    expect((await pool.query('SELECT external_ref FROM items WHERE id = $1', [p])).rows).toEqual([{ external_ref: 'SAGE-P2' }]);
    const dup = (await pool.query('SELECT external_ref, notes FROM items WHERE id = $1', [d])).rows[0];
    expect(dup.external_ref).toBeNull();
    expect(dup.notes).toContain('sage/SAGE-D2');
    await upsert([{ code: 'R2-N', description: 'new', external_system: 'sage', external_ref: 'SAGE-D2' }]);
    expect((await pool.query(`SELECT 1 FROM items WHERE company_id = $1 AND external_ref = 'SAGE-D2' AND deleted_at IS NULL`, [w.a.u.homeCompanyId])).rowCount).toBe(1);
  });

  it('the line triggers also fire on an UPDATE of the header FK column: moving a line under another company\'s document is refused', async () => {
    const bPo = await callRoute(purchaseOrders, w.b.u, { supplierId: w.b.supplier, items: [{ description: 'b', quantity: 1, unitPrice: 1, taxRate: 15 }] }, '/api/accounting/purchase-orders');
    const bPoId = String((bPo.body.data as { id: string }).id);
    const aPo = await callRoute(purchaseOrders, w.a.u, { supplierId: w.a.supplier, items: [{ description: 'a', quantity: 1, unitPrice: 1, taxRate: 15, itemId }] }, '/api/accounting/purchase-orders');
    const aPoId = String((aPo.body.data as { id: string }).id);
    await expect(pool.query('UPDATE po_items SET purchase_order_id = $2 WHERE purchase_order_id = $1', [aPoId, bPoId])).rejects.toThrow(/not the document's company's/);
    expect((await pool.query('SELECT 1 FROM po_items WHERE purchase_order_id = $1', [aPoId])).rowCount).toBe(1);
  });

  it('a company-A stock row naming company B\'s product is refused by the composite FK even as app_user, to whom B\'s product is invisible; also on UPDATE; a NULL company skips it', async () => {
    const bProduct = String((await pool.query(`INSERT INTO products (company_id, code, name) VALUES ($1, 'IR-BP', 'IR-BP') RETURNING id`, [w.b.u.homeCompanyId])).rows[0].id);
    const aProduct = String((await pool.query(`INSERT INTO products (company_id, code, name) VALUES ($1, 'IR-AP', 'IR-AP') RETURNING id`, [w.a.u.homeCompanyId])).rows[0].id);
    const wh = String((await pool.query(`INSERT INTO warehouses (company_id, code, name) VALUES ($1, 'IR-W', 'IR-W') RETURNING id`, [w.a.u.homeCompanyId])).rows[0].id);
    const sess = (sql: string, params: unknown[]) => asAppUser(w.a.u.homeCompanyId, w.a.u.userId, (q) => q(sql, params));
    // as the tenant: the product is not even visible, yet the row is refused for the right reason (the FK, not the visibility)
    expect((await sess('SELECT 1 FROM products WHERE id = $1', [bProduct])).rows).toHaveLength(0);
    await expect(sess(`INSERT INTO stock_movements (company_id, product_id, movement_type, quantity) VALUES ($1, $2, 'purchase', 1)`, [w.a.u.homeCompanyId, bProduct]))
      .rejects.toThrow(/stock_movements_company_product_fkey/);
    await expect(sess(`INSERT INTO stock_levels (company_id, product_id, warehouse_id, quantity) VALUES ($1, $2, $3, 1)`, [w.a.u.homeCompanyId, bProduct, wh]))
      .rejects.toThrow(/stock_levels_company_product_fkey/);
    // and for the owner / superuser alike
    await expect(pool.query(`INSERT INTO stock_movements (company_id, product_id, movement_type, quantity) VALUES ($1, $2, 'purchase', 1)`, [w.a.u.homeCompanyId, bProduct]))
      .rejects.toThrow(/stock_movements_company_product_fkey/);
    // UPDATE of product_id or company_id onto a mismatch is refused too
    const own = String((await pool.query(`INSERT INTO stock_movements (company_id, product_id, movement_type, quantity) VALUES ($1, $2, 'purchase', 1) RETURNING id`, [w.a.u.homeCompanyId, aProduct])).rows[0].id);
    await expect(pool.query('UPDATE stock_movements SET product_id = $2 WHERE id = $1', [own, bProduct])).rejects.toThrow(/stock_movements_company_product_fkey/);
    await expect(pool.query('UPDATE stock_movements SET company_id = $2 WHERE id = $1', [own, w.b.u.homeCompanyId])).rejects.toThrow(/stock_movements_company_product_fkey/);
    // the fill also fires on UPDATE: blanking company_id gets the product's back
    expect((await pool.query('UPDATE stock_movements SET company_id = NULL WHERE id = $1 RETURNING company_id', [own])).rows[0].company_id).toBe(w.a.u.homeCompanyId);
    // its own company's product is fine; the constraints are valid
    await pool.query(`INSERT INTO stock_movements (company_id, product_id, movement_type, quantity) VALUES ($1, $2, 'purchase', 1)`, [w.b.u.homeCompanyId, bProduct]);
    expect((await pool.query(`SELECT conname, convalidated FROM pg_constraint WHERE conname LIKE '%_company_product_fkey' ORDER BY 1`)).rows)
      .toEqual([{ conname: 'stock_levels_company_product_fkey', convalidated: true }, { conname: 'stock_movements_company_product_fkey', convalidated: true }]);
    for (const pid of [aProduct, bProduct]) {
      await pool.query('DELETE FROM stock_movements WHERE product_id = $1', [pid]);
      await pool.query('DELETE FROM products WHERE id = $1', [pid]);
    }
    await pool.query('DELETE FROM warehouses WHERE id = $1', [wh]);
  });

  it('the valuation counts only movements of the product\'s own company (a row written around the constraint by a superuser is left out)', async () => {
    const product = String((await pool.query(`INSERT INTO products (company_id, code, name) VALUES ($1, 'IR-VAL', 'IR-VAL') RETURNING id`, [w.a.u.homeCompanyId])).rows[0].id);
    try {
      await pool.query(`INSERT INTO stock_movements (company_id, product_id, movement_type, quantity, total_cost) VALUES ($1, $2, 'purchase', 3, 30)`, [w.a.u.homeCompanyId, product]);
      const modes = await userTriggerModes(pool, 'stock_movements');
      await pool.query('ALTER TABLE stock_movements DISABLE TRIGGER ALL');
      try {
        await pool.query(`INSERT INTO stock_movements (company_id, product_id, movement_type, quantity, total_cost) VALUES ($1, $2, 'purchase', 5, 50)`, [w.b.u.homeCompanyId, product]);
      } finally {
        await pool.query('ALTER TABLE stock_movements ENABLE TRIGGER ALL'); // the FK triggers; the guards then go back to their own mode
        await restoreTriggerModes(pool, modes);
      }
      const valuation = await getStockValuation(w.a.u.homeCompanyId, '2099-01-01');
      expect(valuation.rows.find((r) => r.code === 'IR-VAL')).toMatchObject({ quantityOnHand: 3, value: 30 });
    } finally {
      // a failed assertion must not leave the mismatched row or the product behind for the next test
      await pool.query('DELETE FROM stock_movements WHERE product_id = $1', [product]);
      await pool.query('DELETE FROM products WHERE id = $1', [product]);
    }
  });
});
