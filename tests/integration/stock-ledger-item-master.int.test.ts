/**
 * What the item master may do to stock (Phase C1 slice 1, migration 1070; docs/design/items-inventory-po-mcp.md rules 1 and 2), real
 * PostgreSQL, as app_user: a tracked item's current_qty is the sum of its movements, tracking stays on once there are any, a merge
 * leaves stock where it is, and no spelling of an item id gets round a guard. Fixture route: isaflow_schema_fixture
 * (assertDisposable). Never skips.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool, type PoolClient } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { callRoute, dropBillFixture, openRequest, seedBillFixture, type BillFixture } from './helpers/budgetBillFixture';
import { callTool, dropGrnExtras, dropMaintExtras } from './helpers/grnHarness';
import { outcome } from './helpers/lockWait';
import { dropStock, move, onHand, seedItemPo, seedStockItem, seedWarehouse } from './helpers/stockWorld';
import { withUserTriggersOff } from './helpers/triggerModes';
import { updateItem } from '@/modules/accounting/services/items/itemService';
import { assertItemMergeKeepsStock } from '@/modules/accounting/services/items/itemStockGuards';
import { mergeEntities } from '@/modules/accounting/services/core/duplicateMergeService';
import { purgeExpiredDeletes } from '@/modules/accounting/services/core/softDeletePurge';
import { REVERSAL_OF } from '@/modules/accounting/services/items/stockLedgerService';
import { INBOUND_MOVEMENT_TYPES, getStockValuation } from '@/modules/accounting/services/items/stockValuationService';
import { WIPE_STEPS, deleteSql } from '../../scripts/lib/demoReseed/wipePlan';
import { updateItemTool } from '@/lib/mcp/tools/itemWriteTools';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- pages/ is outside the src alias
import itemsRoute from '../../pages/api/accounting/items';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- pages/ is outside the src alias
import mergeRoute from '../../pages/api/accounting/duplicates-merge';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 10 });
let f: BillFixture;
let item: string;

beforeAll(async () => {
  f = await seedBillFixture(pool, 'stock-item-master');
  await seedWarehouse(pool, f.co, 'GUARD', { isDefault: true });
}, 60_000);
beforeEach(async () => { item = await seedStockItem(pool, f); });
afterAll(async () => {
  try { await dropGrnExtras(pool, f); await dropStock(pool, f); await dropMaintExtras(pool, f); await dropBillFixture(pool, f); } finally { await pool.end(); }
}, 60_000);

const inn = (quantity: number | string, movementDate: string, extra = {}) => ({ itemId: item, movementType: 'grn', quantity, movementDate, ...extra });
const out = (quantity: number | string, movementDate: string, extra = {}) => ({ itemId: item, movementType: 'issue', quantity, movementDate, ...extra });
const put = (body: Record<string, unknown>) => callRoute(itemsRoute, f, f.owner, '/api/accounting/items', { id: item, ...body }, { method: 'PUT' });

/** One statement as app_user of `fx`, rolled back; its SQLSTATE[:constraint] or 'ok'. */
async function asApp(fx: BillFixture, fn: (c: PoolClient) => Promise<unknown>): Promise<string> {
  const req = await openRequest(pool, fx, fx.owner);
  try { return await outcome(fn(req.client)); } finally { await req.rollback(); }
}

describe('the item master', () => {
  const isTracked = async () => (await pool.query('SELECT inventory_tracked FROM items WHERE id = $1', [item])).rows[0].inventory_tracked;

  it('PUT current_qty is refused for a tracked item, with nothing else of the edit written, and still set on an untracked one', async () => {
    await move(pool, f, [inn(5, '2026-06-01')]);
    const refused = await put({ current_qty: 99, description: 'changed' });
    expect(refused.statusCode).toBe(422);
    expect(JSON.stringify(refused.body)).toContain('cannot be set here');
    expect((await pool.query('SELECT description, trim_scale(current_qty)::text AS q FROM items WHERE id = $1', [item])).rows[0]).toMatchObject({ q: '5', description: expect.not.stringMatching('changed') });
    expect((await put({ description: 'renamed' })).statusCode).toBe(200);
    const plain = await seedStockItem(pool, f, false);
    expect((await put({ id: plain, current_qty: 7 })).statusCode).toBe(200);
    expect(await onHand(pool, plain)).toBe('7');
  });

  it('tracking stays on once there are movements: REST service, MCP update_item, a raw UPDATE; without movements it goes off', async () => {
    await move(pool, f, [inn(5, '2026-06-01')]);
    expect((await put({ item_type: 'service' })).statusCode).toBe(422);
    for (const patch of [{ inventory_tracked: false }, { inventory_tracked: false, item_type: 'service' }]) {
      for (const dry_run of [true, false]) {
        const r = await callTool(pool, f, updateItemTool, { item_id: item, ...patch, dry_run }, { scopes: ['write:items'] });
        expect(r.isError, r.text).toBe(true);
        expect(r.text).toContain('has_stock_movements');
      }
    }
    expect(await asApp(f, (c) => c.query('UPDATE items SET inventory_tracked = false WHERE id = $1', [item]))).toBe('23514:items_keep_tracking_with_stock');
    expect(await isTracked()).toBe(true);
    item = await seedStockItem(pool, f);
    expect((await put({ item_type: 'service' })).statusCode).toBe(200);
    expect(await isTracked()).toBe(false);
  });

  it('turning tracking on makes current_qty the ledger\'s sum, not what the items API last wrote', async () => {
    item = await seedStockItem(pool, f, false);
    await pool.query('UPDATE items SET current_qty = 12 WHERE id = $1', [item]);
    const r = await callTool(pool, f, updateItemTool, { item_id: item, inventory_tracked: true }, { scopes: ['write:items'] });
    expect(r.isError, r.text).toBe(false);
    expect(await onHand(pool, item)).toBe('0');
  });

  it('a merge is refused when the duplicate has stock rows, before anything moves; the other way round it goes through', async () => {
    const dup = await seedStockItem(pool, f);
    const po = await seedItemPo(pool, f, [dup]);
    await move(pool, f, [inn(5, '2026-06-01', { itemId: dup })]);
    const merge = (primaryId: string, duplicateId: string) => callRoute(mergeRoute, f, f.owner, '/api/accounting/duplicates-merge', { entityType: 'item', primaryId, duplicateId });
    const refused = await merge(item, dup);
    expect(refused.statusCode).toBe(400);
    expect(JSON.stringify(refused.body)).toContain('Merge the other way');
    expect((await pool.query('SELECT item_id FROM po_items WHERE id = $1', [po.items[0]])).rows[0].item_id).toBe(dup);
    expect((await merge(dup, item)).statusCode).toBe(200);
    expect(await onHand(pool, dup)).toBe('5');
    item = await seedStockItem(pool, f);
    await move(pool, f, [inn(1, '2026-06-01')]);
    expect(JSON.stringify((await merge(item, dup)).body)).toContain('Both items have stock movements');
  });

  it('the purge keeps a deleted item that has stock rows; the stock valuation does not count them; the demo wipe removes them', async () => {
    await move(pool, f, [inn(5, '2026-06-01')]);
    await move(pool, f, [out(1, '2026-06-02')]);
    const v = await (async () => { const req = await openRequest(pool, f, f.owner); try { return await req.run(() => getStockValuation(f.co, '2026-12-31')); } finally { await req.rollback(); } })();
    expect(v).toMatchObject({ rows: [], totalQuantity: 0, disclosures: [] });
    // Deleted with stock: refused since 1070, so only a row from before it (or a restore) looks like this.
    await withUserTriggersOff(pool, 'items', () => pool.query("UPDATE items SET deleted_at = now() - interval '1 hour' WHERE id = $1", [item]));
    const req = await openRequest(pool, f, f.owner);
    await req.run(() => purgeExpiredDeletes(f.co));
    await req.commit();
    expect((await pool.query('SELECT 1 FROM items WHERE id = $1', [item])).rowCount).toBe(1);
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const doc = (await c.query("SELECT id FROM stock_movements WHERE item_id = $1 AND movement_type = 'grn'", [item])).rows[0].id;
      expect(doc).toBeTruthy();
      await c.query(deleteSql(WIPE_STEPS.find((s) => s.table === 'stock_movements')!), [f.co]);
      expect((await c.query('SELECT count(*)::int AS n FROM stock_movements WHERE company_id = $1', [f.co])).rows[0].n).toBe(0);
    } finally { await c.query('ROLLBACK'); c.release(); }
  });

  it('updateItem and mergeEntities refuse by themselves, whoever calls them', async () => {
    await move(pool, f, [inn(5, '2026-06-01')]);
    const other = await seedStockItem(pool, f);
    const req = await openRequest(pool, f, f.owner);
    try {
      await expect(req.run(() => updateItem(f.co, { id: item, current_qty: 1 }))).rejects.toMatchObject({ field: 'current_qty' });
      await expect(req.run(() => mergeEntities(f.co, 'item', other, item, f.owner, {} as never))).rejects.toMatchObject({ field: 'duplicateId' });
    } finally { await req.rollback(); }
  });
});

/** The spellings PostgreSQL reads as the same uuid; only the last has the canonical shape. */
const SPELLINGS: Array<[string, (id: string) => string]> = [
  ['braces', (id) => `{${id}}`], ['no hyphens', (id) => id.replace(/-/g, '')], ['upper case', (id) => id.toUpperCase()],
];

describe.each(SPELLINGS)('an item id written with %s', (name, spell) => {
  beforeEach(async () => { await move(pool, f, [inn(5, '2026-06-01')]); });
  const state = async () => (await pool.query('SELECT trim_scale(current_qty)::text AS q, item_type, inventory_tracked AS t FROM items WHERE id = $1', [item])).rows[0];
  const inRequest = async (fn: () => Promise<unknown>) => {
    const req = await openRequest(pool, f, f.owner);
    try { return await req.run(fn); } finally { await req.rollback(); }
  };

  it('PUT cannot set the quantity or make it a service; DELETE of a non-canonical id is refused', async () => {
    for (const edit of [{ current_qty: 99 }, { item_type: 'service' }]) {
      const r = await put({ id: spell(item), ...edit });
      expect(r.statusCode).toBe(422);
      expect(JSON.stringify(r.body)).toContain(name !== 'upper case' ? 'Item id must be a UUID' : 'current_qty' in edit ? 'cannot be set here' : 'cannot become a service');
    }
    expect(await state()).toEqual({ q: '5', item_type: 'physical', t: true });
    if (name === 'upper case') return;
    const gone = await callRoute(itemsRoute, f, f.owner, '/api/accounting/items', { id: spell(item) }, { method: 'DELETE' });
    expect(gone.statusCode).toBe(422);
    expect((await pool.query('SELECT is_active FROM items WHERE id = $1', [item])).rows[0].is_active).toBe(true);
  });

  it('the services behind the routes refuse it too: the edit guard and the merge guard, on either side', async () => {
    await expect(inRequest(() => updateItem(f.co, { id: spell(item), current_qty: 99 }))).rejects.toMatchObject({ field: 'current_qty' });
    await expect(inRequest(() => updateItem(f.co, { id: spell(item), item_type: 'service' }))).rejects.toMatchObject({ field: 'item_type' });
    const other = await seedStockItem(pool, f);
    await expect(inRequest(() => assertItemMergeKeepsStock(f.co, other, spell(item)))).rejects.toMatchObject({ field: 'duplicateId', message: expect.stringContaining('Merge the other way') });
    await move(pool, f, [inn(1, '2026-06-01', { itemId: other })]);
    await expect(inRequest(() => assertItemMergeKeepsStock(f.co, spell(item), other))).rejects.toMatchObject({ message: expect.stringContaining('Both items have stock movements') });
  });

  it('a movement of it is judged and written', async () => {
    await expect(move(pool, f, [out(6, '2026-06-02', { itemId: spell(item) })])).rejects.toMatchObject({ refusal: 'insufficient_stock' });
    await move(pool, f, [out(2, '2026-06-02', { itemId: spell(item) })]);
    expect(await onHand(pool, item)).toBe('3');
  });
});

describe('the database keeps a tracked item\'s current_qty at the sum of its movements (items_current_qty_is_stock)', () => {
  const REFUSED = '23514:items_current_qty_is_stock';
  const set = (qty: string | null) => (c: Pick<PoolClient, 'query'>) => c.query('UPDATE items SET current_qty = $2 WHERE id = $1', [item, qty]);

  it('refuses any other value, from app_user and from the owner; the sum itself passes', async () => {
    await move(pool, f, [inn(5, '2026-06-01')]);
    await move(pool, f, [out(2, '2026-06-02')]);
    for (const qty of ['99', '0', '-3', '3.0001', 'NaN', null]) expect(await asApp(f, set(qty)), String(qty)).toBe(REFUSED);
    expect(await outcome(set('99')(pool))).toBe(REFUSED);
    expect(await asApp(f, set('3'))).toBe('ok');
    const insert = (qty: string) => asApp(f, (c) => c.query("INSERT INTO items (company_id, code, description, inventory_tracked, current_qty) VALUES ($1, 'NEW-T', 'x', true, $2)", [f.co, qty]));
    expect(await insert('1')).toBe(REFUSED);
    expect(await insert('0')).toBe('ok');
  });

  it('counts every movement type as the ledger does', async () => {
    for (const type of Object.keys(REVERSAL_OF)) {
      item = await seedStockItem(pool, f);
      await move(pool, f, [inn(10, '2026-06-01'), { ...inn(4, '2026-06-02'), movementType: type }]);
      expect(await onHand(pool, item), type).toBe((INBOUND_MOVEMENT_TYPES as readonly string[]).includes(type) ? '14' : '6');
    }
  });

  it('turning tracking on sets the sum; naming another quantity in the same update is refused', async () => {
    item = await seedStockItem(pool, f, false);
    await pool.query('UPDATE items SET current_qty = 12 WHERE id = $1', [item]);
    expect(await asApp(f, (c) => c.query('UPDATE items SET inventory_tracked = true, current_qty = 13 WHERE id = $1', [item]))).toBe(REFUSED);
    await pool.query('UPDATE items SET inventory_tracked = true WHERE id = $1', [item]);
    expect(await onHand(pool, item)).toBe('0');
  });

  it('the previous release: an item tracked before 1070 with a typed quantity can still be edited; the first movement corrects it', async () => {
    // As it stood before the migration: the row is written with the trigger off, its mode put back exactly.
    await withUserTriggersOff(pool, 'items', () => pool.query('UPDATE items SET current_qty = 40 WHERE id = $1', [item]));
    // The previous release's PUT names every column, current_qty included, unchanged.
    const edit = (qty: number | null) => (c: Pick<PoolClient, 'query'>) => c.query(
      `UPDATE items SET code = COALESCE(NULL, code), description = 'renamed', inventory_tracked = CASE WHEN item_type = 'service' THEN false ELSE inventory_tracked END,
              current_qty = COALESCE($2, current_qty) WHERE id = $1`, [item, qty]);
    expect(await asApp(f, edit(null))).toBe('ok');
    expect(await asApp(f, edit(40))).toBe('ok');
    expect(await asApp(f, edit(41))).toBe(REFUSED);
    await move(pool, f, [inn(5, '2026-06-01')]);
    expect(await onHand(pool, item)).toBe('5');
  });
});
