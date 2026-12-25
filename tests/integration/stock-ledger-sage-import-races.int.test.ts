/**
 * A Sage item import at the same time as goods receipts of the same tracked items (Phase C1; docs/design/items-inventory-po-mcp.md rules 1, 4
 * and 10), real PostgreSQL, real transactions: the whole migration runner (dry run, then live) against a receipt and against a cancel, each
 * started first in turn, both past their lock limits, and all at once. Whatever the order: the quantity on hand is the sum of the movements,
 * every receipt has exactly its own movements, and the import changes prices and never a quantity or the tracking.
 * Fixture route: isaflow_schema_fixture (assertDisposable). Never skips.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool, type PoolClient } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { dropBillFixture, openRequest, seedBillFixture, type BillFixture } from './helpers/budgetBillFixture';
import { callTool, dropGrnExtras, dropMaintExtras, grnArgs, type QtyPo } from './helpers/grnHarness';
import { waitUntilAnotherBlockedBy } from './helpers/lockWait';
import { exportFile, parsedExport } from './helpers/sageMigrationWorld';
import { dropStock, seedItemPo } from './helpers/stockWorld';
import { createGoodsReceivedTool as create } from '@/lib/mcp/tools/writeCreateGoodsReceived';
import { cancelGoodsReceivedTool as cancel } from '@/lib/mcp/tools/writeCancelGoodsReceived';
import type { McpToolContext } from '@/lib/mcp/types';
import { runSageMigration } from '@/modules/accounting/services/sage-migration/sageMigrationRunner';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 16 });
let f: BillFixture;
let po: QtyPo;
let ids: string[]; // the two tracked items the import updates, in the PO's line order
let price = 100;

type Hook = (importPid: number) => Promise<void>;
/** `pool` for the runner, with a stop in the transaction of the LIVE item batch: before it takes any lock (`start`), or before its COMMIT. */
function atLiveBatch(on: { start?: Hook; commit?: Hook }): Pool {
  let started = false;
  const live = (p: unknown) => typeof p === 'string' && p.includes(':sage-mig-item-') && !p.endsWith('-dry');
  return { options: pool.options, connect: async () => {
    const client = await pool.connect();
    const pid = (client as PoolClient & { processID: number }).processID;
    let mine = false;
    return new Proxy(client, { get(target, prop) {
      if (prop === 'query') return async (...args: unknown[]) => {
        if (!started && Array.isArray(args[1]) && args[1].some(live)) { started = mine = true; await on.start?.(pid); }
        if (args[0] === 'COMMIT' && mine) { mine = false; await on.commit?.(pid); }
        return (target.query as (...a: unknown[]) => Promise<unknown>)(...args);
      };
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    } });
  } } as unknown as Pool;
}

/** The export's first two physical items at a new price each run, so every import updates both; the export gives each a QuantityOnHand. */
function importNow(on: { start?: Hook; commit?: Hook } = {}) {
  const page = exportFile().Items as { $resources: Array<Record<string, unknown>> };
  const rows = page.$resources.filter((r) => r.Physical === true).slice(0, 2).map((r) => ({ ...r, PriceExclusive: price, QuantityOnHand: 777 }));
  return runSageMigration(atLiveBatch(on), parsedExport({ Items: rows }), { companyId: f.co, userId: f.owner, live: true, liveWithoutCounts: true, allowDifferences: true });
}
const receive = (a: number, b: number) => callTool(pool, f, create, grnArgs(po, [[0, a], [1, b]]));
const received = async (a: number, b: number) => { const r = await receive(a, b); expect(r.isError, r.text).toBe(false); return String(r.body.grn_id); };
const undo = (grn_id: string) => callTool(pool, f, cancel, { grn_id, reason: 'import race' });
const settle = <T>(p: Promise<T>) => p.then((value) => ({ value, err: undefined }), (err: Error & { code?: string }) => ({ value: undefined, err }));

/** What the books hold, after checking that nothing disagrees: the quantities, the movements of each note, and the price the import set. */
async function books() {
  const items = (await pool.query(`SELECT trim_scale(i.current_qty)::text AS q, i.inventory_tracked AS t, trim_scale(i.opening_qty)::text AS o, i.selling_price_excl::float AS price,
      COALESCE((SELECT trim_scale(sum(CASE movement_type WHEN 'grn' THEN quantity WHEN 'grn_reversal' THEN -quantity END)) FROM stock_movements WHERE item_id = i.id), 0)::text AS sum
    FROM items i WHERE i.company_id = $1 ORDER BY array_position($2::uuid[], i.id)`, [f.co, ids])).rows;
  for (const i of items) expect(i).toMatchObject({ q: i.sum, t: true, o: '0' });
  // Each line of each note: one movement of its quantity, and one reversal when the note is cancelled. Nothing else moved.
  const lines = (await pool.query(`SELECT g.status = 'cancelled' AS cancelled, trim_scale(gi.quantity_received)::text AS q,
      (SELECT array_agg(m.movement_type || ' ' || trim_scale(m.quantity) ORDER BY m.movement_type) FROM stock_movements m WHERE m.reference_id = g.id AND m.item_id = pi.item_id) AS moved
    FROM goods_received_notes g JOIN grn_items gi ON gi.grn_id = g.id JOIN po_items pi ON pi.id = gi.po_item_id WHERE g.company_id = $1 AND gi.quantity_received > 0`, [f.co])).rows;
  for (const l of lines) expect(l.moved).toEqual(l.cancelled ? [`grn ${l.q}`, `grn_reversal ${l.q}`] : [`grn ${l.q}`]);
  const total = lines.reduce((n, l) => n + l.moved.length, 0);
  expect((await pool.query('SELECT count(*)::int AS n FROM stock_movements WHERE company_id = $1', [f.co])).rows[0].n).toBe(total);
  const onPo = (await pool.query('SELECT trim_scale(quantity_received)::text AS q FROM po_items WHERE purchase_order_id = $1 ORDER BY sort_order', [po.po])).rows.map((r) => r.q);
  expect(onPo).toEqual(items.map((i) => i.q));
  return { q: items.map((i) => Number(i.q)), prices: items.map((i) => i.price), notes: lines.length / 2 };
}

beforeAll(async () => {
  f = await seedBillFixture(pool, 'stock-sage-race');
  expect((await importNow()).status).toBe('completed');
  ids = (await pool.query('UPDATE items SET inventory_tracked = true WHERE company_id = $1 RETURNING id', [f.co])).rows.map((r) => String(r.id)).sort();
  expect(ids).toHaveLength(2);
  po = await seedItemPo(pool, f, ids, 100_000);
}, 60_000);
afterAll(async () => {
  try {
    await dropGrnExtras(pool, f); await dropStock(pool, f);
    await pool.query('DELETE FROM mcp_tool_calls WHERE company_id = $1', [f.co]);
    await dropMaintExtras(pool, f); await pool.query('DELETE FROM item_categories WHERE company_id = $1', [f.co]); await dropBillFixture(pool, f);
  } finally { await pool.end(); }
}, 60_000);

describe.each(['receipt', 'cancel'] as const)('a Sage import and a %s of the same tracked items', (kind) => {
  /** The call under test and what it does to the two quantities. */
  async function call() {
    const grn = kind === 'cancel' ? await received(4, 6) : null;
    const before = await books();
    const [a, b] = grn ? [-4, -6] : [2.5, 3];
    return { before, after: [before.q[0]! + a!, before.q[1]! + b!], notes: before.notes + (grn ? 0 : 1),
      tool: grn ? cancel : create, args: grn ? { grn_id: grn, reason: 'import race' } : grnArgs(po, [[0, 2.5], [1, 3]]) };
  }

  it('the import first: the call waits for it, and both are whole', async () => {
    const c = await call(); price += 1;
    let waiting: ReturnType<typeof callTool> | undefined;
    const report = await importNow({ commit: async (pid) => { waiting = callTool(pool, f, c.tool, c.args); await waitUntilAnotherBlockedBy(pool, [pid]); } });
    const r = await waiting!;
    expect(r.isError, r.text).toBe(false);
    expect(report.status).toBe('completed');
    expect(await books()).toEqual({ q: c.after, prices: [price, price], notes: c.notes });
  }, 40_000);

  it('the call first: the import waits for it, and both are whole', async () => {
    const c = await call(); price += 1;
    const req = await openRequest(pool, f, f.owner);
    try {
      const ctx = { userId: f.owner, companyId: f.co, scopes: ['write:invoices'], tokenJti: 'jti', oauthAppId: null, companyRole: 'owner' } as unknown as McpToolContext;
      let blocked: Promise<void> | undefined;
      const importing = importNow({ start: async () => {
        const out = await req.run(() => c.tool.handler({ idempotency_key: crypto.randomUUID(), ...c.args }, ctx));
        expect(out.isError, out.content[0]!.text).toBeFalsy();
        blocked = waitUntilAnotherBlockedBy(pool, [req.pid]).then(() => req.commit());
      } });
      const report = await importing;
      await blocked;
      expect(report.status).toBe('completed');
    } finally { await req.rollback(); }
    expect(await books()).toEqual({ q: c.after, prices: [price, price], notes: c.notes });
  }, 40_000);

  it('the import holds the items past the call\'s limit: the call is refused as retryable with nothing written, and works when sent again', async () => {
    const c = await call(); price += 1;
    let out: Awaited<ReturnType<typeof settle<Awaited<ReturnType<typeof callTool>>>>> | undefined;
    const report = await importNow({ commit: async () => {
      out = await settle(callTool(pool, f, c.tool, c.args));
      expect(await books()).toEqual(c.before);
    } });
    expect(report.status).toBe('completed');
    expect(out!.err?.code ?? out!.value!.text).toMatch(/LOCK_TIMEOUT|[Rr]etry|try again/);
    const again = await callTool(pool, f, c.tool, c.args);
    expect(again.isError, again.text).toBe(false);
    expect(await books()).toEqual({ q: c.after, prices: [price, price], notes: c.notes });
  }, 40_000);

  it('the call holds the items past the import\'s limit: the import stops with nothing of the batch written, and completes when run again', async () => {
    const c = await call(); price += 1;
    const req = await openRequest(pool, f, f.owner);
    let stopped: Awaited<ReturnType<typeof settle<Awaited<ReturnType<typeof importNow>>>>>;
    try {
      const ctx = { userId: f.owner, companyId: f.co, scopes: ['write:invoices'], tokenJti: 'jti', oauthAppId: null, companyRole: 'owner' } as unknown as McpToolContext;
      stopped = await settle(importNow({ start: async () => { await req.run(() => c.tool.handler({ idempotency_key: crypto.randomUUID(), ...c.args }, ctx)); } }));
      expect(await books()).toEqual(c.before); // neither the open call nor anything of the import
      await req.commit();
    } finally { await req.rollback(); }
    expect(stopped.value?.status ?? stopped.err?.name).not.toBe('completed');
    expect(JSON.stringify(stopped.value ?? String(stopped.err?.message))).toMatch(/lock/i);
    expect(await books()).toEqual({ q: c.after, prices: c.before.prices, notes: c.notes });
    expect((await importNow()).status).toBe('completed');
    expect(await books()).toEqual({ q: c.after, prices: [price, price], notes: c.notes });
  }, 60_000);
});

it('imports, receipts and cancels all at once: no receipt or movement is lost or doubled', async () => {
  for (let round = 0; round < 5; round++) {
    const old = [await received(1, 2), await received(3, 4)];
    const before = await books(); price += 1;
    const [report, ...calls] = await Promise.all([importNow(), ...old.map((id) => undo(id)), receive(5, 6), receive(0.25, 0.75), receive(7, 8)]);
    for (const r of calls) expect(r.isError, r.text).toBe(false);
    expect(report.status).toBe('completed');
    expect(await books()).toEqual({ q: [before.q[0]! - 4 + 12.25, before.q[1]! - 6 + 14.75], prices: [price, price], notes: before.notes + 3 });
  }
}, 90_000);
