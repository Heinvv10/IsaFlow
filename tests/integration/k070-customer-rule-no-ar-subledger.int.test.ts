/**
 * K-070. `autoPostRuleLine`
 * (src/modules/accounting/services/bank/bankRuleAutoPostLine.ts) posts its OWN
 * journal rather than calling `allocateTransaction`. For `allocType='customer'`
 * on a deposit, `buildAutoCreateLines` debits the bank and CREDITS Accounts
 * Receivable (bankRulesMatchingHelpers.ts:144-151).
 *
 * The document that cash needs was created only on the supplier arm: the block
 * gated `if (allocType === 'supplier' && supplierId && !isDeposit)` calls
 * `recordSupplierBankPayment`. There was no customer counterpart —
 * `autoApplyCustomerReceipt` (ar/customerAutoAllocate.ts) was imported by
 * `bankAllocationService`, the ATTENDED path, and by nothing here.
 *
 * So a rule sweep credited the AR control account with no `customer_payments`
 * row behind it and no movement on the customer's open invoices: the GL said
 * the customer had paid, the subledger said they still owed, and no report or
 * apply tool could reach the cash.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Pool, type PoolClient } from 'pg';
import { randomUUID } from 'crypto';
import { als } from '@/lib/als';
import { sql } from '@/lib/neon';
import { autoPostRuleLine } from '@/modules/accounting/services/bank/bankRuleAutoPostLine';

const DATABASE_URL = process.env.DATABASE_URL;
const describeIfDb = DATABASE_URL ? describe : describe.skip;

const COMPANY = randomUUID();
const OTHER_COMPANY = randomUUID();
const USER = randomUUID();
const TAG = `K070-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;

let pool: Pool;
let bankAccount: string;
let arAccount: string;
/** `auto_allocate_strategy = 'oldest'` — this customer asked for application. */
let customer: string;
/** `auto_allocate_strategy = 'off'` — the receipt must exist but stay unapplied. */
let optOutCustomer: string;
let otherCustomer: string;
let otherInvoice: string;
let ruleId: string;

function run<T>(c: PoolClient, fn: () => Promise<T>): Promise<T> {
  return als.run({ client: c, userId: USER, companyId: COMPANY, claims: {} } as never, fn);
}

async function inTx<T>(fn: () => Promise<T>): Promise<T> {
  const c = await pool.connect();
  await c.query('BEGIN');
  try {
    const out = await run(c, fn);
    await c.query('COMMIT');
    return out;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

async function makeCustomer(companyId: string, name: string, strategy: string): Promise<string> {
  return ((await sql`
    INSERT INTO customers (name, company_id, auto_allocate_strategy)
    VALUES (${name}, ${companyId}::UUID, ${strategy})
    RETURNING id`) as { id: string }[])[0]!.id;
}

async function makeInvoice(
  companyId: string, customerId: string, number: string, date: string, total: number,
): Promise<string> {
  return ((await sql`
    INSERT INTO customer_invoices
      (company_id, customer_id, invoice_number, invoice_date, subtotal, tax_amount,
       total_amount, amount_paid, status, created_by)
    VALUES (${companyId}::UUID, ${customerId}::UUID, ${number}, ${date}::DATE,
            ${total}, 0, ${total}, 0, 'sent', ${USER}::UUID)
    RETURNING id`) as { id: string }[])[0]!.id;
}

async function makeTx(amount: number, label: string): Promise<string> {
  return ((await sql`
    INSERT INTO bank_transactions
      (company_id, bank_account_id, transaction_date, amount, description, status)
    VALUES (${COMPANY}::UUID, ${bankAccount}::UUID, '2026-06-30', ${amount},
            ${TAG + ' ' + label}, 'imported')
    RETURNING id`) as { id: string }[])[0]!.id;
}

/** The rule line exactly as `applyRules` calls it for a customer rule. */
function post(txRow: Record<string, unknown>, customerId: string) {
  return autoPostRuleLine({
    companyId: COMPANY,
    userId: USER,
    tx: txRow,
    rule: { id: ruleId, vat_code: 'none' },
    ruleName: 'K070 rule',
    allocType: 'customer',
    ruleGlAccountId: null,
    bankGlAccountId: bankAccount,
    apAccountId: null,
    arAccountId: arAccount,
    supplierName: null,
    supplierId: null,
    customerName: 'K070 Cust',
    customerId,
  });
}

async function receiptsFor(customerId: string): Promise<number> {
  const rows = (await sql`
    SELECT count(*)::int AS n FROM customer_payments
    WHERE company_id = ${COMPANY}::UUID AND client_id = ${customerId}::UUID`) as { n: number }[];
  return rows[0]!.n;
}

async function paidOn(invoiceId: string): Promise<number> {
  const rows = (await sql`
    SELECT COALESCE(amount_paid, 0)::float8 AS paid FROM customer_invoices
    WHERE id = ${invoiceId}::UUID`) as { paid: number }[];
  return rows[0]!.paid;
}

describeIfDb('K-070 a customer bank rule records the receipt in the AR subledger', () => {
  beforeAll(async () => {
    pool = new Pool({ connectionString: DATABASE_URL, max: 4 });
    for (const [id, label] of [[COMPANY, 'K070 '], [OTHER_COMPANY, 'K070 other ']] as const) {
      await sql`
        INSERT INTO companies (id, name, registration_number, created_at)
        VALUES (${id}::UUID, ${label + TAG}, ${label + TAG}, NOW())`;
    }
    const acct = async (code: string, name: string, type: string, subtype: string, normal: string) => ((await sql`
      INSERT INTO gl_accounts
        (company_id, account_code, account_name, account_type, account_subtype,
         normal_balance, is_active, is_system_account)
      VALUES (${COMPANY}::UUID, ${code}, ${name}, ${type}, ${subtype}, ${normal}, true, true)
      RETURNING id`) as { id: string }[])[0]!.id;
    bankAccount = await acct('1100', 'K070 Bank', 'asset', 'bank', 'debit');
    arAccount = await acct('1120', 'K070 AR', 'asset', 'receivable', 'debit');
    await acct('2300', 'K070 VAT Output', 'liability', 'vat_output', 'credit');
    customer = await makeCustomer(COMPANY, 'K070 Cust ' + TAG, 'oldest');
    optOutCustomer = await makeCustomer(COMPANY, 'K070 OptOut ' + TAG, 'off');
    otherCustomer = await makeCustomer(OTHER_COMPANY, 'K070 Other ' + TAG, 'oldest');
    otherInvoice = await makeInvoice(OTHER_COMPANY, otherCustomer, TAG + '-OTHER', '2026-06-01', 5000);
    await sql`
      INSERT INTO fiscal_periods
        (company_id, period_name, period_number, fiscal_year, start_date, end_date, status)
      VALUES (${COMPANY}::UUID, ${'K070 Jun 2026'}, 6, 2026, '2026-06-01', '2026-06-30', 'open')`;
    ruleId = ((await sql`
      INSERT INTO bank_rules (company_id, name, match_value, gl_account_id)
      VALUES (${COMPANY}::UUID, ${'K070 rule ' + TAG}, ${TAG}, ${arAccount}::UUID)
      RETURNING id`) as { id: string }[])[0]!.id;
  });

  afterAll(async () => {
    for (const id of [COMPANY, OTHER_COMPANY]) {
      await sql`DELETE FROM customer_payment_allocations WHERE payment_id IN (
        SELECT id FROM customer_payments WHERE company_id = ${id}::UUID)`;
      await sql`DELETE FROM customer_payments WHERE company_id = ${id}::UUID`;
      await sql`DELETE FROM customer_invoices WHERE company_id = ${id}::UUID`;
      await sql`DELETE FROM bank_transactions WHERE company_id = ${id}::UUID`;
      await sql`DELETE FROM bank_rules WHERE company_id = ${id}::UUID`;
      await sql`DELETE FROM customers WHERE company_id = ${id}::UUID`;
      await sql`DELETE FROM gl_journal_lines WHERE company_id = ${id}::UUID`;
      await sql`DELETE FROM gl_journal_entries WHERE company_id = ${id}::UUID`;
      await sql`DELETE FROM gl_account_balances WHERE gl_account_id IN (
        SELECT id FROM gl_accounts WHERE company_id = ${id}::UUID)`;
      await sql`DELETE FROM gl_accounts WHERE company_id = ${id}::UUID`;
      await sql`DELETE FROM fiscal_periods WHERE company_id = ${id}::UUID`;
      await sql`DELETE FROM companies WHERE id = ${id}::UUID`;
    }
    await pool.end();
  }, 60000);

  it('creates the receipt, applies it oldest-first, and leaves the journal balanced', async () => {
    const { older, newer, txId } = await inTx(async () => ({
      older: await makeInvoice(COMPANY, customer, TAG + '-A', '2026-06-10', 3000),
      newer: await makeInvoice(COMPANY, customer, TAG + '-B', '2026-06-30', 5000),
      txId: await makeTx(5000, 'customer receipt'),
    }));

    const outcome = await inTx(async () => {
      const tx = ((await sql`SELECT * FROM bank_transactions WHERE id = ${txId}::UUID`) as Record<string, unknown>[])[0]!;
      return post(tx, customer);
    });
    expect(outcome.kind).toBe('posted');
    const journalEntryId = (outcome as { journalEntryId: string }).journalEntryId;

    // The GL half: AR credited by the full receipt, and the journal balances.
    const ar = (await sql`
      SELECT COALESCE(SUM(jl.credit), 0)::float8 AS credited
      FROM gl_journal_lines jl JOIN gl_accounts a ON a.id = jl.gl_account_id
      WHERE jl.company_id = ${COMPANY}::UUID AND a.account_code = '1120'`) as { credited: number }[];
    expect(ar[0]!.credited).toBeCloseTo(5000, 2);
    const totals = (await sql`
      SELECT COALESCE(SUM(debit), 0)::float8 AS dr, COALESCE(SUM(credit), 0)::float8 AS cr
      FROM gl_journal_lines
      WHERE company_id = ${COMPANY}::UUID AND journal_entry_id = ${journalEntryId}::UUID`) as { dr: number; cr: number }[];
    expect(totals[0]!.dr).toBeCloseTo(5000, 2);
    expect(totals[0]!.cr).toBeCloseTo(5000, 2);

    // THE CLAIM: the subledger carries the same cash. One receipt document...
    expect(await receiptsFor(customer)).toBe(1);
    const receipt = (await sql`
      SELECT total_amount::float8 AS amt, status, gl_journal_entry_id, bank_account_id
      FROM customer_payments
      WHERE company_id = ${COMPANY}::UUID AND client_id = ${customer}::UUID`) as Record<string, unknown>[];
    expect(Number(receipt[0]!.amt)).toBeCloseTo(5000, 2);
    // Inserted 'confirmed' — the journal has posted, so a 'draft' receipt
    // would be refused as having no cash behind it — then moved to
    // 'reconciled' by the application that consumed all of it.
    expect(String(receipt[0]!.status)).toBe('reconciled');
    // It carries the journal this line posted, so the pair reverses together.
    expect(String(receipt[0]!.gl_journal_entry_id)).toBe(journalEntryId);
    expect(String(receipt[0]!.bank_account_id)).toBe(bankAccount);

    // ...applied OLDEST FIRST, the customer's stated strategy: the June 10
    // invoice is settled in full and the remainder lands on the June 30 one.
    expect(await paidOn(older)).toBeCloseTo(3000, 2);
    expect(await paidOn(newer)).toBeCloseTo(2000, 2);
  }, 90000);

  it('leaves a second company\'s customer and invoice untouched', async () => {
    expect(await paidOn(otherInvoice)).toBeCloseTo(0, 2);
    const rows = (await sql`
      SELECT count(*)::int AS n FROM customer_payments
      WHERE company_id = ${OTHER_COMPANY}::UUID`) as { n: number }[];
    expect(rows[0]!.n).toBe(0);
  }, 60000);

  it('does not create a second receipt when the same line is swept again', async () => {
    const txId = await inTx(async () => makeTx(1500, 'resweep'));
    const load = async () => ((await sql`
      SELECT * FROM bank_transactions WHERE id = ${txId}::UUID`) as Record<string, unknown>[])[0]!;

    const first = await inTx(async () => post(await load(), customer));
    expect(first.kind).toBe('posted');
    const after = await receiptsFor(customer);

    // The row now carries a matched_journal_line_id, so the lock re-check
    // refuses it — the sweep is safe to re-run over an already-posted line.
    const second = await inTx(async () => post(await load(), customer));
    expect(second.kind).toBe('raced');
    expect(await receiptsFor(customer)).toBe(after);
  }, 90000);

  it('creates no receipt for a customer REFUND, which is money going out', async () => {
    const before = await receiptsFor(customer);
    const txId = await inTx(async () => makeTx(-2000, 'customer refund'));
    const outcome = await inTx(async () => {
      const tx = ((await sql`SELECT * FROM bank_transactions WHERE id = ${txId}::UUID`) as Record<string, unknown>[])[0]!;
      return post(tx, customer);
    });
    expect(outcome.kind).toBe('posted');
    expect(await receiptsFor(customer)).toBe(before);
  }, 90000);

  it('records the receipt but applies nothing when the customer opted out', async () => {
    const { invoiceId, txId } = await inTx(async () => ({
      invoiceId: await makeInvoice(COMPANY, optOutCustomer, TAG + '-C', '2026-06-05', 1000),
      txId: await makeTx(1000, 'optout receipt'),
    }));
    const outcome = await inTx(async () => {
      const tx = ((await sql`SELECT * FROM bank_transactions WHERE id = ${txId}::UUID`) as Record<string, unknown>[])[0]!;
      return post(tx, optOutCustomer);
    });
    expect(outcome.kind).toBe('posted');

    // The document exists — the cash is reachable and correctable — but the
    // invoice is untouched, because applying it was never asked for.
    expect(await receiptsFor(optOutCustomer)).toBe(1);
    const receipt = (await sql`
      SELECT status FROM customer_payments
      WHERE company_id = ${COMPANY}::UUID AND client_id = ${optOutCustomer}::UUID`) as Record<string, unknown>[];
    expect(String(receipt[0]!.status)).toBe('confirmed');
    expect(await paidOn(invoiceId)).toBeCloseTo(0, 2);
  }, 90000);
});
