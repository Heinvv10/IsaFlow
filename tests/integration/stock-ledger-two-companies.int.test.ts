/**
 * A user of two companies (Phase C1), real PostgreSQL, as app_user: row security shows them the rows of both, so the stock ledger's own
 * company filter is what keeps the other company's item and warehouse out. Each test first proves that the session does see the other row.
 * Fixture route: isaflow_schema_fixture (assertDisposable). Never skips.
 */
import { afterAll, beforeAll, expect, it } from 'vitest';
import { Pool } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { dropBillFixture, openRequest, seedBillFixture, type BillFixture } from './helpers/budgetBillFixture';
import { callTool, dropGrnExtras, dropMaintExtras, grnArgs, poState, refusal } from './helpers/grnHarness';
import { dropStock, movementsOf, moves, seedItemPo, seedStockItem, seedWarehouse } from './helpers/stockWorld';
import { createGoodsReceivedTool as create } from '@/lib/mcp/tools/writeCreateGoodsReceived';
import { assertCompanyWarehouse, lockStockItems, prepareStock } from '@/modules/accounting/services/items/stockLedgerService';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 6 });
let f: BillFixture;
let other: BillFixture;
beforeAll(async () => {
  f = await seedBillFixture(pool, 'stock-two');
  other = await seedBillFixture(pool, 'stock-two-other');
  await pool.query("INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, 'owner')", [other.co, f.owner]);
}, 60_000);
afterAll(async () => {
  try {
    await pool.query('DELETE FROM company_users WHERE company_id = $1 AND user_id = $2', [other.co, f.owner]);
    for (const x of [f, other]) { await dropGrnExtras(pool, x); await dropStock(pool, x); await dropMaintExtras(pool, x); await dropBillFixture(pool, x); }
  } finally { await pool.end(); }
}, 60_000);

/** Runs `fn` in a request of the first company, once that request is seen to read `table`'s row `id` of the other. */
async function seeing<T>(table: 'items' | 'warehouses', id: string, fn: () => Promise<T>): Promise<T> {
  const req = await openRequest(pool, f, f.owner);
  try {
    expect((await req.client.query(`SELECT company_id FROM ${table} WHERE id = $1`, [id])).rows).toEqual([{ company_id: other.co }]);
    return await req.run(fn);
  } finally { await req.rollback(); }
}

it('the other company\'s item is not locked and takes no movement: only this company\'s is answered', async () => {
  const [mine, theirs] = [await seedStockItem(pool, f), await seedStockItem(pool, other)];
  for (const trackedOnly of [true, false]) {
    const locked = await seeing('items', theirs, () => lockStockItems(f.co, [theirs, mine], { trackedOnly }));
    expect(locked.map((i) => i?.id ?? null)).toEqual([null, mine]);
  }
  const line = { itemId: theirs, movementType: 'grn', quantity: 1, movementDate: '2026-06-01' };
  expect(await seeing('items', theirs, () => prepareStock(f.co, moves([line])))).toBeNull();
});

it('the other company\'s warehouse is refused, in the service and in a receipt, with nothing written', async () => {
  const item = await seedStockItem(pool, f);
  const [mine, theirs] = [await seedWarehouse(pool, f.co, 'MINE'), await seedWarehouse(pool, other.co, 'THEIRS')];
  await expect(seeing('warehouses', theirs, () => assertCompanyWarehouse(f.co, theirs))).rejects.toMatchObject({ refusal: 'warehouse_not_found' });
  const po = await seedItemPo(pool, f, [item]);
  for (const dry_run of [true, false]) {
    const r = await callTool(pool, f, create, grnArgs(po, [[0, 1]], { warehouse_id: theirs, dry_run }));
    expect(refusal(r.text)).toMatchObject({ code: 'warehouse_not_found', written: false });
  }
  expect([(await poState(pool, po)).received, await movementsOf(pool, item)]).toEqual([[0], []]);
  expect((await callTool(pool, f, create, grnArgs(po, [[0, 1]], { warehouse_id: mine }))).isError).toBe(false);
  expect((await movementsOf(pool, item)).map((m) => m.warehouse_id)).toEqual([mine]);
});
