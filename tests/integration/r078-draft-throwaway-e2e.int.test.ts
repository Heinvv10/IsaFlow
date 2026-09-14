/**
 * R-078 — the commonest real case, end to end through the routes: a user bills
 * time to a draft invoice and then wants to throw the draft away.
 *
 *   1. bill the entry from the WIP board        POST practice/wip/invoice   -> 201, draft
 *   2. try to delete the draft                  POST soft-delete            -> 400, names cancel
 *   3. cancel it (the UI offers Cancel Invoice   POST customer-invoices-detail
 *      for draft, pending, approved, sent,            { action: 'cancel' }   -> 200
 *      overdue — useCustomerInvoiceActions)
 *   4. bill it again                            POST practice/wip/invoice   -> 201
 *   5. bill it a third time                     POST practice/wip/invoice   -> 400
 *   6. the second invoice is issued             (status -> approved)
 *
 * At EVERY step every WIP consumer — the WIP ageing, the revenue pipeline, the
 * WIP board (and through it the MCP wip_report) and the job-cost unbilled
 * figure — must say the same thing about the entry: in WIP at steps 1-5 (a
 * draft and a cancelled invoice are both out of the ageing), out at step 6.
 * The board's `held` flag is what changes: held on a draft, free after the
 * cancel, held again on the second draft.
 */
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { Pool, type PoolClient } from 'pg';
import type { NextApiRequest, NextApiResponse } from 'next';
import { als } from '../../src/lib/als';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';

vi.mock('@/lib/auth', () => ({ withAuth: (h: unknown) => h, withWriteAccess: (h: unknown) => h }));
vi.mock('@/lib/auth/withCsrf', () => ({ withCsrf: (h: unknown) => h }));
vi.mock('@/lib/api-error-handler', () => ({ withErrorHandler: (h: unknown) => h }));

type Handler = (req: NextApiRequest, res: NextApiResponse) => unknown;
const { default: wipInvoiceRoute } = await import('../../pages/api/accounting/practice/wip/invoice') as { default: Handler };
const { default: softDeleteRoute } = await import('../../pages/api/accounting/soft-delete') as { default: Handler };
const { default: invoiceDetailRoute } = await import('../../pages/api/accounting/customer-invoices-detail') as { default: Handler };
const { ensureDocumentNumbers } = await import('../../src/modules/accounting/services/core/companySettingsService');
const { getWipByClient } = await import('../../src/modules/accounting/services/practice/practiceWipService');
const { getWipAging, getRevenuePipeline } = await import('../../src/modules/accounting/services/practice/practiceReportsService');
const { getJobCostReport } = await import('../../src/modules/accounting/services/practice/jobCostService');

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const company = crypto.randomUUID();
const user = crypto.randomUUID();
const customer = crypto.randomUUID();
const practiceClient = crypto.randomUUID();
const entry = crypto.randomUUID();
const VALUE = 500;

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

/** One request, the way withAuth runs it: one transaction, COMMIT below 500. */
async function call(route: Handler, method: string, body: Record<string, unknown>) {
  const res = { statusCode: 200, body: undefined as unknown } as unknown as NextApiResponse & { statusCode: number; body: unknown };
  res.status = vi.fn((c: number) => { res.statusCode = c; return res; }) as never;
  res.json = vi.fn((b: unknown) => { res.body = b; return res; }) as never;
  res.setHeader = vi.fn(() => res) as never;
  const req = { method, user: { id: user }, companyId: company, query: {}, headers: {}, body } as unknown as NextApiRequest;
  await inTx(async () => { await route(req, res); });
  return res;
}

const billEntry = () => call(wipInvoiceRoute, 'POST', { practiceClientId: practiceClient, timeEntryIds: [entry] });
const invoiceIdOf = (res: { body: unknown }) => String((res.body as { data: { invoiceId: string } }).data.invoiceId);

/** What each WIP consumer says about this company today. */
async function consumers() {
  const today = await inTx(async () => {
    const board = await getWipByClient(company);
    const onBoard = board.flatMap((c) => c.entries).find((e) => e.id === entry);
    return {
      aging: (await getWipAging(company, {})).reduce((s, r) => s + r.total, 0),
      pipeline: (await getRevenuePipeline(company, {})).totalApproved,
      board: board.reduce((s, c) => s + c.totalValue, 0),
      jobCostUnbilled: (await getJobCostReport(company, { groupBy: 'client' })).totals.unbilledValue,
      held: onBoard?.held ?? null,
    };
  });
  return today;
}
const inWip = (held: boolean) => ({ aging: VALUE, pipeline: VALUE, board: VALUE, jobCostUnbilled: VALUE, held });

beforeAll(async () => {
  await pool.query('INSERT INTO companies(id,name) VALUES($1,$2)', [company, 'R078 draft throwaway']);
  await pool.query("INSERT INTO users(id,email,role,is_active) VALUES($1,$2,'admin',true)", [user, `${user}@test.local`]);
  await pool.query('INSERT INTO company_users(company_id,user_id,role) VALUES($1,$2,$3)', [company, user, 'admin']);
  await pool.query('INSERT INTO customers(id,company_id,name) VALUES($1,$2,$3)', [customer, company, 'R078 e2e customer']);
  await pool.query(
    `INSERT INTO practice_clients(id,company_id,legal_name,billing_model,status,link_customer_id)
     VALUES($1,$2,'R078 e2e client','hourly','active',$3)`, [practiceClient, company, customer]);
  await pool.query(
    `INSERT INTO time_entries(id,company_id,user_id,task_description,entry_date,hours,rate,billable,invoiced,status,
                              practice_client_id,applied_rate,line_total,origin,approved_at)
     VALUES($1,$2,$3,'Year-end fieldwork',CURRENT_DATE - 3,2,250,true,false,'approved',$4,250,$5,'manual',NOW())`,
    [entry, company, user, practiceClient, VALUE]);
  await ensureDocumentNumbers(company);
});

afterAll(async () => {
  try {
    await pool.query('UPDATE time_entries SET invoice_id=NULL WHERE company_id=$1', [company]);
    await pool.query('DELETE FROM customer_invoice_items WHERE invoice_id IN (SELECT id FROM customer_invoices WHERE company_id=$1)', [company]);
    await pool.query('DELETE FROM soft_delete_journal_reversals WHERE company_id=$1', [company]);
    await pool.query('DELETE FROM customer_invoices WHERE company_id=$1', [company]);
    for (const t of ['time_entries', 'practice_clients', 'company_document_numbers', 'customers', 'company_users']) {
      await pool.query(`DELETE FROM ${t} WHERE company_id=$1`, [company]);
    }
    await pool.query('DELETE FROM companies WHERE id=$1', [company]);
    await pool.query('DELETE FROM users WHERE id=$1', [user]);
  } finally { await pool.end(); }
});

it('a draft is thrown away by cancel, the time comes back once, and every WIP consumer agrees at each step', async () => {
  expect(await consumers()).toEqual(inWip(false));

  // 1. bill to a draft: still WIP everywhere, held on the board.
  const first = await billEntry();
  expect(first.statusCode, JSON.stringify(first.body)).toBe(201);
  const draftId = invoiceIdOf(first);
  expect(await consumers()).toEqual(inWip(true));

  // 2. delete is refused, names cancel, and changes nothing.
  const del = await call(softDeleteRoute, 'POST', { entityType: 'customer_invoice', entityId: draftId });
  expect(del.statusCode).toBe(400);
  expect(JSON.stringify(del.body)).toMatch(/cancel it instead/);
  expect((await pool.query('SELECT deleted_at FROM customer_invoices WHERE id=$1', [draftId])).rows[0].deleted_at).toBeNull();
  expect(await consumers()).toEqual(inWip(true));

  // 3. cancel through the route the invoice page calls: still WIP, now free.
  const cancel = await call(invoiceDetailRoute, 'POST', { id: draftId, action: 'cancel' });
  expect(cancel.statusCode, JSON.stringify(cancel.body)).toBe(200);
  expect(await consumers()).toEqual(inWip(false));

  // 4. re-billable once.
  const second = await billEntry();
  expect(second.statusCode, JSON.stringify(second.body)).toBe(201);
  const secondId = invoiceIdOf(second);
  expect(secondId).not.toBe(draftId);
  expect(await consumers()).toEqual(inWip(true));

  // 5. not twice.
  const third = await billEntry();
  expect(third.statusCode).toBe(400);
  expect(await pool.query('SELECT invoice_id FROM time_entries WHERE id=$1', [entry]).then((r) => r.rows[0].invoice_id))
    .toBe(secondId);
  expect(await consumers()).toEqual(inWip(true));

  // 6. once the second invoice is issued the time has left WIP on every consumer.
  await pool.query("UPDATE customer_invoices SET status='approved' WHERE id=$1 AND company_id=$2", [secondId, company]);
  expect(await consumers()).toEqual({ aging: 0, pipeline: 0, board: 0, jobCostUnbilled: 0, held: null });
});
