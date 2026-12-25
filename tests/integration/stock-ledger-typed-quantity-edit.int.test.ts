/**
 * Typing over the quantity of an UNTRACKED item (PUT /api/accounting/items; docs/design/items-inventory-po-mcp.md rule 11), real PostgreSQL,
 * as app_user: a blank or non-numeric one is refused and never stored as 0, one left out is unchanged, and a change of a quantity other than 0
 * writes one audit row in the same transaction, judged on the locked row. The Sage import cannot set one. Fixture route:
 * isaflow_schema_fixture (assertDisposable). Never skips.
 */
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { Pool } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { callRoute, dropBillFixture, openRequest, seedBillFixture, type BillFixture } from './helpers/budgetBillFixture';
import { callTool, dropMaintExtras } from './helpers/grnHarness';
import { waitUntilBlocked } from './helpers/lockWait';
import { exportFile, parsedExport } from './helpers/sageMigrationWorld';
import { dropStock, itemCode, itemState, seedStockItem, trackedTyped } from './helpers/stockWorld';
import { updateItemTool } from '@/lib/mcp/tools/itemWriteTools';
import { updateItem } from '@/modules/accounting/services/items/itemService';
import { runSageMigration } from '@/modules/accounting/services/sage-migration/sageMigrationRunner';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- pages/ is outside the src alias
import itemsRoute from '../../pages/api/accounting/items';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 10 });
let f: BillFixture;
let item: string;
beforeAll(async () => { f = await seedBillFixture(pool, 'stock-typed-edit'); }, 60_000);
beforeEach(async () => { item = await seedStockItem(pool, f, false); });
afterAll(async () => {
  try {
    await dropStock(pool, f); await pool.query('DELETE FROM mcp_tool_calls WHERE company_id = $1', [f.co]);
    await dropMaintExtras(pool, f); await pool.query('DELETE FROM item_categories WHERE company_id = $1', [f.co]); await dropBillFixture(pool, f);
  } finally { await pool.end(); }
}, 60_000);

const type = (id: string, qty: string | null) => pool.query('UPDATE items SET current_qty = $2, opening_qty = 7 WHERE id = $1', [id, qty]);
const route = (method: 'PUT' | 'POST', body: Record<string, unknown>) => callRoute(itemsRoute, f, f.owner, '/api/accounting/items', body, { method });
const put = (body: Record<string, unknown>) => route('PUT', { id: item, ...body });
const tool = async (args: Record<string, unknown>) => { const r = await callTool(pool, f, updateItemTool, { item_id: item, ...args }, { scopes: ['write:items'] }); expect(r.isError, r.text).toBe(false); };
const state = async (id: string) => (await pool.query('SELECT trim_scale(current_qty)::text AS q, trim_scale(opening_qty)::text AS o FROM items WHERE id = $1', [id])).rows[0];
const audit = async (id: string) => (await pool.query(
  "SELECT action, user_id, entity_ref, changes FROM audit_log WHERE entity_type = 'item' AND entity_id = $1 AND company_id = $2 ORDER BY created_at, id", [id, f.co])).rows;
const row = async (old: string, now: string) => ({
  action: 'update', user_id: f.owner, entity_ref: await itemCode(pool, item),
  changes: { fields: [{ field: 'current_qty', old, new: now, label: 'Quantity on hand' }], metadata: { source: 'app', reason: 'typed quantity changed' } },
});

it('a blank or non-numeric quantity is refused, naming the field, and the entered ones stay; left out, they are unchanged', async () => {
  await type(item, '25');
  for (const field of ['current_qty', 'opening_qty']) {
    for (const bad of [null, '', ' ', false, true, 'abc', 'NaN', []]) {
      const r = await put({ [field]: bad, description: 'not written' });
      expect(r.statusCode, `${field} ${JSON.stringify(bad)}`).toBe(422);
      expect(JSON.stringify(r.body)).toContain(`${field} must be a number`);
    }
  }
  expect((await put({ unit: 'm' })).statusCode).toBe(200);
  expect(await state(item)).toEqual({ q: '25', o: '7' });
  expect((await pool.query('SELECT description = code AS same FROM items WHERE id = $1', [item])).rows[0].same).toBe(true);
  expect(await audit(item)).toEqual([]);
});

it('POST: a bad opening quantity creates no item; the largest one the column holds is stored', async () => {
  const before = (await pool.query('SELECT count(*)::int AS n FROM items WHERE company_id = $1', [f.co])).rows[0].n;
  for (const opening_qty of [null, '', 'abc', false, 1e8]) expect((await route('POST', { description: 'x', opening_qty })).statusCode, String(opening_qty)).toBe(422);
  expect((await pool.query('SELECT count(*)::int AS n FROM items WHERE company_id = $1', [f.co])).rows[0].n).toBe(before);
  const made = await route('POST', { description: 'x', opening_qty: 99999999.9999 });
  expect(made.statusCode).toBe(201);
  expect(await state(String((made.body as { data: { id: string } }).data.id))).toEqual({ q: '99999999.9999', o: '99999999.9999' });
});

it('each change of a quantity other than 0 writes one audit row; the same number, and a change from 0, write none', async () => {
  const seen: unknown[] = [];
  for (const [sent, old, now] of [[25, null, '25'], ['25.00', null, '25'], [25.00001, null, '25'], [30.5, '25', '30.5'], [-2, '30.5', '-2'], [0, '-2', '0'], [0, null, '0'], [4, null, '4'], ['99999999999999.9999', '4', '99999999999999.9999']] as const) {
    expect((await put({ current_qty: sent })).statusCode).toBe(200);
    expect((await itemState(pool, item)).q).toBe(now);
    if (old !== null) seen.push(await row(old, now));
    expect(await audit(item), String(sent)).toEqual(seen);
  }
  await type(item, 'NaN'); // an old edit could store it
  expect((await put({ current_qty: 1 })).statusCode).toBe(200);
  expect((await audit(item)).at(-1)).toEqual(await row('NaN', '1'));
});

it('tracking off, the quantity set to 0, tracking on: the number that went is in the audit log', async () => {
  item = await trackedTyped(pool, f);
  await tool({ inventory_tracked: false });
  expect((await put({ current_qty: 0 })).statusCode).toBe(200);
  await tool({ inventory_tracked: true });
  expect(await itemState(pool, item)).toEqual({ q: '0', t: true });
  expect(await audit(item)).toEqual([await row('25', '0')]);
});

it('when the audit row cannot be written the edit fails whole; one that writes none still works', async () => {
  await type(item, '25');
  await pool.query("ALTER TABLE audit_log ADD CONSTRAINT zz_no_item_edit CHECK (entity_type <> 'item') NOT VALID");
  try {
    expect((await put({ current_qty: 0, description: 'not written' })).statusCode).toBe(500);
    expect((await put({ current_qty: 25, unit: 'm' })).statusCode).toBe(200);
  } finally { await pool.query('ALTER TABLE audit_log DROP CONSTRAINT zz_no_item_edit'); }
  expect((await pool.query("SELECT trim_scale(current_qty)::text AS q, description = code AS same, unit FROM items WHERE id = $1", [item])).rows[0]).toEqual({ q: '25', same: true, unit: 'm' });
});

it('the old number is the locked row\'s, not one read before the wait', async () => {
  await type(item, '25');
  const [holder, edit] = [await pool.connect(), await openRequest(pool, f, f.owner)];
  try {
    await holder.query('BEGIN');
    await holder.query('UPDATE items SET current_qty = 40 WHERE id = $1', [item]);
    const waiting = edit.run(() => updateItem(f.co, { id: item, current_qty: { quantity: '25', userId: f.owner } }));
    await waitUntilBlocked(pool, edit.pid);
    await holder.query('COMMIT');
    await waiting;
    await edit.commit();
  } finally { await holder.query('ROLLBACK'); holder.release(); await edit.rollback(); }
  expect(await audit(item)).toEqual([await row('40', '25')]);
});

it('the Sage import cannot set one: whatever QuantityOnHand says, typed quantities stay and a new item has none', async () => {
  const page = exportFile().Items as { $resources: Array<Record<string, unknown>> };
  const physical = page.$resources.filter((r) => r.Physical === true).slice(0, 2);
  const run = (rows: Array<Record<string, unknown>>) => runSageMigration(pool, parsedExport({ Items: rows }), { companyId: f.co, userId: f.owner, live: true, liveWithoutCounts: true, allowDifferences: true });
  expect((await run(physical.slice(0, 1).map((r) => ({ ...r, QuantityOnHand: 9 })))).status).toBe('completed');
  const mine = async () => (await pool.query("SELECT id, trim_scale(current_qty)::text AS q, trim_scale(opening_qty)::text AS o, selling_price_excl::float AS price FROM items WHERE company_id = $1 AND external_system = 'sage' ORDER BY created_at, id", [f.co])).rows;
  const [first] = await mine();
  expect(first).toMatchObject({ q: '0', o: '0' });
  await type(first.id, '25');
  for (const [i, QuantityOnHand] of [0, 777, '', null, 'abc'].entries()) {
    expect((await run(physical.map((r) => ({ ...r, PriceExclusive: 500 + i, QuantityOnHand })))).status).toBe('completed');
    const rows = await mine();
    expect(rows[0], JSON.stringify(QuantityOnHand)).toMatchObject({ q: '25', o: '7', price: 500 + i }); // the import did write the item
    for (const other of rows.slice(1)) expect(other).toMatchObject({ q: '0', o: '0' });
  }
  expect(await mine()).toHaveLength(2);
  expect(await audit(first.id)).toEqual([]);
});
