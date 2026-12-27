/**
 * One goods receipt per request key, real PostgreSQL, through the real route (withAuth) and a real McpRegistry.
 *
 * A receipt sent twice looks exactly like two deliveries of the same quantity, so POST /api/accounting/goods-received requires an
 * Idempotency-Key: one key is one note and one quantity on the PO line, whether the repeat comes after or during the first request;
 * two keys are two receipts. A refused receipt keeps nothing and leaves its key free for the corrected one, a failed one likewise.
 * The races are real ones: a third connection holds the company's GRN number lock until both requests are seen waiting.
 * Fixture route: isaflow_schema_fixture (assertDisposable). Never skips.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';

vi.mock('@/lib/neon', async (orig) => (await import('./bank-idempotency.helpers')).neonWithFault(await orig()));

import { createGoodsReceivedTool as create } from '@/lib/mcp/tools/writeCreateGoodsReceived';
import goodsReceived from '../../pages/api/accounting/goods-received';
import { faults, resetFaults } from './bank-idempotency.helpers';
import { callRoute, dropBillFixture, seedBillFixture, type BillFixture } from './helpers/budgetBillFixture';
import { callRegistry, dropGrnExtras, dropMaintExtras, grnArgs, poState, seedQtyPo, type QtyPo } from './helpers/grnHarness';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 6 });
let f: BillFixture;
let g: BillFixture;

beforeAll(async () => {
  f = await seedBillFixture(pool, 'grn-key');
  g = await seedBillFixture(pool, 'grn-key-other');
  // One person in both companies: the keys must part on the company, not on who sent them.
  await pool.query("INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, 'owner')", [g.co, f.owner]);
}, 60_000);
beforeEach(() => resetFaults());
afterAll(async () => {
  try {
    for (const x of [f, g]) { await dropGrnExtras(pool, x); await dropMaintExtras(pool, x); await dropBillFixture(pool, x); }
    // Dropped with triggers off, so the company's delete does not cascade to its keys.
    expect((await pool.query('SELECT 1 FROM http_idempotency_keys WHERE company_id = ANY($1)', [[f.co, g.co]])).rowCount).toBe(0);
  } finally { await pool.end(); }
}, 60_000);

const key = () => crypto.randomUUID();
const line = (po: QtyPo, quantityReceived: unknown, index = 0) => ({ poItemId: po.items[index], quantityReceived, quantityRejected: 0 });
const bodyFor = (po: QtyPo, quantity: unknown, extra: Record<string, unknown> = {}) =>
  ({ purchaseOrderId: po.po, receivedDate: '2026-06-20', notes: null, items: [line(po, quantity)], ...extra });
const post = (body: unknown, k?: string, company = f) => callRoute(goodsReceived as never, company, f.owner, '/api/accounting/goods-received', body,
  { headers: k === undefined ? {} : { 'idempotency-key': k } });
type Result = Awaited<ReturnType<typeof post>>;
/** The answer as it goes over the wire (a Date and its ISO text are the same answer). */
const answer = (r: Result) => ({ status: r.statusCode, body: JSON.parse(JSON.stringify(r.body)) as unknown });
const noteId = (r: Result) => (r.body.data as { id: string }).id;
const newPo = (qty = 10, company = f) => seedQtyPo(pool, company, { lines: [{ qty, price: 5 }] });

/** Everything a receipt on `po` writes, and the keys the company holds. */
async function written(po: QtyPo, company = f) {
  const row = (await pool.query(
    `SELECT (SELECT count(*)::INT FROM goods_received_notes WHERE purchase_order_id = $1) AS notes,
            (SELECT COALESCE(sum(gi.quantity_received), 0)::FLOAT FROM grn_items gi JOIN goods_received_notes n ON n.id = gi.grn_id
              WHERE n.purchase_order_id = $1) AS noted,
            (SELECT count(*)::INT FROM audit_log WHERE company_id = $2 AND entity_type = 'goods_received_note'
                AND changes->'metadata'->>'purchase_order_id' = $1::TEXT) AS audited,
            (SELECT count(*)::INT FROM goods_received_notes WHERE company_id = $2) AS "companyNotes",
            (SELECT count(*)::INT FROM http_idempotency_keys WHERE company_id = $2) AS keys`, [po.po, company.co])).rows[0];
  return { ...(row as { notes: number; noted: number; audited: number; companyNotes: number; keys: number }), po: await poState(pool, po) };
}
const booked = async (po: QtyPo, company = f) => {
  const w = await written(po, company);
  return { notes: w.notes, noted: w.noted, audited: w.audited, received: w.po.received[0] };
};

/** Runs both requests while another connection holds the GRN number lock, and lets go once BOTH wait on a lock: they overlap for certain. */
async function together<T>(first: () => Promise<T>, second: () => Promise<T>): Promise<[T, T]> {
  const holder = await pool.connect();
  const waiting = async () => (await pool.query(
    "SELECT count(*)::INT AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")).rows[0].n as number;
  const until = async (n: number) => {
    for (const end = Date.now() + 4000; (await waiting()) < n;) {
      if (Date.now() > end) throw new Error(`${n} waiting requests expected`);
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  let both: Promise<[T, T]> | null = null;
  try {
    await holder.query('BEGIN');
    await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 620))', [f.co]);
    const a = first();
    a.catch(() => {});
    await until(1);
    both = Promise.all([a, second()]);
    both.catch(() => {});
    await until(2);
  } finally {
    await holder.query('ROLLBACK');
    holder.release();
  }
  return both!;
}

describe('the route: one key, one receipt', () => {
  it('two simultaneous requests with one key: one note, one quantity, both callers get the same answer', async () => {
    const po = await newPo();
    const k = key();
    const [a, b] = await together(() => post(bodyFor(po, 3), k), () => post(bodyFor(po, 3), k));
    expect(a.statusCode, JSON.stringify(a.body)).toBe(201);
    expect(answer(b)).toEqual(answer(a));
    expect([a.getHeader('idempotent-replayed'), b.getHeader('idempotent-replayed')]).toEqual([undefined, 'true']);
    expect(await booked(po)).toEqual({ notes: 1, noted: 3, audited: 1, received: 3 });
  });

  it('the same key again later: the first answer comes back and nothing is booked', async () => {
    const po = await newPo();
    const k = key();
    const first = await post(bodyFor(po, 3), k);
    expect(first.statusCode, JSON.stringify(first.body)).toBe(201);
    const before = await written(po);
    const again = await post(bodyFor(po, 3), k);
    expect(answer(again)).toEqual(answer(first));
    expect(again.getHeader('idempotent-replayed')).toBe('true');
    expect(await written(po)).toEqual(before);
    expect(before).toMatchObject({ notes: 1, noted: 3 });
  });

  it('the last receipt of an order sent twice answers the receipt, not "already received in full"', async () => {
    const po = await newPo(3);
    const k = key();
    const first = await post(bodyFor(po, 3), k);
    expect(answer(await post(bodyFor(po, 3), k))).toEqual(answer(first));
    expect(first.statusCode).toBe(201);
    expect(await poState(pool, po)).toEqual({ status: 'received', received: [3] });
  });

  it('two keys with the same body are two receipts, together and in turn', async () => {
    const po = await newPo(12);
    const [a, b] = await together(() => post(bodyFor(po, 3), key()), () => post(bodyFor(po, 3), key()));
    expect([a.statusCode, b.statusCode]).toEqual([201, 201]);
    expect(noteId(a)).not.toBe(noteId(b));
    expect(await booked(po)).toEqual({ notes: 2, noted: 6, audited: 2, received: 6 });
    for (const received of [9, 12]) {
      expect((await post(bodyFor(po, 3), key())).statusCode).toBe(201);
      expect((await poState(pool, po)).received).toEqual([received]);
    }
    expect((await post(bodyFor(po, 3), key())).statusCode).toBe(400); // the order allows no more
  });

  it('the same key with another body is refused and books nothing', async () => {
    const po = await newPo();
    const k = key();
    expect((await post(bodyFor(po, 3), k)).statusCode).toBe(201);
    const before = await written(po);
    for (const other of [bodyFor(po, 4), bodyFor(po, 3, { notes: 'second delivery' })]) {
      const r = await post(other, k);
      expect(r.statusCode).toBe(422);
      expect(r.body.error?.details).toHaveProperty('Idempotency-Key');
    }
    expect(await written(po)).toEqual(before);
  });

  it('the same key from another company is another request', async () => {
    const [mine, theirs] = [await newPo(), await newPo(10, g)];
    const k = key();
    const a = await post(bodyFor(mine, 3), k);
    const b = await post(bodyFor(theirs, 3), k, g);
    expect([a.statusCode, b.statusCode]).toEqual([201, 201]);
    expect(b.getHeader('idempotent-replayed')).toBeUndefined();
    expect(noteId(a)).not.toBe(noteId(b));
    expect(await booked(mine)).toEqual({ notes: 1, noted: 3, audited: 1, received: 3 });
    expect(await booked(theirs, g)).toEqual({ notes: 1, noted: 3, audited: 1, received: 3 });
  });
});

describe('the route: no key', () => {
  it.each([['no', undefined], ['an empty', ''], ['a malformed', 'not-a-uuid']])('%s key: refused, nothing written', async (_name, k) => {
    const po = await newPo();
    const before = await written(po);
    const r = await post(bodyFor(po, 3), k);
    expect(r.statusCode).toBe(422);
    expect(r.body.error?.details).toHaveProperty('Idempotency-Key');
    if (k === undefined) expect(r.body.error?.message).toMatch(/nothing was saved.*reload the page/i);
    expect(await written(po)).toEqual(before);
  });

  it('GET needs no key, and one that is sent claims nothing', async () => {
    const po = await newPo();
    const before = await written(po);
    for (const headers of [{}, { 'idempotency-key': key() }] as Array<Record<string, string>>) {
      const r = await callRoute(goodsReceived as never, f, f.owner, '/api/accounting/goods-received', undefined, { method: 'GET', headers });
      expect(r.statusCode).toBe(200);
    }
    expect(await written(po)).toEqual(before);
  });
});

describe('the route: a receipt that was not booked leaves its key free', () => {
  // Every refusal of receiveGoods the route can answer, with what the order looked like when it was refused.
  const refusals: Array<[name: string, status: number, body: (po: QtyPo, other: QtyPo) => unknown, poStatus?: string]> = [
    ['more than is outstanding', 400, (po) => bodyFor(po, 11)],
    ['one good line and one over', 400, (po) => bodyFor(po, 1, { items: [line(po, 1), line(po, 6, 1)] })],
    ['one good line and one of another order', 400, (po, other) => bodyFor(po, 1, { items: [line(po, 1), line(other, 1)] })],
    ['a line twice', 400, (po) => bodyFor(po, 1, { items: [line(po, 1), line(po, 1)] })],
    ['an unknown order', 404, (po) => bodyFor(po, 1, { purchaseOrderId: crypto.randomUUID() })],
    ['an order not approved yet', 400, (po) => bodyFor(po, 3), 'draft'],
    ['an order received in full', 400, (po) => bodyFor(po, 0, { items: [{ ...line(po, 0), quantityRejected: 1 }] }), 'received'],
    ['a bad date', 400, (po) => bodyFor(po, 3, { receivedDate: '2026-02-30' })],
    ['no lines', 400, (po) => bodyFor(po, 3, { items: [] })],
    ['a bad quantity', 400, (po) => bodyFor(po, 0.001)],
    ['no body', 400, () => null],
  ];

  it.each(refusals)('%s: nothing is written, and the same key books the corrected receipt once', async (_name, status, body, poStatus) => {
    const po = await seedQtyPo(pool, f, { lines: [{ qty: 10, price: 5 }, { qty: 5, price: 2 }] });
    const other = await newPo();
    const setStatus = (s: string) => pool.query('UPDATE purchase_orders SET status = $2 WHERE id = $1', [po.po, s]);
    if (poStatus) await setStatus(poStatus);
    const k = key();
    const before = await written(po);
    const refused = await post(body(po, other), k);
    expect(refused.statusCode, JSON.stringify(refused.body)).toBe(status);
    expect(await written(po)).toEqual(before); // the key too
    if (poStatus) await setStatus('approved');
    const good = await post(bodyFor(po, 3), k);
    expect(good.statusCode, JSON.stringify(good.body)).toBe(201);
    expect(good.getHeader('idempotent-replayed')).toBeUndefined();
    expect(await booked(po)).toEqual({ notes: 1, noted: 3, audited: 1, received: 3 });
  });

  it.each([['its line', /INSERT INTO grn_items/], ['the order status', /UPDATE purchase_orders po SET status/]])(
    'a request that fails after writing %s: the resend with the same key books once', async (_name, statement) => {
      const po = await newPo();
      const k = key();
      const before = await written(po);
      faults.afterSql = statement;
      expect((await post(bodyFor(po, 3), k)).statusCode).toBe(500);
      expect(faults.fired).toEqual([String(statement)]);
      expect(await written(po)).toEqual(before);
      expect((await post(bodyFor(po, 3), k)).statusCode).toBe(201);
      expect(await booked(po)).toEqual({ notes: 1, noted: 3, audited: 1, received: 3 });
    });

  it('a repeat waiting on a request that then fails books it, once', async () => {
    const po = await newPo();
    const k = key();
    faults.afterSql = /INSERT INTO grn_items/;
    const [a, b] = await together(() => post(bodyFor(po, 3), k), () => post(bodyFor(po, 3), k));
    expect([a.statusCode, b.statusCode]).toEqual([500, 201]);
    expect(await booked(po)).toEqual({ notes: 1, noted: 3, audited: 1, received: 3 });
  });
});

describe('MCP create_goods_received: one key, one receipt', () => {
  const call = (po: QtyPo, quantity: number, k?: string) =>
    callRegistry(pool, f, create, { ...grnArgs(po, [[0, quantity]]), ...(k === undefined ? {} : { idempotency_key: k }) });

  it('two simultaneous calls with one key: one note, one quantity, both callers get the same answer', async () => {
    const po = await newPo();
    const k = key();
    const [a, b] = await together(() => call(po, 3, k), () => call(po, 3, k));
    expect(a.isError, a.text).toBe(false);
    expect(b).toEqual(a);
    expect(await booked(po)).toEqual({ notes: 1, noted: 3, audited: 1, received: 3 });
  });

  it('the same key again later answers the first note; another body is refused; no key is refused', async () => {
    const po = await newPo();
    const k = key();
    const first = await call(po, 3, k);
    expect(first.isError, first.text).toBe(false);
    expect(await call(po, 3, k)).toEqual(first);
    expect((await call(po, 4, k)).isError).toBe(true);
    expect((await call(po, 3)).isError).toBe(true);
    expect(await booked(po)).toEqual({ notes: 1, noted: 3, audited: 1, received: 3 });
  });

  it('two keys with the same body are two receipts, together', async () => {
    const po = await newPo();
    const [a, b] = await together(() => call(po, 3, key()), () => call(po, 3, key()));
    expect([a.isError, b.isError]).toEqual([false, false]);
    expect(await booked(po)).toEqual({ notes: 2, noted: 6, audited: 2, received: 6 });
  });
});
