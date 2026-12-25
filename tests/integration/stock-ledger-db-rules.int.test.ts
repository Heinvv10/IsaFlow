/**
 * What migration 1070 holds in the database whatever wrote the row (Phase C1 slice 1), real PostgreSQL, as app_user: a receipt is not
 * cancelled while its stock is on hand (the previous release would do that after a code-only rollback), a reversal is of the opposite
 * type, no item row lies in the future, no tracked item goes below zero, and a data-only restore still loads.
 * Fixture route: isaflow_schema_fixture (assertDisposable). Never skips.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool, type PoolClient } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { dropBillFixture, openRequest, seedBillFixture, type BillFixture } from './helpers/budgetBillFixture';
import { callTool, dropGrnExtras, dropMaintExtras, grnArgs, poState } from './helpers/grnHarness';
import { outcome } from './helpers/lockWait';
import { dropStock, move, movementsOf, onHand, seedItemPo, seedStockItem, seedWarehouse } from './helpers/stockWorld';
import { userTriggerModes, withUserTriggersOff } from './helpers/triggerModes';
import { createGoodsReceivedTool as create } from '@/lib/mcp/tools/writeCreateGoodsReceived';
import { cancelGoodsReceivedTool as cancel } from '@/lib/mcp/tools/writeCancelGoodsReceived';
import { REVERSAL_OF } from '@/modules/accounting/services/items/stockLedgerService';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 10 });
let f: BillFixture;
let item: string;
let wh: string;

beforeAll(async () => {
  f = await seedBillFixture(pool, 'stock-db-rules');
  wh = await seedWarehouse(pool, f.co, 'RULES', { isDefault: true });
}, 60_000);
beforeEach(async () => { item = await seedStockItem(pool, f); });
afterAll(async () => {
  try { await dropGrnExtras(pool, f); await dropStock(pool, f); await dropMaintExtras(pool, f); await dropBillFixture(pool, f); } finally { await pool.end(); }
}, 60_000);

/** Statements as app_user, rolled back; the last one's SQLSTATE[:constraint] or 'ok'. */
async function asApp(fn: (c: PoolClient) => Promise<unknown>): Promise<string> {
  const req = await openRequest(pool, f, f.owner);
  try { return await outcome(fn(req.client)); } finally { await req.rollback(); }
}
const insertRow = (c: Pick<PoolClient, 'query'>, over: Record<string, unknown> = {}) => {
  const row: Record<string, unknown> = { company_id: f.co, item_id: item, warehouse_id: wh, movement_type: 'grn', quantity: '5', movement_date: '2026-06-01', unit_cost: null, total_cost: null,
    reference_type: 'test_document', reference_id: crypto.randomUUID(), source_line_id: crypto.randomUUID(), ...over };
  const cols = Object.keys(row);
  return c.query(`INSERT INTO stock_movements (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`, Object.values(row));
};
async function received(lines: number[]) {
  const po = await seedItemPo(pool, f, lines.map(() => item));
  const r = await callTool(pool, f, create, grnArgs(po, lines.map((q, i) => [i, q] as [number, number])));
  expect(r.isError, r.text).toBe(false);
  return { po, grn: String(r.body.grn_id) };
}

describe('a goods received note keeps its stock and its status together', () => {
  /** What the previous release does: it calls the function and reverses nothing. */
  const oldCancel = async (grn: string, reverse: string[] = []) => {
    const req = await openRequest(pool, f, f.owner);
    try {
      for (const id of reverse) {
        await req.client.query(`INSERT INTO stock_movements (company_id, item_id, warehouse_id, movement_type, quantity, unit_cost, total_cost, movement_date, reference_type, reference_id, source_line_id, reverses_movement_id)
          SELECT company_id, item_id, warehouse_id, 'grn_reversal', quantity, NULL, NULL, movement_date, reference_type, reference_id, source_line_id, id FROM stock_movements WHERE id = $1`, [id]);
      }
      return (await req.client.query("SELECT outcome FROM public.goods_received_note_cancel($1::uuid, 'old release')", [grn])).rows[0].outcome as string;
    } finally { await req.commit(); }
  };
  const status = async (grn: string) => (await pool.query('SELECT status FROM goods_received_notes WHERE id = $1', [grn])).rows[0].status;

  it('the previous release cannot cancel a note whose movements are not reversed; nothing is written, and the new code then cancels it', async () => {
    const { po, grn } = await received([10]);
    expect(await oldCancel(grn)).toBe('stock_not_reversed');
    expect(await status(grn)).toBe('received');
    expect((await poState(pool, po)).received).toEqual([10]);
    expect(await onHand(pool, item)).toBe('10');
    const r = await callTool(pool, f, cancel, { grn_id: grn, reason: 'back on the new code' });
    expect(r.isError, r.text).toBe(false);
    expect(r.body.stock_movements_reversed).toBe(1);
    expect([await status(grn), await onHand(pool, item)]).toEqual(['cancelled', '0']);
  });

  it('every movement of the note must be reversed, not one of them', async () => {
    const { grn } = await received([2, 3]);
    const ids = (await pool.query('SELECT id FROM stock_movements WHERE reference_id = $1 ORDER BY id', [grn])).rows.map((r) => String(r.id));
    expect(await oldCancel(grn, ids.slice(0, 1))).toBe('stock_not_reversed');
    expect(await oldCancel(grn, ids.slice(1))).toBe('cancelled');
  });

  it('a note with no movements cancels as before, and an earlier refusal still answers first', async () => {
    const plain = await seedStockItem(pool, f, false);
    const po = await seedItemPo(pool, f, [plain]);
    const r = await callTool(pool, f, create, grnArgs(po, [[0, 1]]));
    expect(await oldCancel(String(r.body.grn_id))).toBe('cancelled');
    const { po: stocked, grn } = await received([4]);
    await pool.query("UPDATE purchase_orders SET status = 'draft' WHERE id = $1", [stocked.po]);
    expect(await oldCancel(grn)).toBe('po_not_receivable');
  });

  it('the service undoes the reversal it wrote when the function then refuses', async () => {
    const { po, grn } = await received([6]);
    await pool.query('UPDATE po_items SET quantity_received = 1 WHERE id = $1', [po.items[0]]);
    const r = await callTool(pool, f, cancel, { grn_id: grn, reason: 'receipts disagree' });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('receipts_disagree');
    expect(await movementsOf(pool, item)).toHaveLength(1);
    expect(await onHand(pool, item)).toBe('6');
  });

  it('the function is reviewed as it stands, and is still owned and granted as migration 1021 left it', async () => {
    const row = (await pool.query(`
      SELECT r.body_md5 = public.app_definer_hash(p.oid::regprocedure) AS reviewed, r.writes LIKE '%stock_movements' AS reads_stock, p.prosecdef, pg_get_userbyid(p.proowner) AS owner,
             has_function_privilege('app_user', p.oid, 'EXECUTE') AS app, has_function_privilege('public', p.oid, 'EXECUTE') AS everyone
        FROM pg_proc p JOIN app_definer_reviews r ON r.signature = 'goods_received_note_cancel(uuid,text)'
       WHERE p.oid = 'public.goods_received_note_cancel(uuid, text)'::regprocedure`)).rows;
    expect(row).toEqual([{ reviewed: true, reads_stock: true, prosecdef: true, owner: 'migration_admin', app: true, everyone: false }]);
  });
});

describe('a reversal has the opposite type of its original', () => {
  it('each type is reversed by the ledger\'s own type for it and by no other', async () => {
    for (const [type, reversal] of Object.entries(REVERSAL_OF)) {
      const id = String((await insertRow(pool, { movement_type: type })).rows[0].id);
      for (const by of new Set(Object.values(REVERSAL_OF))) {
        const got = await asApp((c) => insertRow(c, { movement_type: by, reverses_movement_id: id }));
        expect(got, `${by} reversing ${type}`).toBe(by === reversal ? 'ok' : '23503:stock_movements_reversal_fkey');
      }
      // A type that reverses nothing.
      for (const by of ['grn', 'issue']) expect(await asApp((c) => insertRow(c, { movement_type: by, reverses_movement_id: id })), `${by} reversing ${type}`).toBe('23514:stock_movements_reversal_shape');
    }
  });

  it('a movement is reversed once: a second reversal of it is refused, with another document and line or not', async () => {
    const [id, free] = [String((await insertRow(pool)).rows[0].id), String((await insertRow(pool)).rows[0].id)];
    const reverse = (c: Pick<PoolClient, 'query'>, of: string, over = {}) => insertRow(c, { movement_type: 'grn_reversal', reverses_movement_id: of, ...over });
    await reverse(pool, id);
    for (const over of [{}, { reference_type: 'another_document' }]) expect(await asApp((c) => reverse(c, id, over))).toBe('23505:stock_movements_reverses_key');
    expect(await asApp((c) => reverse(c, free))).toBe('ok');
  });
});

describe('a forged row that names a receipt does not spoil its cancel', () => {
  const forge = (grn: string, itemId: string, day: string) => asApp((c) => c.query(FORGE, [grn, itemId, day]));
  const FORGE = `INSERT INTO stock_movements (company_id, item_id, warehouse_id, movement_type, quantity, unit_cost, total_cost, movement_date, reference_type, reference_id, source_line_id)
    SELECT company_id, $2::uuid, warehouse_id, 'grn', 1, NULL, NULL, $3::date, reference_type, reference_id, gen_random_uuid() FROM stock_movements WHERE reference_id = $1`;

  it('a date before 1900, BC or -infinity is refused: the service could not read it back', async () => {
    const { grn } = await received([10]);
    for (const day of ['-infinity', '4000-01-01 BC', '1899-12-31']) expect(await forge(grn, item, day), day).toBe('23514:stock_movements_item_row');
    expect(await forge(grn, item, 'infinity')).toBe('23514:stock_movements_not_future');
    expect(await forge(grn, item, '1900-01-01')).toBe('ok');
  });

  it('a row of an untracked item is reversed with the note, and the quantity typed for that item stays', async () => {
    const { grn } = await received([10]);
    const typed = await seedStockItem(pool, f, false);
    await pool.query('UPDATE items SET current_qty = 25 WHERE id = $1', [typed]);
    await pool.query(FORGE, [grn, typed, '2026-06-01']);
    const r = await callTool(pool, f, cancel, { grn_id: grn, reason: 'wrong delivery' });
    expect(r.isError, r.text).toBe(false);
    expect([await onHand(pool, typed), await onHand(pool, item)]).toEqual(['25', '0']);
  });
});

describe('no item row in the future, no tracked item below zero', () => {
  it('refuses tomorrow in South Africa and takes today; a legacy product row is not judged', async () => {
    const day = async (n: number) => String((await pool.query("SELECT ((now() AT TIME ZONE 'Africa/Johannesburg')::date + $1::int)::text AS d", [n])).rows[0].d);
    expect(await asApp(async (c) => insertRow(c, { movement_date: await day(0) }))).toBe('ok');
    expect(await asApp(async (c) => insertRow(c, { movement_date: await day(1) }))).toBe('23514:stock_movements_not_future');
    const product = String((await pool.query("INSERT INTO products (company_id, code, name) VALUES ($1, $2, 'p') RETURNING id", [f.co, `FUT-${item.slice(0, 6)}`])).rows[0].id);
    try {
      expect(await asApp((c) => insertRow(c, { product_id: product, movement_type: 'purchase', movement_date: '2999-01-01', unit_cost: 0, total_cost: 0 }))).toBe('ok');
    } finally { await pool.query('DELETE FROM products WHERE id = $1', [product]); }
  });

  it('refuses a current_qty below zero even when the movements add up to it', async () => {
    expect(await asApp(async (c) => {
      await insertRow(c, { movement_type: 'issue' });
      await c.query('UPDATE items SET current_qty = -5 WHERE id = $1', [item]);
    })).toBe('23514:items_current_qty_not_negative');
  });
});

describe('the item triggers do not depend on what the statement does to its own session', () => {
  /** RETURNING runs before AFTER ROW triggers: the claims are already changed when they read stock_movements. */
  const claims = (sub: string | null) => `RETURNING set_config('request.jwt.claims', '${sub ? JSON.stringify({ sub }) : '{}'}', true)`;
  const update = (set: string, sub: string | null) => asApp((c) => c.query(`UPDATE items SET ${set} WHERE id = $1 ${claims(sub)}`, [item]));

  it('claims cleared or changed to another company\'s user in RETURNING: the quantity, tracking and a delete are refused, in either direction', async () => {
    const g = await seedBillFixture(pool, 'stock-db-rules-other');
    try {
      await move(pool, f, [{ itemId: item, movementType: 'grn', quantity: 10, movementDate: '2026-06-01' }]);
      for (const sub of [null, crypto.randomUUID(), g.owner]) {
        for (const set of ['current_qty = 0', 'current_qty = 10', 'inventory_tracked = false', "item_type = 'service', inventory_tracked = false", 'deleted_at = now()']) expect(await update(set, sub), `${set} ${sub}`).toBe('42501');
      }
      // Another user of the same company sees the same movements.
      expect(await update('current_qty = 0', f.manager)).toBe('23514:items_current_qty_is_stock');
      expect(await update('inventory_tracked = false', f.manager)).toBe('23514:items_keep_tracking_with_stock');
      expect(await update('current_qty = 10', f.owner)).toBe('ok');
      const insert = "INSERT INTO items (company_id, code, description, inventory_tracked, current_qty) VALUES ($1, 'BLIND', 'x', true, $2)";
      expect(await asApp((c) => c.query(`${insert} ${claims(null)}`, [f.co, 0]))).toBe('42501');
      expect(await asApp((c) => c.query(insert, [f.co, 0]))).toBe('ok');
      // Turning tracking on: the corrective UPDATE would match no row and leave the typed quantity.
      item = await seedStockItem(pool, f, false);
      await pool.query('UPDATE items SET current_qty = -99 WHERE id = $1', [item]);
      expect(await update('inventory_tracked = true', null)).toBe('42501');
    } finally { await dropMaintExtras(pool, g); await dropBillFixture(pool, g); }
  });

  it('a session with no claims that may see every row (the owner, app_service) still edits items', async () => {
    await move(pool, f, [{ itemId: item, movementType: 'grn', quantity: 10, movementDate: '2026-06-01' }]);
    const as = async (role: string, set: string) => {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await c.query(`SET LOCAL ROLE ${role}`);
        return await outcome(c.query(`UPDATE items SET ${set} WHERE id = $1`, [item]));
      } finally { await c.query('ROLLBACK'); c.release(); }
    };
    for (const role of ['postgres', 'app_service']) {
      expect(await as(role, 'current_qty = 10'), role).toBe('ok');
      expect(await as(role, 'current_qty = 9'), role).toBe('23514:items_current_qty_is_stock');
    }
  });
});

describe('deleting a tracked item with stock, whoever writes it (the previous release checks nothing)', () => {
  it('is refused; at zero, untracked, or deactivated it passes, and a deleted item stays editable', async () => {
    const set = (what: string, id = item) => asApp((c) => c.query(`UPDATE items SET ${what} WHERE id = $1`, [id]));
    expect(await set('deleted_at = now()')).toBe('ok');
    await move(pool, f, [{ itemId: item, movementType: 'grn', quantity: 3, movementDate: '2026-06-01' }]);
    expect(await set('deleted_at = now()')).toBe('23514:items_deleted_has_no_stock');
    expect(await set('is_active = false')).toBe('ok');
    const plain = await seedStockItem(pool, f, false);
    await pool.query('UPDATE items SET current_qty = 4 WHERE id = $1', [plain]);
    expect(await set('deleted_at = now()', plain)).toBe('ok');
    await withUserTriggersOff(pool, 'items', () => pool.query('UPDATE items SET deleted_at = now() WHERE id = $1', [item]));
    expect(await set("deleted_at = now(), notes = 'n'")).toBe('ok');
    expect(await set('deleted_at = NULL')).toBe('ok');
  });
});

describe('a data-only restore', () => {
  it('loads a tracked item before its movements in replica mode; outside it the quantity is still judged', async () => {
    const insert = "INSERT INTO items (company_id, code, description, inventory_tracked, current_qty) VALUES ($1, 'RESTORE-1', 'restore', true, 10)";
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      expect(await outcome(c.query(insert, [f.co]))).toBe('ok');
      const { id } = (await c.query("SELECT id FROM items WHERE company_id = $1 AND code = 'RESTORE-1'", [f.co])).rows[0];
      expect(await outcome(insertRow(c, { item_id: id, quantity: '10' }))).toBe('ok');
    } finally { await c.query('ROLLBACK'); c.release(); }
    expect(await outcome(pool.query(insert, [f.co]))).toBe('23514:items_current_qty_is_stock');
  });

  it('no role the app runs as can turn triggers off that way; the two UPDATE-only guards fire in every mode', async () => {
    expect(await asApp((c) => c.query('SET LOCAL session_replication_role = replica'))).toBe('42501');
    const roles = (await pool.query(`SELECT r.rolname FROM pg_roles r WHERE r.rolname IN ('app_user', 'app_service', 'platform_admin', 'migration_admin')
      AND (r.rolsuper OR has_parameter_privilege(r.oid, 'session_replication_role', 'SET'))`)).rows;
    expect(roles).toEqual([]);
    const modes = [...await userTriggerModes(pool, 'items'), ...await userTriggerModes(pool, 'stock_movements')];
    const mode = (name: string) => modes.find((m) => m.name === name)?.mode;
    expect(['items_current_qty_is_stock', 'stock_movements_typed_quantity_kept', 'items_keep_tracking_with_stock', 'stock_movements_item_rows_append_only'].map(mode)).toEqual(['O', 'O', 'A', 'A']);
  });
});

describe('turning tracking on', () => {
  it('sets the quantity to the sum of the movements, and is refused whole when that quantity cannot be written', async () => {
    const c = await pool.connect();
    const turnOn = (id: string) => c.query('UPDATE items SET inventory_tracked = true WHERE id = $1', [id]);
    try {
      await c.query('BEGIN'); // everything here, the trigger too, is rolled back
      const [free, held] = [await seedStockItem(pool, f, false), await seedStockItem(pool, f, false)];
      for (const id of [free, held]) await insertRow(c, { item_id: id }); // 5 on an untracked item: only raw SQL writes it
      await turnOn(free);
      expect(Number((await c.query('SELECT current_qty FROM items WHERE id = $1', [free])).rows[0].current_qty)).toBe(5);
      await c.query(`CREATE FUNCTION pg_temp.keep_qty() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN IF NEW.current_qty IS DISTINCT FROM OLD.current_qty THEN RETURN NULL; END IF; RETURN NEW; END'`);
      await c.query('CREATE TRIGGER zz_keep_qty BEFORE UPDATE ON items FOR EACH ROW EXECUTE FUNCTION pg_temp.keep_qty()');
      await expect(turnOn(held)).rejects.toMatchObject({ code: '42501', message: expect.stringContaining('could not be set from its stock movements') });
    } finally { await c.query('ROLLBACK'); c.release(); }
  });
});

describe('what the ledger itself writes still passes', () => {
  it('stock in and out, down to zero', async () => {
    await move(pool, f, [{ itemId: item, movementType: 'grn', quantity: 5, movementDate: '2026-06-01' }]);
    await move(pool, f, [{ itemId: item, movementType: 'issue', quantity: 5, movementDate: '2026-06-02' }]);
    expect(await onHand(pool, item)).toBe('0');
  });
});
