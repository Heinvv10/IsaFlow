/**
 * K-060 — quote numbering reads outside the active company.
 *
 * quoteService.ts:85-93 `nextQuoteNumber()` takes no companyId and its SELECT
 * carries no `company_id` predicate. The only thing narrowing it at runtime is
 * the customer_quotes RLS policy `tenant_isolation`, whose qual is
 * `company_id IN (SELECT auth.user_companies())` — every company the USER
 * belongs to, not the company the request is scoped to. So for a user who is a
 * member of two companies, the next quote number in company A is derived from
 * the newest quote in company B.
 *
 * This test runs createQuote through the same request-scoped client withAuth
 * builds (SET LOCAL ROLE app_user + request.jwt.claims), so RLS is enforced
 * exactly as it is in production.
 */
import { afterAll, beforeAll, expect, it } from 'vitest';
import { Pool } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { als } from '../../src/lib/als';
import { createQuote } from '../../src/modules/accounting/services/ar/quoteService';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const companyA = crypto.randomUUID(), companyB = crypto.randomUUID();
const user = crypto.randomUUID();
const quoteB = crypto.randomUUID();

beforeAll(async () => {
  await pool.query('INSERT INTO companies(id,name) VALUES($1,$2),($3,$4)', [companyA, 'K060 company A', companyB, 'K060 company B']);
  await pool.query("INSERT INTO users(id,email,role,is_active) VALUES($1,$2,'admin',true)", [user, `${user}@test.local`]);
  await pool.query("INSERT INTO company_users(id,company_id,user_id,role) VALUES(gen_random_uuid(),$1,$2,'admin'),(gen_random_uuid(),$3,$2,'admin')", [companyA, user, companyB]);
  // Company B is ahead: its latest quote is QUO-00042. Company A has none.
  await pool.query(
    `INSERT INTO customer_quotes(id,company_id,quote_number,customer_name,quote_date,status,subtotal,tax_amount,total,created_by)
     VALUES($1,$2,'QUO-00042','K060 B customer',CURRENT_DATE,'draft',0,0,0,$3)`,
    [quoteB, companyB, user],
  );
});

afterAll(async () => {
  try {
    await pool.query('DELETE FROM customer_quote_lines WHERE quote_id IN (SELECT id FROM customer_quotes WHERE company_id = ANY($1))', [[companyA, companyB]]);
    await pool.query('DELETE FROM customer_quotes WHERE company_id = ANY($1)', [[companyA, companyB]]);
    await pool.query('DELETE FROM company_users WHERE user_id=$1', [user]);
    await pool.query('DELETE FROM companies WHERE id = ANY($1)', [[companyA, companyB]]);
    await pool.query('DELETE FROM users WHERE id=$1', [user]);
  } finally { await pool.end(); }
});

it("numbers company A's first quote QUO-00001, not company B's next", async () => {
  const client = await pool.connect();
  let quoteNumber = '';
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE app_user');
    await client.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: user })]);
    await client.query("SELECT set_config('app.current_company_id', $1, true)", [companyA]);
    const quote = await als.run(
      { client, userId: user, companyId: companyA, claims: { sub: user } },
      () => createQuote(companyA, {
        customerName: 'K060 A customer',
        lines: [{ description: 'Work', quantity: 1, unitPrice: 100 }],
      }, user),
    );
    quoteNumber = quote.quoteNumber;
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
  expect(quoteNumber).toBe('QUO-00001');
});
