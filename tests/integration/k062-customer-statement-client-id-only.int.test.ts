/**
 * K-062 — the customer statement omits invoices whose client_id is NULL.
 *
 * pages/api/accounting/customer-statement.ts:89 (detail) and :143 (headline
 * totals) both filter `client_id = $customerId`. customer_invoices.customer_id
 * is NOT NULL while client_id is nullable, and the repo rule is
 * COALESCE(ci.client_id, ci.customer_id). A live writer produces exactly the
 * omitted shape: core/migrationImportService.ts:134 inserts opening-balance AR
 * invoices with customer_id and no client_id, reachable from
 * pages/api/accounting/migration/ar-invoices.ts. Those debts vanish from the
 * statement and from its balance.
 */
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';

const company = crypto.randomUUID(), user = crypto.randomUUID(), customer = crypto.randomUUID();
const linked = crypto.randomUUID(), legacy = crypto.randomUUID();
const cancelledLegacy = crypto.randomUUID(), outOfRangeLegacy = crypto.randomUUID();

// Second company — widening the customer predicate must not widen the tenant one.
const otherCompany = crypto.randomUUID(), otherCustomer = crypto.randomUUID();
const otherLegacy = crypto.randomUUID();

type Handler = (req: unknown, res: unknown) => unknown;
vi.mock('@/lib/auth', () => ({
  withAuth: (h: Handler) => h,
  withWriteAccess: (h: Handler) => h,
}));

const statementHandler = (await import('../../pages/api/accounting/customer-statement')).default as Handler;

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL });

beforeAll(async () => {
  await pool.query('INSERT INTO companies(id,name) VALUES($1,$2)', [company, 'K062 statement fixture']);
  await pool.query("INSERT INTO users(id,email,role,is_active) VALUES($1,$2,'admin',true)", [user, `${user}@test.local`]);
  await pool.query('INSERT INTO customers(id,company_id,name,email) VALUES($1,$2,$3,$4)', [customer, company, 'K062 customer', 'k062@test.local']);
  await pool.query(
    `INSERT INTO customer_invoices(id,company_id,invoice_number,customer_id,client_id,subtotal,total_amount,amount_paid,status,created_by,invoice_date,due_date)
     VALUES($1,$2,'K062-INV-LINKED',$3,$3,600,600,0,'approved',$4,CURRENT_DATE - 10,CURRENT_DATE)`,
    [linked, company, customer, user],
  );
  // The migration-import shape: customer_id set, client_id NULL.
  await pool.query(
    `INSERT INTO customer_invoices(id,company_id,invoice_number,customer_id,client_id,subtotal,total_amount,amount_paid,status,created_by,invoice_date,due_date)
     VALUES($1,$2,'K062-INV-LEGACY',$3,NULL,400,400,0,'approved',$4,CURRENT_DATE - 9,CURRENT_DATE)`,
    [legacy, company, customer, user],
  );
  // A cancelled legacy-shaped invoice: widening the customer predicate must not
  // defeat the status gate.
  await pool.query(
    `INSERT INTO customer_invoices(id,company_id,invoice_number,customer_id,client_id,subtotal,total_amount,amount_paid,status,created_by,invoice_date,due_date)
     VALUES($1,$2,'K062-INV-CANCELLED',$3,NULL,900,900,0,'cancelled',$4,CURRENT_DATE - 8,CURRENT_DATE)`,
    [cancelledLegacy, company, customer, user],
  );
  // ...nor the date range.
  await pool.query(
    `INSERT INTO customer_invoices(id,company_id,invoice_number,customer_id,client_id,subtotal,total_amount,amount_paid,status,created_by,invoice_date,due_date)
     VALUES($1,$2,'K062-INV-OUTSIDE',$3,NULL,700,700,0,'approved',$4,DATE '2019-06-01',DATE '2019-07-01')`,
    [outOfRangeLegacy, company, customer, user],
  );

  await pool.query('INSERT INTO companies(id,name) VALUES($1,$2)', [otherCompany, 'K062 other company']);
  await pool.query('INSERT INTO customers(id,company_id,name,email) VALUES($1,$2,$3,$4)', [otherCustomer, otherCompany, 'K062 other customer', 'k062-other@test.local']);
  await pool.query(
    `INSERT INTO customer_invoices(id,company_id,invoice_number,customer_id,client_id,subtotal,total_amount,amount_paid,status,created_by,invoice_date,due_date)
     VALUES($1,$2,'K062-OTHER-LEGACY',$3,NULL,5000,5000,0,'approved',$4,CURRENT_DATE - 5,CURRENT_DATE)`,
    [otherLegacy, otherCompany, otherCustomer, user],
  );
});

afterAll(async () => {
  try {
    for (const c of [company, otherCompany]) {
      await pool.query('DELETE FROM customer_invoices WHERE company_id=$1', [c]);
      await pool.query('DELETE FROM customers WHERE company_id=$1', [c]);
      await pool.query('DELETE FROM companies WHERE id=$1', [c]);
    }
    await pool.query('DELETE FROM users WHERE id=$1', [user]);
  } finally { await pool.end(); }
});

interface StatementData {
  transactions: { reference: string }[];
  summary: { totalInvoiced: number; balance: number };
}

async function statement(companyId: string, customerId: string) {
  const state = { statusCode: 0, body: undefined as Record<string, unknown> | undefined };
  const res = {
    status(code: number) { state.statusCode = code; return this; },
    json(body: Record<string, unknown>) { state.body = body; return this; },
    setHeader() { return this; },
    send() { return this; },
    end() { return this; },
  };
  const req = {
    method: 'GET', url: '/api/accounting/customer-statement', headers: {},
    companyId,
    query: { customerId, fromDate: '2020-01-01', toDate: '2030-12-31' },
  };
  await statementHandler(req, res);
  return state;
}

it('shows every invoice the customer owes, however the row names the customer', async () => {
  const state = await statement(company, customer);

  expect(state.statusCode).toBe(200);
  const data = (state.body as { data: StatementData }).data;
  expect(data.transactions.map(t => t.reference).sort()).toEqual(['K062-INV-LEGACY', 'K062-INV-LINKED']);
  expect(data.summary.totalInvoiced).toBe(1000);
  expect(data.summary.balance).toBe(1000);
});

it('keeps the cancelled and out-of-range legacy invoices out of the statement', async () => {
  const state = await statement(company, customer);
  const data = (state.body as { data: StatementData }).data;
  const refs = data.transactions.map(t => t.reference);
  expect(refs).not.toContain('K062-INV-CANCELLED');
  expect(refs).not.toContain('K062-INV-OUTSIDE');
  expect(data.summary.totalInvoiced).toBe(1000);
});

it('does not reach another company\'s legacy invoices', async () => {
  const other = await statement(otherCompany, otherCustomer);
  expect(other.statusCode).toBe(200);
  const otherData = (other.body as { data: StatementData }).data;
  expect(otherData.transactions.map(t => t.reference)).toEqual(['K062-OTHER-LEGACY']);
  expect(otherData.summary.totalInvoiced).toBe(5000);

  // ...and this company's customer is not addressable from the other tenant.
  const crossed = await statement(otherCompany, customer);
  expect(crossed.statusCode).toBe(404);
});
