/**
 * An item merge against a receipt on a purchase order that came to name the duplicate AFTER the merge took its first lock (Phase C1;
 * itemStockGuards.assertItemMergeKeepsStock), real PostgreSQL, through the two routes. The two can deadlock: PostgreSQL ends one of them.
 * That is accepted, so what is held here is the outcome: exactly one side fails, with a retryable 503, it has written nothing, and the
 * other is whole; sent again, the loser gets a plain answer. Each side is made to lose in turn. The control has the PO there before the merge: no deadlock, both succeed.
 * Fixture route: isaflow_schema_fixture (assertDisposable). Never skips.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { callRoute, dropBillFixture, openRequest, seedBillFixture, type BillFixture } from './helpers/budgetBillFixture';
import { dropGrnExtras, dropMaintExtras, poState } from './helpers/grnHarness';
import { waitUntilAnotherBlockedBy } from './helpers/lockWait';
import { dropStock, movementsOf, onHand, seedItemPo, seedStockItem } from './helpers/stockWorld';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- pages/ is outside the src alias
import mergeRoute from '../../pages/api/accounting/duplicates-merge';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- pages/ is outside the src alias
import grnRoute from '../../pages/api/accounting/goods-received';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 12 });
let f: BillFixture;
beforeAll(async () => { f = await seedBillFixture(pool, 'stock-merge-deadlock'); }, 60_000);
afterAll(async () => {
  try { await dropGrnExtras(pool, f); await dropStock(pool, f); await dropMaintExtras(pool, f); await dropBillFixture(pool, f); } finally { await pool.end(); }
}, 60_000);

/** Both requests waiting on a lock at once: two backends other than `pid`, whoever they wait for. */
async function bothWaiting(pid: number) {
  for (const until = Date.now() + 10_000; Date.now() < until; await new Promise((r) => setTimeout(r, 20))) {
    if ((await pool.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> $1", [pid])).rows[0].n >= 2) return;
  }
  throw new Error('the merge and the receipt never waited at the same time');
}

/**
 * `late`: the PO is created once the merge waits. `mergeLoses`: PostgreSQL looks for a deadlock once a wait, `deadlock_timeout` after it
 * began, and ends the backend that finds one. So the receipt's look is let pass before the deadlock exists, and the merge's finds it.
 */
async function race(late: boolean, mergeLoses = false) {
  const [keep, dup] = [await seedStockItem(pool, f), await seedStockItem(pool, f)];
  const blank = await seedItemPo(pool, f, [null]);
  let po = late ? null : await seedItemPo(pool, f, [dup], 10);
  const merge = () => callRoute(mergeRoute, f, f.owner, '/api/accounting/duplicates-merge', { entityType: 'item', primaryId: keep, duplicateId: dup });
  const receive = () => callRoute(grnRoute, f, f.owner, '/api/accounting/goods-received',
    { purchaseOrderId: po!.po, receivedDate: '2026-06-20', items: [{ poItemId: po!.items[0], quantityReceived: 2 }] });
  const doc = await openRequest(pool, f, f.owner); // a document being saved with a line that names the duplicate: the merge waits for it
  try {
    await doc.client.query('UPDATE po_items SET item_id = $2 WHERE id = $1', [blank.items[0], dup]);
    const merging = merge();
    await waitUntilAnotherBlockedBy(pool, [doc.pid]);
    po ??= await seedItemPo(pool, f, [dup], 10); // after the merge locked the lines it could see
    const receiving = receive();
    await bothWaiting(doc.pid);
    if (mergeLoses) await pool.query("SELECT pg_sleep(extract(epoch FROM current_setting('deadlock_timeout')::interval) + 0.5)");
    await doc.commit();
    const [m, r] = await Promise.all([merging, receiving]);
    return { keep, dup, po, m, r, merge, receive };
  } finally { await doc.rollback(); }
}

/** The books: the PO line, the notes, and each item's movements against its quantity. */
async function books(x: { keep: string; dup: string; po: { po: string; items: string[] } }) {
  const line = (await pool.query('SELECT item_id FROM po_items WHERE id = $1', [x.po.items[0]])).rows[0].item_id;
  const { deleted } = (await pool.query('SELECT deleted_at IS NOT NULL AS deleted FROM items WHERE id = $1', [x.dup])).rows[0];
  const notes = (await pool.query('SELECT count(*)::int AS n FROM goods_received_notes WHERE purchase_order_id = $1', [x.po.po])).rows[0].n;
  const moved = Object.fromEntries(await Promise.all((['keep', 'dup'] as const).map(async (k) => [k, { q: await onHand(pool, x[k]), rows: (await movementsOf(pool, x[k])).map((m) => m.qty) }])));
  return { names: line === x.keep ? 'keep' : line === x.dup ? 'dup' : line, deleted, notes, received: (await poState(pool, { ...x.po, number: '' })).received, ...moved };
}
const NONE = { q: '0', rows: [] }; const TWO = { q: '2', rows: ['2'] };

describe('an item merge and a receipt of the duplicate', () => {
  it('control: the PO was there before the merge: no deadlock, and the receipt lands on the kept item', async () => {
    const x = await race(false);
    expect([x.m.statusCode, x.r.statusCode]).toEqual([200, 201]);
    expect(await books(x)).toEqual({ names: 'keep', deleted: true, notes: 1, received: [2], keep: TWO, dup: NONE });
  }, 40_000);

  it.each(['receipt', 'merge'] as const)('the PO came after the merge\'s first lock, and the %s loses: a retryable 503 with nothing written; the other is whole', async (loser) => {
    const x = await race(true, loser === 'merge');
    const failed = [x.m, x.r].filter((a) => a.statusCode >= 300);
    expect(failed.map((a) => a.statusCode), JSON.stringify([x.m, x.r])).toEqual([503]);
    expect(JSON.stringify(failed[0]!.body)).toMatch(/ROW_LOCK_TIMEOUT.*|retry in a moment/);
    expect(JSON.stringify(failed[0]!.body)).not.toMatch(/deadlock/i);
    expect(failed[0] === x.m ? 'merge' : 'receipt').toBe(loser);
    if (loser === 'receipt') {
      expect(await books(x)).toEqual({ names: 'keep', deleted: true, notes: 0, received: [0], keep: NONE, dup: NONE });
      expect((await x.receive()).statusCode).toBe(201);
      expect(await books(x)).toEqual({ names: 'keep', deleted: true, notes: 1, received: [2], keep: TWO, dup: NONE });
    } else {
      const whole = { names: 'dup', deleted: false, notes: 1, received: [2], keep: NONE, dup: TWO };
      expect(await books(x)).toEqual(whole);
      expect((await x.merge()).statusCode).toBe(400); // the duplicate has movements now, which stay with it
      expect(await books(x)).toEqual(whole);
    }
  }, 40_000);
});
