/**
 * K-054 — RED. `confirmCustomerPayment`
 * (customerPaymentAllocationService.ts:32-40) reads the payment with a plain
 * SELECT (`getCustomerPaymentById`, customerPaymentService.ts:81 — no
 * `FOR UPDATE`) and decides on `payment.status !== 'draft'`. The status flip at
 * the end (line 82-87) is `WHERE id = $1 AND company_id = $2` with NO status
 * predicate, so it cannot fail when the row is no longer draft.
 *
 * Check-then-act with neither a lock on the read nor a guard on the write:
 * two overlapping confirmations of the same receipt both pass the guard, both
 * post a DR Bank / CR AR journal, and both add the allocation to
 * `customer_invoices.amount_paid` — the invoice is credited twice for one
 * receipt and the bank is debited twice for money that arrived once.
 *
 * The interleave below is SEQUENCED, not raced: two clients, both transactions
 * open, the second call issued only after the first has posted and before it
 * commits. Under READ COMMITTED the second read cannot see the first's write,
 * and with no FOR UPDATE it does not block on the payment row either.
 *
 * Expected on a fixed build: ONE journal, amount_paid == the allocation once.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Pool, type PoolClient } from 'pg';
import { randomUUID } from 'crypto';
import { als } from '@/lib/als';
import { sql } from '@/lib/neon';
import { confirmCustomerPayment } from '@/modules/accounting/services/ar/customerPaymentAllocationService';

const DATABASE_URL = process.env.DATABASE_URL;
const describeIfDb = DATABASE_URL ? describe : describe.skip;

const COMPANY = randomUUID();
const USER = randomUUID();
const TAG = `K054-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
const AMOUNT = 1150;

let pool: Pool;
let customer: string;
let invoice: string;
let payment: string;

function run<T>(c: PoolClient, fn: () => Promise<T>): Promise<T> {
  return als.run({ client: c, userId: USER, companyId: COMPANY, claims: {} } as never, fn);
}

async function openTx(): Promise<PoolClient> {
  const c = await pool.connect();
  await c.query('BEGIN');
  return c;
}

async function acct(code: string, name: string, type: string, subtype: string, normal: string) {
  const rows = (await sql`
    INSERT INTO gl_accounts
      (company_id, account_code, account_name, account_type, account_subtype,
       normal_balance, is_active, is_system_account)
    VALUES (${COMPANY}::UUID, ${code}, ${name}, ${type}, ${subtype}, ${normal}, true, true)
    RETURNING id`) as { id: string }[];
  return rows[0]!.id;
}

describeIfDb('K-054 confirmCustomerPayment check-then-act without a row lock', () => {
  beforeAll(async () => {
    pool = new Pool({ connectionString: DATABASE_URL, max: 4 });
    await sql`INSERT INTO companies (id, name, registration_number, created_at)
              VALUES (${COMPANY}::UUID, ${'K054 ' + TAG}, ${TAG}, NOW())`;
    await sql`INSERT INTO users (id, email) VALUES (${USER}, ${USER + '@k054.test'})`;
    customer = ((await sql`INSERT INTO customers (company_id, name) VALUES (${COMPANY}::UUID, ${'K054 ' + TAG}) RETURNING id`) as { id: string }[])[0]!.id;
    await acct('1100', 'K054 AR', 'asset', 'receivable', 'debit');
    await acct('1000', 'K054 Bank', 'asset', 'bank', 'debit');
    invoice = ((await sql`
      INSERT INTO customer_invoices
        (company_id, client_id, customer_id, invoice_number, invoice_date, due_date,
         status, subtotal, tax_rate, tax_amount, total_amount, amount_paid, created_by)
      VALUES (${COMPANY}::UUID, ${customer}::UUID, ${customer}::UUID, ${TAG}, '2026-01-15', '2026-02-15',
              'approved', 1000, 15, 150, ${AMOUNT}, 0, ${USER}::UUID)
      RETURNING id`) as { id: string }[])[0]!.id;
    payment = ((await sql`
      INSERT INTO customer_payments
        (company_id, client_id, payment_number, payment_date, total_amount, status, created_by)
      VALUES (${COMPANY}::UUID, ${customer}::UUID, ${TAG}, '2026-03-01', ${AMOUNT}, 'draft', ${USER}::UUID)
      RETURNING id`) as { id: string }[])[0]!.id;
    await sql`
      INSERT INTO customer_payment_allocations (payment_id, invoice_id, amount_allocated)
      VALUES (${payment}::UUID, ${invoice}::UUID, ${AMOUNT})`;
  }, 60000);

  afterAll(async () => {
    await sql`UPDATE customer_payments SET gl_journal_entry_id = NULL WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM customer_payment_allocations WHERE payment_id IN (SELECT id FROM customer_payments WHERE company_id = ${COMPANY}::UUID)`;
    await sql`DELETE FROM customer_payments WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM gl_journal_lines WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM gl_journal_entries WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM customer_invoices WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM customers WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM gl_account_balances WHERE gl_account_id IN (SELECT id FROM gl_accounts WHERE company_id = ${COMPANY}::UUID)`;
    await sql`DELETE FROM gl_accounts WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM fiscal_periods WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM companies WHERE id = ${COMPANY}::UUID`;
    await sql`DELETE FROM users WHERE id = ${USER}`;
    await pool.end();
  }, 60000);

  it('allocates one receipt once when two confirmations overlap', async () => {
    const c1 = await openTx();
    const c2 = await openTx();
    const c2Pid = (await c2.query('SELECT pg_backend_pid() AS pid')).rows[0].pid as number;
    let secondRefused = false;
    try {
      await run(c1, () => confirmCustomerPayment(COMPANY, payment, USER));

      // c1 has NOT committed. c2 reads the payment and still sees 'draft'.
      const p2 = run(c2, () => confirmCustomerPayment(COMPANY, payment, USER))
        .then(() => { secondRefused = false; })
        .catch(() => { secondRefused = true; });

      // Wait for c2 to be blocked on a lock — proof it got past the status
      // guard and is already writing — before releasing c1.
      const probe = await pool.connect();
      let blocked = false;
      for (let i = 0; i < 200 && !blocked; i++) {
        const r = await probe.query(
          `SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND wait_event_type = 'Lock'`,
          [c2Pid],
        );
        blocked = r.rowCount === 1;
        if (!blocked) await new Promise((res) => setTimeout(res, 25));
      }
      probe.release();
      expect(blocked).toBe(true);

      await c1.query('COMMIT');
      await p2;
      await c2.query('COMMIT');
    } finally {
      await c1.query('ROLLBACK').catch(() => {});
      await c2.query('ROLLBACK').catch(() => {});
      c1.release();
      c2.release();
    }

    const inv = (await sql`
      SELECT amount_paid::float8 AS paid FROM customer_invoices WHERE id = ${invoice}::UUID`) as { paid: number }[];
    // THE CLAIM: one receipt, allocated once. R2,300 on origin/master.
    expect(inv[0]!.paid).toBeCloseTo(AMOUNT, 2);

    const journals = (await sql`
      SELECT count(*)::int AS n FROM gl_journal_entries
      WHERE company_id = ${COMPANY}::UUID AND description = ${`Customer payment ${TAG}`}`) as { n: number }[];
    expect(journals[0]!.n).toBe(1);
    expect(secondRefused).toBe(true);
  }, 60000);
});
