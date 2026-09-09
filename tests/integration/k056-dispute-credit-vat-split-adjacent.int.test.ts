/**
 * K-056 adjacent cases — the VAT treatment the dispute credit has to inherit.
 *
 * `disputed_amount` is a GROSS figure, so `resolveDispute` derives the note's
 * net/VAT split from the disputed invoice rather than booking the whole gross
 * as net at zero VAT. These cases pin the treatments the split must respect:
 * zero-rated / exempt (no VAT to reverse), a mixed-rate invoice credited in
 * full (the blended proportion), a line-scoped dispute (that line's own rate),
 * a gross that does not divide cleanly (the gross is preserved to the cent),
 * the resulting GL journal (balanced, revenue and output VAT reversed
 * proportionally), and another tenant's dispute (not found).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'crypto';
import { Pool } from 'pg';
import { als } from '@/lib/als';
import { sql } from '@/lib/neon';
import { raiseDispute, resolveDispute } from '@/modules/accounting/services/ar/disputeService';
import { approveCreditNote } from '@/modules/accounting/services/ar/creditNoteService';

const DATABASE_URL = process.env.DATABASE_URL;
const describeIfDb = DATABASE_URL ? describe : describe.skip;

const COMPANY = randomUUID();
const OTHER = randomUUID();
const USER = randomUUID();
const TAG = `K056A-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;

let pool: Pool;
let customer: string;

interface Split { subtotal: number; tax_rate: number; tax_amount: number; total_amount: number }

async function inTx<T>(fn: () => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await als.run(
      { client, userId: USER, companyId: COMPANY, claims: {} } as never,
      fn,
    );
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** An approved invoice with the given header split. Returns its id. */
async function makeInvoice(net: number, rate: number, vat: number): Promise<string> {
  const rows = (await sql`
    INSERT INTO customer_invoices
      (company_id, client_id, customer_id, invoice_number, invoice_date, due_date,
       status, subtotal, tax_rate, tax_amount, total_amount, amount_paid, created_by)
    VALUES (${COMPANY}::UUID, ${customer}::UUID, ${customer}::UUID,
            ${`${TAG}-${randomUUID().slice(0, 8)}`}, '2026-01-15', '2026-02-15',
            'approved', ${net}, ${rate}, ${vat}, ${net + vat}, 0, ${USER}::UUID)
    RETURNING id`) as { id: string }[];
  return rows[0]!.id;
}

async function makeLine(invoiceId: string, amount: number, rate: number): Promise<string> {
  const rows = (await sql`
    INSERT INTO customer_invoice_items (invoice_id, description, quantity, unit_price, amount, tax_rate)
    VALUES (${invoiceId}::UUID, ${`${TAG} line`}, 1, ${amount}, ${amount}, ${rate})
    RETURNING id`) as { id: string }[];
  return rows[0]!.id;
}

/** Raise then credit-resolve a dispute; return the credit note's split. */
async function creditFor(
  invoiceId: string,
  gross: number,
  lineId?: string,
): Promise<Split & { id: string }> {
  const dispute = await raiseDispute(COMPANY, {
    customerInvoiceId: invoiceId,
    customerInvoiceLineId: lineId ?? null,
    reason: 'K-056 adjacent',
    disputedAmount: gross,
    raisedBy: USER,
  });
  const resolved = await resolveDispute(COMPANY, dispute.id, USER, {
    mode: 'resolve_with_credit',
    creditDate: '2026-03-31',
  });
  const rows = (await sql`
    SELECT subtotal::float8 AS subtotal, tax_rate::float8 AS tax_rate,
           tax_amount::float8 AS tax_amount, total_amount::float8 AS total_amount
    FROM credit_notes WHERE id = ${resolved.creditNoteId!}::UUID
      AND company_id = ${COMPANY}::UUID`) as Split[];
  return { ...rows[0]!, id: resolved.creditNoteId! };
}

describeIfDb('K-056 dispute credit inherits the invoice VAT treatment', () => {
  beforeAll(async () => {
    pool = new Pool({ connectionString: DATABASE_URL, max: 4 });
    await sql`INSERT INTO companies (id, name) VALUES (${COMPANY}::UUID, ${'K056A ' + TAG}),
                                                     (${OTHER}::UUID, ${'K056A other ' + TAG})`;
    await sql`INSERT INTO users (id, email, role, is_active) VALUES (${USER}, ${USER + '@k056a.test'}, 'admin', true)`;
    await sql`INSERT INTO fiscal_periods (company_id, period_name, period_number, fiscal_year, start_date, end_date, status)
              VALUES (${COMPANY}::UUID, ${'K056A year'}, 1, 2026, '2026-01-01', '2026-12-31', 'open')`;
    await sql`INSERT INTO gl_accounts (company_id, account_code, account_name, account_type, account_subtype, normal_balance, is_active, is_system_account)
              VALUES (${COMPANY}::UUID, 'K1100', 'Accounts receivable', 'asset', 'receivable', 'debit', true, true),
                     (${COMPANY}::UUID, 'K4000', 'Sales', 'revenue', 'default_revenue', 'credit', true, true),
                     (${COMPANY}::UUID, 'K2200', 'VAT output', 'liability', 'vat_output', 'credit', true, true)`;
    customer = ((await sql`INSERT INTO customers (company_id, name) VALUES (${COMPANY}::UUID, ${'K056A ' + TAG}) RETURNING id`) as { id: string }[])[0]!.id;
  }, 60000);

  afterAll(async () => {
    const je = ((await sql`SELECT gl_journal_entry_id AS id FROM credit_notes
                           WHERE company_id = ${COMPANY}::UUID AND gl_journal_entry_id IS NOT NULL`) as { id: string }[]).map((r) => r.id);
    await sql`DELETE FROM customer_invoice_disputes WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM credit_notes WHERE company_id = ${COMPANY}::UUID`;
    if (je.length) {
      await sql`DELETE FROM gl_journal_lines WHERE journal_entry_id = ANY(${je}::UUID[])`;
      await sql`DELETE FROM gl_journal_entries WHERE id = ANY(${je}::UUID[])`;
    }
    await sql`DELETE FROM customer_invoice_items WHERE invoice_id IN (SELECT id FROM customer_invoices WHERE company_id = ${COMPANY}::UUID)`;
    await sql`DELETE FROM customer_invoices WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM customers WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM gl_account_balances WHERE gl_account_id IN (SELECT id FROM gl_accounts WHERE company_id = ${COMPANY}::UUID)`;
    await sql`DELETE FROM gl_accounts WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM fiscal_periods WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM companies WHERE id IN (${COMPANY}::UUID, ${OTHER}::UUID)`;
    await sql`DELETE FROM users WHERE id = ${USER}`;
    await pool.end();
  }, 60000);

  it('reverses no VAT on a zero-rated invoice', async () => {
    const inv = await makeInvoice(1000, 0, 0);
    const cn = await creditFor(inv, 1000);
    expect(cn.total_amount).toBeCloseTo(1000, 2);
    expect(cn.subtotal).toBeCloseTo(1000, 2);
    expect(cn.tax_amount).toBeCloseTo(0, 2);
    expect(cn.tax_rate).toBeCloseTo(0, 2);
  }, 60000);

  it('uses the blended proportion when a mixed-rate invoice is credited in full', async () => {
    // 1,000 standard-rated + 500 zero-rated: net 1,500, VAT 150, gross 1,650.
    const inv = await makeInvoice(1500, 15, 150);
    await makeLine(inv, 1000, 15);
    await makeLine(inv, 500, 0);
    const cn = await creditFor(inv, 1650);
    expect(cn.total_amount).toBeCloseTo(1650, 2);
    expect(cn.subtotal).toBeCloseTo(1500, 2);
    expect(cn.tax_amount).toBeCloseTo(150, 2);
  }, 60000);

  it('takes the disputed line own rate on a mixed-rate invoice', async () => {
    const inv = await makeInvoice(1500, 15, 150);
    const standard = await makeLine(inv, 1000, 15);
    const zero = await makeLine(inv, 500, 0);

    const zeroNote = await creditFor(inv, 500, zero);
    expect(zeroNote.total_amount).toBeCloseTo(500, 2);
    expect(zeroNote.subtotal).toBeCloseTo(500, 2);
    expect(zeroNote.tax_amount).toBeCloseTo(0, 2);

    const stdNote = await creditFor(inv, 1150, standard);
    expect(stdNote.total_amount).toBeCloseTo(1150, 2);
    expect(stdNote.subtotal).toBeCloseTo(1000, 2);
    expect(stdNote.tax_amount).toBeCloseTo(150, 2);
  }, 60000);

  it('preserves the disputed gross to the cent when it does not divide cleanly', async () => {
    const inv = await makeInvoice(1000, 15, 150);
    const cn = await creditFor(inv, 100.01);
    // VAT = round(100.01 x 15 / 115, 2) = 13.04; net = the remainder, not a
    // second independent rounding, so subtotal + tax_amount is exactly 100.01.
    expect(cn.tax_amount).toBeCloseTo(13.04, 2);
    expect(cn.subtotal).toBeCloseTo(86.97, 2);
    expect(cn.total_amount).toBeCloseTo(100.01, 2);
    expect(cn.subtotal + cn.tax_amount).toBeCloseTo(100.01, 2);
  }, 60000);

  it('posts a balanced journal that reverses revenue and output VAT separately', async () => {
    const inv = await makeInvoice(1000, 15, 150);
    const cn = await creditFor(inv, 1150);
    await inTx(() => approveCreditNote(COMPANY, cn.id, USER));

    const lines = (await sql`
      SELECT ga.account_subtype AS subtype, l.debit::float8 AS debit, l.credit::float8 AS credit
      FROM credit_notes c
      JOIN gl_journal_lines l ON l.journal_entry_id = c.gl_journal_entry_id
      JOIN gl_accounts ga ON ga.id = l.gl_account_id
      WHERE c.id = ${cn.id}::UUID AND c.company_id = ${COMPANY}::UUID
      ORDER BY ga.account_subtype`) as { subtype: string; debit: number; credit: number }[];

    const debits = lines.reduce((s, l) => s + l.debit, 0);
    const credits = lines.reduce((s, l) => s + l.credit, 0);
    expect(debits).toBeCloseTo(credits, 2);
    expect(debits).toBeCloseTo(1150, 2);

    const by = (s: string) => lines.find((l) => l.subtype === s);
    expect(by('default_revenue')!.debit).toBeCloseTo(1000, 2);
    expect(by('vat_output')!.debit).toBeCloseTo(150, 2);
    expect(by('receivable')!.credit).toBeCloseTo(1150, 2);
  }, 60000);

  it('refuses to resolve another tenant dispute', async () => {
    const inv = await makeInvoice(1000, 15, 150);
    const dispute = await raiseDispute(COMPANY, {
      customerInvoiceId: inv,
      reason: 'K-056 cross tenant',
      disputedAmount: 1150,
      raisedBy: USER,
    });
    await expect(
      resolveDispute(OTHER, dispute.id, USER, { mode: 'resolve_with_credit', creditDate: '2026-03-31' }),
    ).rejects.toThrow(/not found/i);
    const notes = (await sql`SELECT count(*)::int AS n FROM credit_notes WHERE company_id = ${OTHER}::UUID`) as { n: number }[];
    expect(notes[0]!.n).toBe(0);
  }, 60000);
});
