/**
 * K-055 — A write-off's amount was validated once, at creation, against the
 * invoice balance at that instant (writeOffService.ts:69-79). Approval
 * (`approveWriteOff`) rechecked nothing: it re-read the invoice only for its
 * VAT split, posted DR bad debt / CR AR for the stored amount, and added that
 * amount to `customer_invoices.amount_paid`.
 *
 * Nothing constrained the SET of draft write-offs against one invoice either —
 * `createWriteOff` compared each new amount to the CURRENT balance, and a draft
 * has not yet moved `amount_paid`. So two drafts could each claim the full
 * balance, and approving both relieved the receivable twice.
 *
 * No race is needed: the calls below are sequential and awaited.
 *
 * The fix has two halves and this file exercises both. Creation now subtracts
 * what other drafts already claim, so the second full-balance draft cannot be
 * created through the service at all — the first test therefore inserts it
 * directly, which is exactly the shape of the rows already sitting in the
 * database from before the fix, and proves the APPROVAL gate on its own.
 *
 * Every call runs inside an ALS-bound transaction that COMMITs even when the
 * service throws, mirroring withAuth (it ROLLBACKs only on >= 500). A refusal
 * that happened after a write would therefore persist that write, so the
 * assertions below also prove the guards run before the first write.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Pool } from 'pg';
import { randomUUID } from 'crypto';
import { als } from '@/lib/als';
import { sql } from '@/lib/neon';
import { createWriteOff, approveWriteOff } from '@/modules/accounting/services/ar/writeOffService';

const DATABASE_URL = process.env.DATABASE_URL;
const describeIfDb = DATABASE_URL ? describe : describe.skip;

const COMPANY = randomUUID();
const OTHER_COMPANY = randomUUID();
const USER = randomUUID();
const TAG = `K055-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
const TOTAL = 1150;

let pool: Pool;
let customer: string;
let invoice: string;
let partialInvoice: string;

/**
 * withAuth's contract, not a convenience wrapper: one transaction per call on
 * the ALS client, COMMITted even on a thrown service error.
 */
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
  const rows = (await sql`
    INSERT INTO gl_accounts
      (company_id, account_code, account_name, account_type, account_subtype,
       normal_balance, is_active, is_system_account)
    VALUES (${COMPANY}::UUID, ${code}, ${name}, ${type}, ${subtype}, ${normal}, true, true)
    RETURNING id`) as { id: string }[];
  return rows[0]!.id;
}

async function makeInvoice(number: string, total: number, paid: number) {
  const rows = (await sql`
    INSERT INTO customer_invoices
      (company_id, client_id, customer_id, invoice_number, invoice_date, due_date,
       status, subtotal, tax_rate, tax_amount, total_amount, amount_paid, created_by)
    VALUES (${COMPANY}::UUID, ${customer}::UUID, ${customer}::UUID, ${number}, '2026-01-15', '2026-02-15',
            'approved', ${total / 1.15}, 15, ${total - total / 1.15}, ${total}, ${paid}, ${USER}::UUID)
    RETURNING id`) as { id: string }[];
  return rows[0]!.id;
}

async function insertDraftWriteOff(invoiceId: string, amount: number) {
  const rows = (await sql`
    INSERT INTO customer_write_offs
      (company_id, client_id, invoice_id, amount, reason, write_off_date, created_by)
    VALUES (${COMPANY}::UUID, ${customer}::UUID, ${invoiceId}::UUID, ${amount},
            'K-055 pre-existing draft', '2026-03-31', ${USER}::UUID)
    RETURNING id`) as { id: string }[];
  return rows[0]!.id;
}

async function arCredited(): Promise<number> {
  const rows = (await sql`
    SELECT COALESCE(SUM(jl.credit), 0)::float8 AS credited
    FROM gl_journal_lines jl
    JOIN gl_accounts a ON a.id = jl.gl_account_id
    WHERE jl.company_id = ${COMPANY}::UUID AND a.account_code = '1100'`) as { credited: number }[];
  return rows[0]!.credited;
}

/** Every posted journal for this company debits exactly what it credits. */
async function unbalancedJournals(): Promise<number> {
  const rows = (await sql`
    SELECT count(*)::int AS n FROM (
      SELECT jl.journal_entry_id
      FROM gl_journal_lines jl
      WHERE jl.company_id = ${COMPANY}::UUID
      GROUP BY jl.journal_entry_id
      HAVING ABS(SUM(jl.debit) - SUM(jl.credit)) > 0.005
    ) x`) as { n: number }[];
  return rows[0]!.n;
}

describeIfDb('K-055 write-off approval never re-validates the invoice balance', () => {
  beforeAll(async () => {
    pool = new Pool({ connectionString: DATABASE_URL, max: 4 });
    await sql`INSERT INTO companies (id, name, registration_number, created_at)
              VALUES (${COMPANY}::UUID, ${'K055 ' + TAG}, ${TAG}, NOW())`;
    customer = ((await sql`INSERT INTO customers (company_id, name) VALUES (${COMPANY}::UUID, ${'K055 ' + TAG}) RETURNING id`) as { id: string }[])[0]!.id;
    await acct('6400', 'K055 Admin Expense', 'expense', 'admin_expense', 'debit');
    await acct('1100', 'K055 AR', 'asset', 'receivable', 'debit');
    await acct('2300', 'K055 VAT Output', 'liability', 'vat_output', 'credit');
    invoice = await makeInvoice(TAG, TOTAL, 0);
    partialInvoice = await makeInvoice(`${TAG}-P`, TOTAL, 0);
  }, 60000);

  afterAll(async () => {
    await sql`UPDATE customer_write_offs SET gl_journal_entry_id = NULL WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM customer_write_offs WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM gl_journal_lines WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM gl_journal_entries WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM customer_invoices WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM customers WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM gl_account_balances WHERE gl_account_id IN (SELECT id FROM gl_accounts WHERE company_id = ${COMPANY}::UUID)`;
    await sql`DELETE FROM gl_accounts WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM fiscal_periods WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM companies WHERE id = ${COMPANY}::UUID`;
    await pool.end();
  }, 60000);

  it('cannot write the same balance off twice', async () => {
    const a = await request(() => createWriteOff(COMPANY, {
      clientId: customer, invoiceId: invoice, amount: TOTAL,
      reason: 'K-055 bad debt', writeOffDate: '2026-03-31',
    }, USER));
    // A second full-balance draft as it exists in the database today: created
    // before the creation guard landed, so it bypasses that guard entirely and
    // leaves only the approval gate between it and a double relief.
    const b = await insertDraftWriteOff(invoice, TOTAL);

    await request(() => approveWriteOff(COMPANY, a.id, USER));
    // THE CLAIM: approval must re-validate. On origin/master this resolves.
    let secondRefused = false;
    try {
      await request(() => approveWriteOff(COMPANY, b, USER));
    } catch {
      secondRefused = true;
    }

    const inv = (await sql`
      SELECT total_amount::float8 AS total, amount_paid::float8 AS paid
      FROM customer_invoices WHERE id = ${invoice}::UUID`) as { total: number; paid: number }[];
    // A debt owed once cannot be relieved twice.
    expect(inv[0]!.paid).toBeLessThanOrEqual(inv[0]!.total + 0.01);
    expect(inv[0]!.paid).toBeCloseTo(TOTAL, 2);
    expect(await arCredited()).toBeCloseTo(TOTAL, 2);
    expect(secondRefused).toBe(true);

    // The refused approval left the draft alone and posted nothing: the
    // surrounding transaction COMMITted, so any write it had made would be here.
    const rejected = (await sql`
      SELECT status, gl_journal_entry_id FROM customer_write_offs WHERE id = ${b}::UUID`) as {
      status: string; gl_journal_entry_id: string | null;
    }[];
    expect(rejected[0]!.status).toBe('draft');
    expect(rejected[0]!.gl_journal_entry_id).toBeNull();
    expect(await unbalancedJournals()).toBe(0);
  }, 60000);

  it('refuses to CREATE a second draft that would over-claim the balance', async () => {
    const inv = await makeInvoice(`${TAG}-C`, TOTAL, 0);
    const input = {
      clientId: customer, invoiceId: inv, amount: TOTAL,
      reason: 'K-055 creation guard', writeOffDate: '2026-03-31',
    };
    await request(() => createWriteOff(COMPANY, input, USER));
    await expect(request(() => createWriteOff(COMPANY, input, USER)))
      .rejects.toThrow(/exceeds invoice balance/);

    const drafts = (await sql`
      SELECT count(*)::int AS n FROM customer_write_offs
      WHERE company_id = ${COMPANY}::UUID AND invoice_id = ${inv}::UUID`) as { n: number }[];
    expect(drafts[0]!.n).toBe(1);
  }, 60000);

  it('still allows a write-off of the REMAINING balance after a partial one', async () => {
    // The mirror defect: a guard that refuses the second write-off outright
    // would block legitimate partial write-offs. 400 of 1150, then the 750 left.
    const first = await request(() => createWriteOff(COMPANY, {
      clientId: customer, invoiceId: partialInvoice, amount: 400,
      reason: 'K-055 partial one', writeOffDate: '2026-03-31',
    }, USER));
    await request(() => approveWriteOff(COMPANY, first.id, USER));

    const second = await request(() => createWriteOff(COMPANY, {
      clientId: customer, invoiceId: partialInvoice, amount: 750,
      reason: 'K-055 partial two', writeOffDate: '2026-03-31',
    }, USER));
    await request(() => approveWriteOff(COMPANY, second.id, USER));

    const inv = (await sql`
      SELECT amount_paid::float8 AS paid, total_amount::float8 AS total
      FROM customer_invoices WHERE id = ${partialInvoice}::UUID`) as { paid: number; total: number }[];
    expect(inv[0]!.paid).toBeCloseTo(TOTAL, 2);
    expect(inv[0]!.paid).toBeLessThanOrEqual(inv[0]!.total + 0.01);
    expect(await unbalancedJournals()).toBe(0);
  }, 60000);

  it('refuses to approve another tenant\'s write-off and writes nothing', async () => {
    const inv = await makeInvoice(`${TAG}-T`, TOTAL, 0);
    const wo = await insertDraftWriteOff(inv, TOTAL);

    await expect(request(() => approveWriteOff(OTHER_COMPANY, wo, USER)))
      .rejects.toThrow(/not found/i);

    const row = (await sql`
      SELECT status, gl_journal_entry_id FROM customer_write_offs WHERE id = ${wo}::UUID`) as {
      status: string; gl_journal_entry_id: string | null;
    }[];
    expect(row[0]!.status).toBe('draft');
    expect(row[0]!.gl_journal_entry_id).toBeNull();

    const paid = (await sql`
      SELECT amount_paid::float8 AS paid FROM customer_invoices WHERE id = ${inv}::UUID`) as { paid: number }[];
    expect(paid[0]!.paid).toBeCloseTo(0, 2);
  }, 60000);
});
