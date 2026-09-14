/**
 * R-078 — what happens to billed time when its invoice never issues.
 *
 * Both invoicing paths create a DRAFT invoice. While it is draft the time is
 * WIP (r078-wip-until-issued) but must not be billable again — a second
 * invoice for the same hours would double-bill the client. Cancelling the draft
 * (terminal: nothing un-cancels an invoice) releases the time: it is WIP and
 * billable again, on the practice path and the legacy route alike.
 *
 * A soft-delete cannot release it: the delete can be undone at any time
 * (soft-delete.ts — no purge is wired), and an undo after a re-bill would put
 * the same hours on two live invoices. So the delete of an invoice carrying
 * billed time is refused and names cancel instead; an invoice with no billed
 * time still deletes.
 */
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { Pool, type PoolClient } from 'pg';
import type { NextApiRequest, NextApiResponse } from 'next';
import { als } from '../../src/lib/als';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';

vi.mock('@/lib/auth', () => ({ withAuth: (h: unknown) => h, withWriteAccess: (h: unknown) => h }));
vi.mock('@/lib/auth/withCsrf', () => ({ withCsrf: (h: unknown) => h }));
vi.mock('@/lib/api-error-handler', () => ({ withErrorHandler: (h: unknown) => h }));

const { default: legacyRoute } = await import('../../pages/api/accounting/time-entries-invoice');
const { ensureDocumentNumbers } = await import('../../src/modules/accounting/services/core/companySettingsService');
const { generateWipInvoice, getWipByClient } = await import('../../src/modules/accounting/services/practice/practiceWipService');
const { cancelCustomerInvoice } = await import('../../src/modules/accounting/services/ar/customerInvoiceCancelService');
const { softDelete } = await import('../../src/modules/accounting/services/core/softDeleteService');
const { SoftDeleteRefusalError } = await import('../../src/modules/accounting/services/core/softDeleteErrors');
const { getUninvoicedEntries } = await import('../../src/modules/accounting/services/reports/timeTrackingReportService');

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const company = crypto.randomUUID();
const user = crypto.randomUUID();
const customer = crypto.randomUUID();
const practiceClient = crypto.randomUUID();

const ctxFor = (client: PoolClient) =>
  ({ client, userId: user, companyId: company, claims: {} } as unknown as Parameters<typeof als.run>[0]);

async function inTx<T>(fn: () => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await als.run(ctxFor(client), fn);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

async function seedEntry(approvedAt: 'now' | 'undated' = 'now'): Promise<string> {
  const id = crypto.randomUUID();
  await pool.query(
    `INSERT INTO time_entries(id,company_id,user_id,task_description,entry_date,hours,rate,billable,invoiced,status,
                              practice_client_id,customer_id,applied_rate,line_total,origin,approved_at)
     VALUES($1,$2,$3,'Audit fieldwork','2026-02-05',2,250,true,false,'approved',$4,$5,250,500,'manual',
            CASE WHEN $6 THEN NOW() END)`,
    [id, company, user, practiceClient, customer, approvedAt === 'now']);
  return id;
}

const bill = (entryId: string) => inTx(() => generateWipInvoice(company, user, {
  practiceClientId: practiceClient, timeEntryIds: [entryId],
}));

async function legacyBill(entryId: string): Promise<number> {
  const res = { statusCode: 200 } as unknown as NextApiResponse & { statusCode: number };
  res.status = vi.fn((c: number) => { res.statusCode = c; return res; }) as never;
  res.json = vi.fn(() => res) as never;
  res.setHeader = vi.fn(() => res) as never;
  const req = { method: 'POST', user: { id: user }, companyId: company,
    body: { timeEntryIds: [entryId], customerId: customer } } as unknown as NextApiRequest;
  await inTx(() => legacyRoute(req, res) as Promise<void>);
  return res.statusCode;
}

async function boardEntry(entryId: string) {
  const rows = await inTx(() => getWipByClient(company));
  return rows.flatMap((r) => r.entries).find((e) => e.id === entryId);
}

const entryInvoice = async (entryId: string) =>
  String((await pool.query('SELECT invoice_id FROM time_entries WHERE id=$1', [entryId])).rows[0].invoice_id);

beforeAll(async () => {
  await pool.query('INSERT INTO companies(id,name) VALUES($1,$2)', [company, 'R078 release fixture']);
  await pool.query("INSERT INTO users(id,email,role,is_active) VALUES($1,$2,'admin',true)", [user, `${user}@test.local`]);
  await pool.query('INSERT INTO customers(id,company_id,name) VALUES($1,$2,$3)', [customer, company, 'R078 customer']);
  await pool.query(
    `INSERT INTO practice_clients(id,company_id,legal_name,billing_model,status,link_customer_id)
     VALUES($1,$2,'R078 practice client','hourly','active',$3)`, [practiceClient, company, customer]);
  await ensureDocumentNumbers(company);
});

afterAll(async () => {
  try {
    await pool.query('UPDATE time_entries SET invoice_id=NULL WHERE company_id=$1', [company]);
    await pool.query('DELETE FROM customer_invoice_items WHERE invoice_id IN (SELECT id FROM customer_invoices WHERE company_id=$1)', [company]);
    await pool.query('DELETE FROM customer_invoices WHERE company_id=$1', [company]);
    for (const t of ['time_entries', 'practice_clients', 'company_document_numbers', 'customers']) {
      await pool.query(`DELETE FROM ${t} WHERE company_id=$1`, [company]);
    }
    await pool.query('DELETE FROM companies WHERE id=$1', [company]);
    await pool.query('DELETE FROM users WHERE id=$1', [user]);
  } finally { await pool.end(); }
});

it('time on a draft invoice is WIP, held by that invoice, and cannot be billed again', async () => {
  const entry = await seedEntry();
  const first = await bill(entry);
  expect(await boardEntry(entry)).toMatchObject({ held: true, heldByInvoiceNumber: first.invoiceNumber });
  await expect(bill(entry)).rejects.toThrow('no eligible approved time entries');
  expect(await legacyBill(entry)).toBe(400);
  expect(await entryInvoice(entry)).toBe(first.invoiceId);
});

it('cancelling the draft releases the time: WIP, selectable, and billable again on the practice path', async () => {
  const entry = await seedEntry();
  const first = await bill(entry);
  await inTx(() => cancelCustomerInvoice(company, first.invoiceId, user));
  expect(await boardEntry(entry)).toMatchObject({ held: false, heldByInvoiceNumber: null });
  const second = await bill(entry);
  expect(second.invoiceId).not.toBe(first.invoiceId);
  expect(await entryInvoice(entry)).toBe(second.invoiceId);
  expect(await boardEntry(entry)).toMatchObject({ held: true, heldByInvoiceNumber: second.invoiceNumber });
});

it('time approved with no approved_at (the pre-2026-09-10 approve path) is held, released and re-billable too', async () => {
  const entry = await seedEntry('undated');
  expect(await boardEntry(entry)).toMatchObject({ held: false });
  const first = await bill(entry);
  expect(await boardEntry(entry)).toMatchObject({ held: true, heldByInvoiceNumber: first.invoiceNumber });
  await inTx(() => cancelCustomerInvoice(company, first.invoiceId, user));
  expect(await boardEntry(entry)).toMatchObject({ held: false, heldByInvoiceNumber: null });
  const second = await bill(entry);
  expect(await entryInvoice(entry)).toBe(second.invoiceId);
  await expect(bill(entry)).rejects.toThrow('no eligible approved time entries');
});

it('cancelling releases the time to the legacy route too', async () => {
  const entry = await seedEntry();
  const first = await bill(entry);
  const picker = async () => (await getUninvoicedEntries(company, customer)).map((e) => e.id);
  expect(await picker()).not.toContain(entry);
  await inTx(() => cancelCustomerInvoice(company, first.invoiceId, user));
  expect(await picker()).toContain(entry);
  expect(await legacyBill(entry)).toBe(201);
  expect(await picker()).not.toContain(entry);
  expect(await entryInvoice(entry)).not.toBe(first.invoiceId);
  // Now held by the legacy draft: neither path takes it again.
  expect(await legacyBill(entry)).toBe(400);
  await expect(bill(entry)).rejects.toThrow('no eligible approved time entries');
});

it('soft-deleting a draft that carries billed time is refused — cancel is the way back to WIP', async () => {
  const entry = await seedEntry();
  const first = await bill(entry);
  await expect(inTx(() => softDelete(company, 'customer_invoice', first.invoiceId, user)))
    .rejects.toBeInstanceOf(SoftDeleteRefusalError);
  const row = await pool.query('SELECT deleted_at FROM customer_invoices WHERE id=$1', [first.invoiceId]);
  expect(row.rows[0].deleted_at).toBeNull();
});

it('an invoice with no billed time still soft-deletes, and so does a cancelled one', async () => {
  const plain = crypto.randomUUID();
  await pool.query(
    `INSERT INTO customer_invoices(id,company_id,invoice_number,customer_id,client_id,invoice_date,subtotal,tax_amount,
       total_amount,amount_paid,status,created_by)
     VALUES($1,$2,'R078-PLAIN',$3,$3,CURRENT_DATE,100,15,115,0,'draft',$4)`, [plain, company, customer, user]);
  await inTx(() => softDelete(company, 'customer_invoice', plain, user));
  const entry = await seedEntry();
  const first = await bill(entry);
  await inTx(() => cancelCustomerInvoice(company, first.invoiceId, user));
  await inTx(() => softDelete(company, 'customer_invoice', first.invoiceId, user));
  const rows = await pool.query('SELECT count(*)::int AS n FROM customer_invoices WHERE id = ANY($1) AND deleted_at IS NOT NULL',
    [[plain, first.invoiceId]]);
  expect(rows.rows[0].n).toBe(2);
});
