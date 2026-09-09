/**
 * K-054 / K-065 adjacent cases. The race proofs live in
 * `k054-confirm-payment-double-allocate.int.test.ts` and
 * `k065-supplier-payment-double-process.int.test.ts`; this file covers the
 * sequential paths the same fix has to keep honest — a retry against an
 * already-settled document, a double cancellation, and a cross-tenant call.
 *
 * Each call runs inside an ALS-bound transaction that COMMITs even when the
 * service throws, mirroring withAuth (it ROLLBACKs only on >= 500). So a
 * refusal raised after a write would leave that write behind, and the
 * assertions below would see it.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Pool } from 'pg';
import { randomUUID } from 'crypto';
import { als } from '@/lib/als';
import { sql } from '@/lib/neon';
import {
  confirmCustomerPayment,
  cancelCustomerPayment,
} from '@/modules/accounting/services/ar/customerPaymentAllocationService';
import {
  approveSupplierPayment,
  processSupplierPayment,
} from '@/modules/accounting/services/ap/supplierPaymentWorkflowService';

const DATABASE_URL = process.env.DATABASE_URL;
const describeIfDb = DATABASE_URL ? describe : describe.skip;

const COMPANY = randomUUID();
const OTHER_COMPANY = randomUUID();
const USER = randomUUID();
// payment_number is varchar(30); keep the tag short enough for tag+suffix.
const TAG = `K54G${randomUUID().slice(0, 8)}`;
const AMOUNT = 1150;

let pool: Pool;
let customer: string;
let supplier: string;

async function request<T>(fn: () => Promise<T>): Promise<T> {
  const c = await pool.connect();
  await c.query('BEGIN');
  try {
    return await als.run(
      { client: c, userId: USER, companyId: COMPANY, claims: {} } as never,
      fn,
    );
  } finally {
    await c.query('COMMIT').catch(() => c.query('ROLLBACK').catch(() => {}));
    c.release();
  }
}

async function acct(code: string, name: string, type: string, subtype: string, normal: string) {
  await sql`
    INSERT INTO gl_accounts
      (company_id, account_code, account_name, account_type, account_subtype,
       normal_balance, is_active, is_system_account)
    VALUES (${COMPANY}::UUID, ${code}, ${name}, ${type}, ${subtype}, ${normal}, true, true)`;
}

async function customerReceipt(suffix: string): Promise<{ payment: string; invoice: string }> {
  const invoice = ((await sql`
    INSERT INTO customer_invoices
      (company_id, client_id, customer_id, invoice_number, invoice_date, due_date,
       status, subtotal, tax_rate, tax_amount, total_amount, amount_paid, created_by)
    VALUES (${COMPANY}::UUID, ${customer}::UUID, ${customer}::UUID, ${TAG + suffix}, '2026-01-15', '2026-02-15',
            'approved', 1000, 15, 150, ${AMOUNT}, 0, ${USER}::UUID)
    RETURNING id`) as { id: string }[])[0]!.id;
  const payment = ((await sql`
    INSERT INTO customer_payments
      (company_id, client_id, payment_number, payment_date, total_amount, status, created_by)
    VALUES (${COMPANY}::UUID, ${customer}::UUID, ${TAG + suffix}, '2026-03-01', ${AMOUNT}, 'draft', ${USER}::UUID)
    RETURNING id`) as { id: string }[])[0]!.id;
  await sql`
    INSERT INTO customer_payment_allocations (payment_id, invoice_id, amount_allocated)
    VALUES (${payment}::UUID, ${invoice}::UUID, ${AMOUNT})`;
  return { payment, invoice };
}

async function journalCount(description: string): Promise<number> {
  const rows = (await sql`
    SELECT count(*)::int AS n FROM gl_journal_entries
    WHERE company_id = ${COMPANY}::UUID AND description = ${description}`) as { n: number }[];
  return rows[0]!.n;
}

describeIfDb('K-054/K-065 status guards on the sequential payment paths', () => {
  beforeAll(async () => {
    pool = new Pool({ connectionString: DATABASE_URL, max: 4 });
    await sql`INSERT INTO companies (id, name, registration_number, created_at)
              VALUES (${COMPANY}::UUID, ${'K054G ' + TAG}, ${TAG}, NOW())`;
    await sql`INSERT INTO users (id, email) VALUES (${USER}, ${USER + '@k054g.test'})`;
    customer = ((await sql`INSERT INTO customers (company_id, name) VALUES (${COMPANY}::UUID, ${'K054G ' + TAG}) RETURNING id`) as { id: string }[])[0]!.id;
    supplier = ((await sql`INSERT INTO suppliers (company_id, name) VALUES (${COMPANY}::UUID, ${'K054G ' + TAG}) RETURNING id`) as { id: string }[])[0]!.id;
    await acct('1100', 'K054G AR', 'asset', 'receivable', 'debit');
    await acct('1000', 'K054G Bank', 'asset', 'bank', 'debit');
    await acct('2100', 'K054G AP', 'liability', 'payable', 'credit');
  }, 60000);

  afterAll(async () => {
    await sql`UPDATE customer_payments SET gl_journal_entry_id = NULL WHERE company_id = ${COMPANY}::UUID`;
    await sql`UPDATE supplier_payments SET gl_journal_entry_id = NULL WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM customer_payment_allocations WHERE payment_id IN (SELECT id FROM customer_payments WHERE company_id = ${COMPANY}::UUID)`;
    await sql`DELETE FROM payment_allocations WHERE payment_id IN (SELECT id FROM supplier_payments WHERE company_id = ${COMPANY}::UUID)`;
    await sql`DELETE FROM customer_payments WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM supplier_payments WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM gl_journal_lines WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM gl_journal_entries WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM customer_invoices WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM supplier_invoices WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM customers WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM suppliers WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM gl_account_balances WHERE gl_account_id IN (SELECT id FROM gl_accounts WHERE company_id = ${COMPANY}::UUID)`;
    await sql`DELETE FROM gl_accounts WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM fiscal_periods WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM companies WHERE id = ${COMPANY}::UUID`;
    await sql`DELETE FROM users WHERE id = ${USER}`;
    await pool.end();
  }, 60000);

  it('refuses a retry of an already-confirmed receipt without posting again', async () => {
    const { payment, invoice } = await customerReceipt('-r');
    await request(() => confirmCustomerPayment(COMPANY, payment, USER));

    await expect(request(() => confirmCustomerPayment(COMPANY, payment, USER)))
      .rejects.toThrow(/Cannot confirm payment with status: confirmed/);

    expect(await journalCount(`Customer payment ${TAG}-r`)).toBe(1);
    const inv = (await sql`
      SELECT amount_paid::float8 AS paid FROM customer_invoices WHERE id = ${invoice}::UUID`) as { paid: number }[];
    expect(inv[0]!.paid).toBeCloseTo(AMOUNT, 2);
  }, 60000);

  it('refuses a second cancellation and leaves the reversal count at one', async () => {
    const { payment, invoice } = await customerReceipt('-c');
    await request(() => confirmCustomerPayment(COMPANY, payment, USER));
    await request(() => cancelCustomerPayment(COMPANY, payment, USER, 'first'));

    await expect(request(() => cancelCustomerPayment(COMPANY, payment, USER, 'second')))
      .rejects.toThrow(/Cannot cancel payment with status: cancelled/);

    const inv = (await sql`
      SELECT amount_paid::float8 AS paid FROM customer_invoices WHERE id = ${invoice}::UUID`) as { paid: number }[];
    // One confirmation and one cancellation net to zero — a second cancellation
    // would have driven amount_paid below it (GREATEST clamps at 0) and
    // reversed the journal twice.
    expect(inv[0]!.paid).toBeCloseTo(0, 2);
    const reversals = (await sql`
      SELECT count(*)::int AS n FROM gl_journal_entries
      WHERE company_id = ${COMPANY}::UUID AND reversal_of_id IS NOT NULL`) as { n: number }[];
    expect(reversals[0]!.n).toBe(1);
  }, 60000);

  it('refuses to confirm another tenant\'s receipt and writes nothing', async () => {
    const { payment, invoice } = await customerReceipt('-t');

    await expect(request(() => confirmCustomerPayment(OTHER_COMPANY, payment, USER)))
      .rejects.toThrow(/not found/i);

    const row = (await sql`
      SELECT status, gl_journal_entry_id FROM customer_payments WHERE id = ${payment}::UUID`) as {
      status: string; gl_journal_entry_id: string | null;
    }[];
    expect(row[0]!.status).toBe('draft');
    expect(row[0]!.gl_journal_entry_id).toBeNull();
    const inv = (await sql`
      SELECT amount_paid::float8 AS paid FROM customer_invoices WHERE id = ${invoice}::UUID`) as { paid: number }[];
    expect(inv[0]!.paid).toBeCloseTo(0, 2);
    expect(await journalCount(`Customer payment ${TAG}-t`)).toBe(0);
  }, 60000);

  it('refuses a second approval and a second processing of one supplier payment', async () => {
    const bill = ((await sql`
      INSERT INTO supplier_invoices
        (company_id, supplier_id, invoice_number, invoice_date, due_date, status,
         subtotal, tax_amount, total_amount, amount_paid, created_by)
      VALUES (${COMPANY}::UUID, ${supplier}::UUID, ${TAG + '-B'}, '2026-01-15', '2026-02-15',
              'approved', 1000, 150, ${AMOUNT}, 0, ${USER}::UUID)
      RETURNING id`) as { id: string }[])[0]!.id;
    const payment = ((await sql`
      INSERT INTO supplier_payments
        (company_id, supplier_id, payment_number, payment_date, total_amount, status, created_by)
      VALUES (${COMPANY}::UUID, ${supplier}::UUID, ${TAG + '-B'}, '2026-03-01', ${AMOUNT}, 'draft', ${USER}::UUID)
      RETURNING id`) as { id: string }[])[0]!.id;
    await sql`
      INSERT INTO payment_allocations (payment_id, invoice_id, amount_allocated)
      VALUES (${payment}::UUID, ${bill}::UUID, ${AMOUNT})`;

    await request(() => approveSupplierPayment(COMPANY, payment, USER));
    await expect(request(() => approveSupplierPayment(COMPANY, payment, USER)))
      .rejects.toThrow(/Cannot approve payment with status: approved/);

    await request(() => processSupplierPayment(COMPANY, payment, USER));
    await expect(request(() => processSupplierPayment(COMPANY, payment, USER)))
      .rejects.toThrow(/must be approved before processing/);

    expect(await journalCount(`Supplier payment ${TAG}-B`)).toBe(1);
    const b = (await sql`
      SELECT amount_paid::float8 AS paid FROM supplier_invoices WHERE id = ${bill}::UUID`) as { paid: number }[];
    expect(b[0]!.paid).toBeCloseTo(AMOUNT, 2);
  }, 60000);
});
