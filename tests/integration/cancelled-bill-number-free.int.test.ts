/**
 * Migration 1074: a cancelled bill that a person typed (no external_ref) frees its supplier invoice number, so the
 * bill can be entered again under the number on the supplier's paper. A cancelled bill from another system keeps
 * 987's protection against a resend. Real database, app_user for the MCP calls; synthetic values only.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { createSupplierInvoice } from '@/modules/accounting/services/ap/supplierInvoiceService';
import { getSupplierInvoices } from '@/modules/accounting/services/ap/supplierInvoiceQueryService';
import { importSupplierInvoices } from '@/modules/accounting/services/core/sageSupplierInvoiceImportService';
import { commitAPInvoice } from '@/modules/admin/services/sageMigrationCommitService';
import { findDuplicate } from '@/modules/accounting/services/intercompany/acceptContext';
import { findDuplicate as findCaptureDuplicate } from '@/modules/accounting/services/capture/captureDeduplicationService';
import { softDelete, undoDelete } from '@/modules/accounting/services/core/softDeleteService';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { as, cleanupWorld, itemsWorld, key, type ItemsWorld } from './helpers/itemsWorld';
import { body, text } from './helpers/mcpBudgetFixture';
import { inTx, type Fixture } from './helpers/l1FifoFixture';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 6 });
const SCOPES = ['read:invoices', 'write:invoices', 'write:post', 'read:contacts'];

let w: ItemsWorld;
let fx: Fixture;
let seq = 0;
const next = () => `CBN-${++seq}`;

beforeAll(async () => {
  w = await itemsWorld(pool);
  fx = { pool, companyId: w.a.u.homeCompanyId, userId: w.a.u.userId } as Fixture;
}, 120000);
afterAll(async () => {
  try {
    await pool.query('DELETE FROM sage_supplier_invoices WHERE company_id = $1', [fx.companyId]);
    await cleanupWorld(pool, w);
  } finally { await pool.end(); }
}, 120000);

const create = (number: string, unitPrice = 100) => inTx(fx, () => createSupplierInvoice(fx.companyId, {
  supplierId: w.a.supplier, invoiceNumber: number, invoiceDate: '2026-11-10',
  items: [{ description: 'x', quantity: 1, unitPrice }],
}, fx.userId));
const call = (name: string, args: Record<string, unknown>) => as(pool, w.a).run(name, args, SCOPES);
const mcpArgs = (number: string, extra: Record<string, unknown> = {}) => ({
  supplier_id: w.a.supplier, invoice_number: number, invoice_date: '2026-11-10',
  lines: [{ description: 'x', quantity: 1, unit_price: 100 }], idempotency_key: key(), ...extra,
});
const cancel = async (id: string) => {
  const r = await call('cancel_supplier_invoice', { invoice_id: id, idempotency_key: key() });
  expect(r.isError, text(r)).toBeFalsy();
};
const rows = async (number: string) => (await pool.query(
  'SELECT id, status, sage_invoice_id FROM supplier_invoices WHERE company_id = $1 AND invoice_number = $2 ORDER BY created_at',
  [fx.companyId, number])).rows as Array<{ id: string; status: string; sage_invoice_id: string | null }>;
/** A cancelled bill and then a live one under the same number. */
async function cancelledThenLive(number: string): Promise<{ old: string; live: string }> {
  const old = (await create(number, 50)).id;
  await cancel(old);
  return { old, live: (await create(number)).id };
}
const TAKEN = /uq_supplier_invoices_supplier_number/;

describe('a cancelled bill typed by a person frees its number', () => {
  it('two live bills under one number are still refused', async () => {
    const n = next();
    await create(n);
    await expect(create(n)).rejects.toThrow(TAKEN);
  });

  it('a cancelled bill and a new one are allowed, and so are two cancelled and one live; a third live is not', async () => {
    const n = next();
    const { live } = await cancelledThenLive(n);
    await cancel(live);
    await create(n);
    expect((await rows(n)).map((r) => r.status)).toEqual(['cancelled', 'cancelled', 'draft']);
    await expect(create(n)).rejects.toThrow(TAKEN);
  });

  it('a row with no status still holds its number', async () => {
    const n = next();
    const id = (await create(n)).id;
    await pool.query('UPDATE supplier_invoices SET status = NULL WHERE id = $1', [id]);
    await expect(create(n)).rejects.toThrow(TAKEN);
  });

  it('two people re-entering at the same moment get one bill', async () => {
    const n = next();
    await cancel((await create(n)).id);
    const out = await Promise.allSettled([create(n), create(n)]);
    expect(out.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
    expect((await rows(n)).filter((r) => r.status === 'draft')).toHaveLength(1);
  });
});

describe('a bill from another system keeps its number when cancelled', () => {
  it('a resend of the same source document is still refused', async () => {
    const n = next();
    const source = { external_system: 'sage', external_ref: `ref-${n}` };
    const first = await call('create_supplier_invoice', mcpArgs(n, source));
    await cancel(String(body(first).id));
    const again = await call('create_supplier_invoice', mcpArgs(n, source));
    expect(again.isError).toBe(true);
    expect((await rows(n))).toHaveLength(1);
  });

  it('a replayed idempotency key answers with the first bill and creates nothing', async () => {
    const n = next();
    const args = mcpArgs(n);
    const first = String(body(await call('create_supplier_invoice', args)).id);
    await cancel(first);
    expect(String(body(await call('create_supplier_invoice', args)).id)).toBe(first);
    expect(await rows(n)).toHaveLength(1);
  });
});

describe('the other places a number is judged (1074)', () => {
  it('capture: a re-scan of the replacement\'s document is not a duplicate of the cancelled bill, exact or similar', async () => {
    const n = next();
    // An amount no other bill here has, so the similar-match arm can only find this one.
    const id = (await create(n, 4000)).id;
    const scan = (number: string) => inTx(fx, () => findCaptureDuplicate(fx.companyId, w.a.supplier, number, 4600, '2026-11-10', null));
    expect((await scan(n))?.supplierInvoiceId).toBe(id);
    expect((await scan(`${n}x`))?.supplierInvoiceId).toBe(id);
    await cancel(id);
    expect(await scan(n)).toBeNull();
    expect(await scan(`${n}x`)).toBeNull();
  });

  it('the Sage staging import marks a row imported against its cancelled bill and creates nothing', async () => {
    const n = next();
    const old = (await create(n)).id;
    await cancel(old);
    await pool.query(
      `INSERT INTO sage_supplier_invoices (company_id, sage_id, invoice_number, supplier_name, invoice_date, total_amount)
       SELECT company_id, $2, invoice_number, 'IA supplier', '2026-11-10', total_amount FROM supplier_invoices
        WHERE id = $3 AND company_id = $1`, [fx.companyId, `sg-${n}`, old]);
    const run = await inTx(fx, () => importSupplierInvoices(fx.companyId, fx.userId));
    expect(run.failed).toBe(0);
    expect(await rows(n)).toHaveLength(1);
    const [staged] = (await pool.query('SELECT migration_status, gl_supplier_invoice_id FROM sage_supplier_invoices WHERE sage_id = $1', [`sg-${n}`])).rows;
    expect(staged).toEqual({ migration_status: 'imported', gl_supplier_invoice_id: old });
  });

  it('restoring a deleted bill whose number was reused is refused in words, and it stays deleted', async () => {
    const n = next();
    const old = (await create(n)).id;
    await inTx(fx, () => softDelete(fx.companyId, 'supplier_invoice', old, fx.userId, { allowReversal: true }));
    await create(n);
    await expect(inTx(fx, () => undoDelete(fx.companyId, 'supplier_invoice', old, fx.userId, { allowReversal: true })))
      .rejects.toThrow(/another bill with this invoice number/);
    const [row] = (await pool.query('SELECT deleted_at FROM supplier_invoices WHERE id = $1', [old])).rows;
    expect(row.deleted_at).not.toBeNull();
  });
});

describe('lookups by number skip the freed bill', () => {
  it('a draft can be renumbered to a freed number', async () => {
    const n = next();
    await cancel((await create(n)).id);
    const draft = (await create(next())).id;
    const r = await call('update_supplier_invoice', { invoice_id: draft, invoice_number: n, idempotency_key: key() });
    expect(r.isError, text(r)).toBeFalsy();
  });

  it('neither the freed bill nor its replacement is flagged a possible duplicate', async () => {
    const n = next();
    const { old, live } = await cancelledThenLive(n);
    const list = await inTx(fx, () => getSupplierInvoices(fx.companyId, { limit: 200 }));
    const flags = list.invoices.filter((i) => i.id === old || i.id === live).map((i) => i.isPossibleDuplicate);
    expect(flags).toEqual([false, false]);
    const filtered = await inTx(fx, () => getSupplierInvoices(fx.companyId, { limit: 200, possibleDuplicate: true }));
    expect(filtered.invoices.filter((i) => i.id === old || i.id === live)).toHaveLength(0);
  });

  it('the Sage staging import adopts the live bill, not the cancelled one', async () => {
    const n = next();
    const { old, live } = await cancelledThenLive(n);
    await pool.query(
      `INSERT INTO sage_supplier_invoices (company_id, sage_id, invoice_number, supplier_name, invoice_date, total_amount)
       SELECT company_id, $2, invoice_number, 'IA supplier', '2026-11-10', total_amount FROM supplier_invoices
        WHERE id = $3 AND company_id = $1`, [fx.companyId, `sg-${n}`, live]);
    const run = await inTx(fx, () => importSupplierInvoices(fx.companyId, fx.userId));
    expect(run.failed).toBe(0);
    const stamped = (await rows(n)).filter((r) => r.sage_invoice_id === `sg-${n}`).map((r) => r.id);
    expect(stamped).toEqual([live]);
    expect(old).not.toBe(live);
  });

  it('the Sage API commit and the intercompany duplicate check answer the live bill', async () => {
    const n = next();
    const { live } = await cancelledThenLive(n);
    const committed = await inTx(fx, () => commitAPInvoice(fx.companyId, fx.userId, { invoiceNumber: n } as never));
    expect(committed).toEqual({ invoiceId: live, created: false });
    const dup = await inTx(fx, () => findDuplicate(fx.companyId, { supplierId: w.a.supplier } as never,
      { kind: 'invoice', number: n } as never, fx.companyId));
    expect(dup?.id).toBe(live);
  });

  it('the intercompany duplicate check finds nothing when only the freed bill has the number', async () => {
    const n = next();
    await cancel((await create(n)).id);
    const dup = await inTx(fx, () => findDuplicate(fx.companyId, { supplierId: w.a.supplier } as never,
      { kind: 'invoice', number: n } as never, fx.companyId));
    expect(dup).toBeNull();
  });
});
