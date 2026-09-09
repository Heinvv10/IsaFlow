/**
 * K-065 — RED. `processSupplierPayment`
 * (src/modules/accounting/services/ap/supplierPaymentWorkflowService.ts:49-123
 * on origin/master) reads the payment with a plain SELECT
 * (`getSupplierPaymentById`, line 56 — no `FOR UPDATE`), decides on
 * `payment.status !== 'approved'` at line 58, and then flips the row with an
 * UPDATE at lines 108-114 whose WHERE names only `id` and `company_id`. There
 * is no source-status predicate and no row lock anywhere in the function.
 *
 * `approveSupplierPayment` in the same file has the same shape, and the sibling
 * bill path was given `lockSupplierInvoiceForUpdate` for exactly this reason.
 *
 * The interleave below is SEQUENCED, not raced: two clients, both request
 * transactions open, the second call issued only after the first has posted its
 * journal and before it commits. Under READ COMMITTED the second read cannot
 * see the first's write, and with no `FOR UPDATE` it does not block on the
 * payment row either — so both process.
 *
 * Expected on a fixed build: ONE journal, the payable debited once, and the
 * bill's `amount_paid` moved once. On origin/master: two journals, the payable
 * debited twice, and `amount_paid` at double the payment.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Pool, type PoolClient } from 'pg';
import { randomUUID } from 'crypto';
import { als } from '@/lib/als';
import { sql } from '@/lib/neon';
import { processSupplierPayment } from '@/modules/accounting/services/ap/supplierPaymentWorkflowService';

const DATABASE_URL = process.env.DATABASE_URL;
const describeIfDb = DATABASE_URL ? describe : describe.skip;

const COMPANY = randomUUID();
const USER = randomUUID();
const TAG = `K065-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;

let pool: Pool;
let supplier: string;
let bankAccount: string;

async function openTx(): Promise<PoolClient> {
  const c = await pool.connect();
  await c.query('BEGIN');
  return c;
}

function run<T>(c: PoolClient, fn: () => Promise<T>): Promise<T> {
  return als.run({ client: c, userId: USER, companyId: COMPANY, claims: {} } as never, fn);
}

describeIfDb('K-065 processSupplierPayment has no row lock and no source-status predicate', () => {
  beforeAll(async () => {
    pool = new Pool({ connectionString: DATABASE_URL, max: 4 });
    await sql`
      INSERT INTO companies (id, name, registration_number, created_at)
      VALUES (${COMPANY}::UUID, ${'K065 ' + TAG}, ${TAG}, NOW())`;
    supplier = ((await sql`
      INSERT INTO suppliers (name, company_id) VALUES (${'K065 ' + TAG}, ${COMPANY}::UUID)
      RETURNING id`) as { id: string }[])[0]!.id;
    const acct = async (code: string, name: string, type: string, subtype: string, normal: string) => {
      const rows = (await sql`
        INSERT INTO gl_accounts
          (company_id, account_code, account_name, account_type, account_subtype,
           normal_balance, is_active, is_system_account)
        VALUES (${COMPANY}::UUID, ${code}, ${name}, ${type}, ${subtype}, ${normal}, true, true)
        RETURNING id`) as { id: string }[];
      return rows[0]!.id;
    };
    await acct('2100', 'K065 AP', 'liability', 'payable', 'credit');
    bankAccount = await acct('1100', 'K065 Bank', 'asset', 'bank', 'debit');
  });

  afterAll(async () => {
    await sql`DELETE FROM payment_allocations WHERE payment_id IN (
      SELECT id FROM supplier_payments WHERE company_id = ${COMPANY}::UUID)`;
    await sql`UPDATE supplier_payments SET gl_journal_entry_id = NULL WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM supplier_payments WHERE company_id = ${COMPANY}::UUID`;
    await sql`UPDATE supplier_invoices SET gl_journal_entry_id = NULL WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM supplier_invoices WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM gl_journal_lines WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM gl_journal_entries WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM suppliers WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM gl_account_balances WHERE gl_account_id IN (
      SELECT id FROM gl_accounts WHERE company_id = ${COMPANY}::UUID)`;
    await sql`DELETE FROM gl_accounts WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM fiscal_periods WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM companies WHERE id = ${COMPANY}::UUID`;
    await pool.end();
  }, 60000);

  it('processes ONE journal when two overlapping requests process the same approved payment', async () => {
    const setup = await openTx();
    const { paymentId, invoiceId } = await run(setup, async () => {
      const inv = ((await sql`
        INSERT INTO supplier_invoices
          (company_id, supplier_id, invoice_number, invoice_date, subtotal,
           tax_rate, tax_amount, total_amount, amount_paid, status, created_by)
        VALUES (${COMPANY}::UUID, ${supplier}::UUID, ${TAG + '-BILL'}, '2026-06-30',
                100, 15, 15, 115, 0, 'approved', ${USER}::UUID)
        RETURNING id`) as { id: string }[])[0]!.id;
      const pay = ((await sql`
        INSERT INTO supplier_payments
          (company_id, supplier_id, payment_number, payment_date, total_amount,
           payment_method, bank_account_id, status, created_by, approved_by, approved_at)
        VALUES (${COMPANY}::UUID, ${supplier}::UUID, ${TAG + '-PAY'}, '2026-06-30', 115,
                'eft', ${bankAccount}::UUID, 'approved', ${USER}::UUID, ${USER}::UUID, NOW())
        RETURNING id`) as { id: string }[])[0]!.id;
      await sql`
        INSERT INTO payment_allocations (payment_id, invoice_id, amount_allocated)
        VALUES (${pay}::UUID, ${inv}::UUID, 115)`;
      return { paymentId: pay, invoiceId: inv };
    });
    await setup.query('COMMIT');
    setup.release();

    const c1 = await openTx();
    const c2 = await openTx();
    const c2Pid = (await c2.query('SELECT pg_backend_pid() AS pid')).rows[0].pid as number;
    try {
      await run(c1, () => processSupplierPayment(COMPANY, paymentId, USER));

      // c1 has NOT committed. c2 re-reads the payment, still sees 'approved',
      // and with no FOR UPDATE does not block on the payment row.
      const p2 = run(c2, () => processSupplierPayment(COMPANY, paymentId, USER));

      const probe = await pool.connect();
      let blocked = false;
      for (let i = 0; i < 200 && !blocked; i++) {
        const r = await probe.query(
          `SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND wait_event_type = 'Lock'`, [c2Pid],
        );
        blocked = r.rowCount === 1;
        if (!blocked) await new Promise((r2) => setTimeout(r2, 25));
      }
      probe.release();
      expect(blocked).toBe(true);

      await c1.query('COMMIT');
      await p2.catch(() => undefined);
      await c2.query('COMMIT');
    } finally {
      await c1.query('ROLLBACK').catch(() => {});
      await c2.query('ROLLBACK').catch(() => {});
      c1.release();
      c2.release();
    }

    // THE CLAIM: one payment, one journal.
    const journals = (await sql`
      SELECT count(*)::int AS n FROM gl_journal_entries
      WHERE company_id = ${COMPANY}::UUID AND source = 'auto_supplier_payment'`) as { n: number }[];
    expect(journals[0]!.n).toBe(1);

    // The payable is debited once — 115.00, not 230.00.
    const ap = (await sql`
      SELECT COALESCE(SUM(jl.debit), 0)::float8 AS debited
      FROM gl_journal_lines jl JOIN gl_accounts a ON a.id = jl.gl_account_id
      WHERE jl.company_id = ${COMPANY}::UUID AND a.account_code = '2100'`) as { debited: number }[];
    expect(ap[0]!.debited).toBeCloseTo(115, 2);

    // And the bill is settled once.
    const bill = (await sql`
      SELECT amount_paid::float8 AS paid FROM supplier_invoices
      WHERE id = ${invoiceId}::UUID`) as { paid: number }[];
    expect(bill[0]!.paid).toBeCloseTo(115, 2);

    // The single journal is balanced, and it agrees with the bill it settled.
    const je = (await sql`
      SELECT COALESCE(SUM(jl.debit), 0)::float8 AS dr,
             COALESCE(SUM(jl.credit), 0)::float8 AS cr
      FROM gl_journal_lines jl JOIN gl_journal_entries e ON e.id = jl.journal_entry_id
      WHERE e.company_id = ${COMPANY}::UUID AND e.source = 'auto_supplier_payment'`
    ) as { dr: number; cr: number }[];
    expect(je[0]!.dr).toBeCloseTo(je[0]!.cr, 2);
    expect(je[0]!.dr).toBeCloseTo(bill[0]!.paid, 2);
  }, 90000);

  // Adjacent case: a sequential RETRY — the caller re-issues after the first
  // call has committed. The status re-read must refuse rather than post again.
  it('refuses a retry of an already-processed payment', async () => {
    const setup = await openTx();
    const paymentId = await run(setup, async () => {
      const inv = ((await sql`
        INSERT INTO supplier_invoices
          (company_id, supplier_id, invoice_number, invoice_date, subtotal,
           tax_rate, tax_amount, total_amount, amount_paid, status, created_by)
        VALUES (${COMPANY}::UUID, ${supplier}::UUID, ${TAG + '-BILL2'}, '2026-06-30',
                200, 0, 0, 200, 0, 'approved', ${USER}::UUID)
        RETURNING id`) as { id: string }[])[0]!.id;
      const pay = ((await sql`
        INSERT INTO supplier_payments
          (company_id, supplier_id, payment_number, payment_date, total_amount,
           payment_method, bank_account_id, status, created_by, approved_by, approved_at)
        VALUES (${COMPANY}::UUID, ${supplier}::UUID, ${TAG + '-PAY2'}, '2026-06-30', 200,
                'eft', ${bankAccount}::UUID, 'approved', ${USER}::UUID, ${USER}::UUID, NOW())
        RETURNING id`) as { id: string }[])[0]!.id;
      await sql`
        INSERT INTO payment_allocations (payment_id, invoice_id, amount_allocated)
        VALUES (${pay}::UUID, ${inv}::UUID, 200)`;
      return pay;
    });
    await setup.query('COMMIT');
    setup.release();

    const first = await openTx();
    await run(first, () => processSupplierPayment(COMPANY, paymentId, USER));
    await first.query('COMMIT');
    first.release();

    const second = await openTx();
    await expect(
      run(second, () => processSupplierPayment(COMPANY, paymentId, USER)),
    ).rejects.toThrow(/must be approved/);
    await second.query('ROLLBACK');
    second.release();

    const journals = (await sql`
      SELECT count(*)::int AS n FROM gl_journal_entries
      WHERE company_id = ${COMPANY}::UUID AND description = ${'Supplier payment ' + TAG + '-PAY2'}`
    ) as { n: number }[];
    expect(journals[0]!.n).toBe(1);
  }, 90000);

  // Adjacent case: a payment belonging to another tenant is invisible, and the
  // lock must not leak it either — the wrong-tenant call reads as not-found.
  it('refuses to process a payment from another tenant', async () => {
    const other = randomUUID();
    const setup = await openTx();
    const paymentId = await run(setup, async () => ((await sql`
      INSERT INTO supplier_payments
        (company_id, supplier_id, payment_number, payment_date, total_amount,
         payment_method, bank_account_id, status, created_by, approved_by, approved_at)
      VALUES (${COMPANY}::UUID, ${supplier}::UUID, ${TAG + '-PAY3'}, '2026-06-30', 50,
              'eft', ${bankAccount}::UUID, 'approved', ${USER}::UUID, ${USER}::UUID, NOW())
      RETURNING id`) as { id: string }[])[0]!.id);
    await setup.query('COMMIT');
    setup.release();

    const c = await openTx();
    await expect(
      run(c, () => processSupplierPayment(other, paymentId, USER)),
    ).rejects.toThrow(/not found/);
    await c.query('ROLLBACK');
    c.release();

    const still = (await sql`
      SELECT status FROM supplier_payments WHERE id = ${paymentId}::UUID`) as { status: string }[];
    expect(still[0]!.status).toBe('approved');
  }, 90000);
});
