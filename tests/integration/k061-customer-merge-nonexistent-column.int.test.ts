/**
 * K-061 — customer merge writes a column customer_payments does not have.
 *
 * pages/api/accounting/customer-merge.ts:62-67 runs
 * `UPDATE customer_payments SET customer_id = $1 WHERE customer_id = $2`.
 * customer_payments carries `client_id`, never `customer_id`, so Postgres
 * raises 42703 and withTransaction rolls the whole merge back: no merge on
 * this endpoint has ever succeeded.
 *
 * withAuth/withCsrf/withWriteAccess are replaced with pass-throughs so the
 * handler body runs against real Postgres; every statement it issues is the
 * real one.
 */
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';

const company = crypto.randomUUID(), user = crypto.randomUUID();
const source = crypto.randomUUID(), target = crypto.randomUUID();
const payment = crypto.randomUUID();
const linkedInv = crypto.randomUUID(), legacyInv = crypto.randomUUID();

// Second company — the merge must not reach across the tenant boundary.
const otherCompany = crypto.randomUUID(), otherCustomer = crypto.randomUUID();
const otherPayment = crypto.randomUUID();

type Handler = (req: unknown, res: unknown) => unknown;
vi.mock('@/lib/auth', () => ({
  withAuth: (h: Handler) => h,
  withWriteAccess: (h: Handler) => h,
}));
vi.mock('@/lib/auth/withCsrf', () => ({ withCsrf: (h: Handler) => h }));

const mergeHandler = (await import('../../pages/api/accounting/customer-merge')).default as Handler;
const statementHandler = (await import('../../pages/api/accounting/customer-statement')).default as Handler;

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL });

beforeAll(async () => {
  await pool.query('INSERT INTO companies(id,name) VALUES($1,$2)', [company, 'K061 merge fixture']);
  await pool.query("INSERT INTO users(id,email,role,is_active) VALUES($1,$2,'admin',true)", [user, `${user}@test.local`]);
  await pool.query('INSERT INTO customers(id,company_id,name) VALUES($1,$2,$3),($4,$2,$5)', [source, company, 'K061 duplicate', target, 'K061 survivor']);
  await pool.query(
    `INSERT INTO customer_payments(id,company_id,client_id,payment_number,payment_date,total_amount,status,created_by)
     VALUES($1,$2,$3,'K061-RCT-1',CURRENT_DATE,250,'confirmed',$4)`,
    [payment, company, source, user],
  );
  // Both invoice shapes: client_id set, and the migration-importer shape with
  // client_id NULL. A merge must move both.
  await pool.query(
    `INSERT INTO customer_invoices(id,company_id,invoice_number,customer_id,client_id,subtotal,total_amount,amount_paid,status,created_by,invoice_date,due_date)
     VALUES($1,$2,'K061-INV-LINKED',$3,$3,600,600,0,'approved',$4,CURRENT_DATE - 10,CURRENT_DATE),
           ($5,$2,'K061-INV-LEGACY',$3,NULL,400,400,0,'approved',$4,CURRENT_DATE - 9,CURRENT_DATE)`,
    [linkedInv, company, source, user, legacyInv],
  );

  await pool.query('INSERT INTO companies(id,name) VALUES($1,$2)', [otherCompany, 'K061 other company']);
  await pool.query('INSERT INTO customers(id,company_id,name) VALUES($1,$2,$3)', [otherCustomer, otherCompany, 'K061 other customer']);
  await pool.query(
    `INSERT INTO customer_payments(id,company_id,client_id,payment_number,payment_date,total_amount,status,created_by)
     VALUES($1,$2,$3,'K061-OTHER-RCT',CURRENT_DATE,999,'confirmed',$4)`,
    [otherPayment, otherCompany, otherCustomer, user],
  );
});

afterAll(async () => {
  try {
    for (const c of [company, otherCompany]) {
      await pool.query('DELETE FROM customer_payments WHERE company_id=$1', [c]);
      await pool.query('DELETE FROM customer_invoices WHERE company_id=$1', [c]);
      await pool.query('DELETE FROM customers WHERE company_id=$1', [c]);
      await pool.query('DELETE FROM companies WHERE id=$1', [c]);
    }
    await pool.query('DELETE FROM users WHERE id=$1', [user]);
  } finally { await pool.end(); }
});

function recorder() {
  const state = { statusCode: 0, body: undefined as Record<string, unknown> | undefined };
  const res = {
    status(code: number) { state.statusCode = code; return this; },
    json(body: Record<string, unknown>) { state.body = body; return this; },
    setHeader() { return this; },
    send() { return this; },
    end() { return this; },
  };
  return { state, res };
}

async function merge(companyId: string, sourceId: string, targetId: string) {
  const { state, res } = recorder();
  await mergeHandler({
    method: 'POST', url: '/api/accounting/customer-merge', headers: {}, query: {},
    companyId, body: { source_id: sourceId, target_id: targetId },
  }, res);
  return state;
}

async function statement(companyId: string, customerId: string) {
  const { state, res } = recorder();
  await statementHandler({
    method: 'GET', url: '/api/accounting/customer-statement', headers: {},
    companyId, query: { customerId, fromDate: '2020-01-01', toDate: '2030-12-31' },
  }, res);
  return state;
}

it('merges the duplicate customer — receipts, both invoice shapes and the statement all follow', async () => {
  const state = await merge(company, source, target);
  expect(state.statusCode).toBe(200);

  const { rows: pmts } = await pool.query('SELECT client_id FROM customer_payments WHERE id=$1', [payment]);
  expect(pmts[0].client_id).toBe(target);

  const { rows: invs } = await pool.query(
    'SELECT invoice_number, customer_id, client_id FROM customer_invoices WHERE company_id=$1 ORDER BY invoice_number',
    [company],
  );
  expect(invs.map((r: { customer_id: string }) => r.customer_id)).toEqual([target, target]);
  // The legacy row keeps its NULL client_id; the linked row moves.
  expect(invs.map((r: { client_id: string | null }) => r.client_id)).toEqual([null, target]);

  // The survivor's statement now carries the whole debt, and the merged-away
  // customer's statement is empty.
  const survivor = await statement(company, target);
  const survivorData = (survivor.body as { data: { transactions: { reference: string }[]; summary: { totalInvoiced: number } } }).data;
  expect(survivorData.transactions.map(t => t.reference).sort()).toEqual(['K061-INV-LEGACY', 'K061-INV-LINKED', 'K061-RCT-1']);
  expect(survivorData.summary.totalInvoiced).toBe(1000);
});

it('refuses to merge the same customer twice — the source is soft-deleted, not just deactivated', async () => {
  const { rows } = await pool.query('SELECT deleted_at, is_active, name FROM customers WHERE id=$1', [source]);
  expect(rows[0].deleted_at).not.toBeNull();
  expect(rows[0].is_active).toBe(false);
  expect(rows[0].name).toContain('[MERGED]');

  const again = await merge(company, source, target);
  expect(again.statusCode).toBe(400);
});

it("never reaches a second company's rows", async () => {
  const crossed = await merge(company, otherCustomer, target);
  expect(crossed.statusCode).toBe(400);

  const { rows } = await pool.query('SELECT client_id FROM customer_payments WHERE id=$1', [otherPayment]);
  expect(rows[0].client_id).toBe(otherCustomer);
  const { rows: alive } = await pool.query('SELECT deleted_at FROM customers WHERE id=$1', [otherCustomer]);
  expect(alive[0].deleted_at).toBeNull();
});
