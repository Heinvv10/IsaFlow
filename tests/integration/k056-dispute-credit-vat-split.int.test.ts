/**
 * K-056 — RED. `resolveDispute(mode: 'resolve_with_credit')` builds the credit
 * note as `{ subtotal: disputed_amount, taxRate: 0 }`
 * (disputeService.ts:311-313).
 *
 * `disputed_amount` is a GROSS figure: `raiseDispute` bounds it by
 * `total_amount - amount_paid` (disputeService.ts:127-133), and total_amount is
 * VAT-inclusive. `createCreditNote` then computes
 * `taxAmount = subtotal * taxRate / 100` and `totalAmount = subtotal + taxAmount`
 * (creditNoteService.ts:113-115), so with taxRate 0 the whole gross amount is
 * booked as net and no VAT is reversed.
 *
 * On a R1,150 invoice (R1,000 + R150 VAT) disputed in full, the credit note
 * should be subtotal 1,000 / VAT 150 / total 1,150. It is instead
 * subtotal 1,150 / VAT 0 / total 1,150 — the customer's balance relief is
 * right, but revenue is reversed by R150 too much and R150 of output VAT
 * already declared to SARS is never recovered.
 *
 * Note the default in createCreditNote is taxRate 15; the dispute path passes
 * 0 explicitly, so this is not an omission that a default would cover.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'crypto';
import { sql } from '@/lib/neon';
import { raiseDispute, resolveDispute } from '@/modules/accounting/services/ar/disputeService';

const DATABASE_URL = process.env.DATABASE_URL;
const describeIfDb = DATABASE_URL ? describe : describe.skip;

const COMPANY = randomUUID();
const USER = randomUUID();
const TAG = `K056-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;

const NET = 1000;
const VAT = 150;
const GROSS = NET + VAT;

let customer: string;
let invoice: string;

describeIfDb('K-056 dispute credit note carries a VAT-inclusive net and zero VAT', () => {
  beforeAll(async () => {
    await sql`INSERT INTO companies (id, name, registration_number, created_at)
              VALUES (${COMPANY}::UUID, ${'K056 ' + TAG}, ${TAG}, NOW())`;
    await sql`INSERT INTO users (id, email) VALUES (${USER}, ${USER + '@k056.test'})`;
    customer = ((await sql`INSERT INTO customers (company_id, name) VALUES (${COMPANY}::UUID, ${'K056 ' + TAG}) RETURNING id`) as { id: string }[])[0]!.id;
    invoice = ((await sql`
      INSERT INTO customer_invoices
        (company_id, client_id, customer_id, invoice_number, invoice_date, due_date,
         status, subtotal, tax_rate, tax_amount, total_amount, amount_paid, created_by)
      VALUES (${COMPANY}::UUID, ${customer}::UUID, ${customer}::UUID, ${TAG}, '2026-01-15', '2026-02-15',
              'approved', ${NET}, 15, ${VAT}, ${GROSS}, 0, ${USER}::UUID)
      RETURNING id`) as { id: string }[])[0]!.id;
  }, 60000);

  afterAll(async () => {
    await sql`DELETE FROM customer_invoice_disputes WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM credit_notes WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM customer_invoices WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM customers WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM companies WHERE id = ${COMPANY}::UUID`;
    await sql`DELETE FROM users WHERE id = ${USER}`;
  }, 60000);

  it('splits the dispute credit into net and VAT', async () => {
    const dispute = await raiseDispute(COMPANY, {
      customerInvoiceId: invoice,
      reason: 'K-056 disputed in full',
      disputedAmount: GROSS,
      raisedBy: USER,
    });

    const resolved = await resolveDispute(COMPANY, dispute.id, USER, {
      mode: 'resolve_with_credit',
      creditDate: '2026-03-31',
    });
    expect(resolved.creditNoteId).toBeTruthy();

    const cn = (await sql`
      SELECT subtotal::float8 AS subtotal, tax_rate::float8 AS tax_rate,
             tax_amount::float8 AS tax_amount, total_amount::float8 AS total_amount
      FROM credit_notes WHERE id = ${resolved.creditNoteId!}::UUID`) as
      { subtotal: number; tax_rate: number; tax_amount: number; total_amount: number }[];

    // The gross relief is right on both builds — assert it so a fix that
    // shrinks the credit note to R1,000 fails too.
    expect(cn[0]!.total_amount).toBeCloseTo(GROSS, 2);
    // THE CLAIM: the net/VAT split.
    expect(cn[0]!.subtotal).toBeCloseTo(NET, 2);
    expect(cn[0]!.tax_amount).toBeCloseTo(VAT, 2);
  }, 60000);
});
