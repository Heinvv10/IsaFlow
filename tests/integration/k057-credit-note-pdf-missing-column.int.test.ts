/**
 * K-057 — RED. `generateCreditNotePdf` (creditNotePdfBuilder.ts:21-39) selects
 * two columns that do not exist in the production schema:
 *
 *   cn.customer_id  — `credit_notes` has client_id, not customer_id.
 *                     COALESCE(cn.client_id, cn.customer_id), line 33.
 *   u.full_name     — `users` has first_name / last_name, no full_name.
 *                     line 36.
 *
 * The first one raises 42703 before the plan is built, so EVERY credit-note
 * PDF request through pages/api/accounting/credit-note-pdf.ts:26 throws, for
 * every company, unconditionally. Fixing only the COALESCE surfaces the
 * second error, so both must go in the same change.
 *
 * Expected on a fixed build: a PDF buffer. On origin/master: 42703.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'crypto';
import { sql } from '@/lib/neon';
import { generateCreditNotePdf } from '@/modules/accounting/services/ar/invoicePdfService';

const DATABASE_URL = process.env.DATABASE_URL;
const describeIfDb = DATABASE_URL ? describe : describe.skip;

const COMPANY = randomUUID();
const USER = randomUUID();
const TAG = `K057-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;

let creditNote: string;

describeIfDb('K-057 credit-note PDF selects columns the schema does not have', () => {
  beforeAll(async () => {
    await sql`INSERT INTO companies (id, name, registration_number, created_at)
              VALUES (${COMPANY}::UUID, ${'K057 ' + TAG}, ${TAG}, NOW())`;
    await sql`INSERT INTO users (id, email) VALUES (${USER}, ${USER + '@k057.test'})`;
    const customer = ((await sql`INSERT INTO customers (company_id, name) VALUES (${COMPANY}::UUID, ${'K057 ' + TAG}) RETURNING id`) as { id: string }[])[0]!.id;
    creditNote = ((await sql`
      INSERT INTO credit_notes
        (company_id, type, client_id, credit_note_number, credit_date, reason,
         subtotal, tax_rate, tax_amount, total_amount, status, created_by, approved_by)
      VALUES (${COMPANY}::UUID, 'customer', ${customer}::UUID, ${TAG}, '2026-03-31', 'K-057',
              1000, 15, 150, 1150, 'approved', ${USER}, ${USER})
      RETURNING id`) as { id: string }[])[0]!.id;
  }, 60000);

  afterAll(async () => {
    await sql`DELETE FROM credit_notes WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM customers WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM companies WHERE id = ${COMPANY}::UUID`;
    await sql`DELETE FROM users WHERE id = ${USER}`;
  }, 60000);

  it('renders a PDF for an approved credit note', async () => {
    const buf = await generateCreditNotePdf(COMPANY, creditNote);
    expect(Buffer.isBuffer(buf)).toBe(true);
    expect(buf.length).toBeGreaterThan(0);
  }, 60000);
});
