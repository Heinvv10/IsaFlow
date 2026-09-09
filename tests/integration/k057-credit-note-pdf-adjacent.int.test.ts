/**
 * K-057 adjacent cases — the two columns the credit-note PDF query replaced.
 *
 * The RED test only proves the query parses. These prove the replacements
 * actually feed the document and behave at the edges: the approver's name is
 * built from first_name / last_name and reaches the page, a note with no
 * approver still renders, a half-populated name carries no stray whitespace,
 * the customer is reached through client_id (credit_notes has no customer_id),
 * a supplier note with client_id NULL renders, and another tenant's note is
 * not found.
 *
 * jsPDF writes uncompressed text streams, so the rendered strings are readable
 * in the buffer — that is what makes "the name reaches the page" assertable
 * rather than just "the query did not throw".
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'crypto';
import { sql } from '@/lib/neon';
import { generateCreditNotePdf } from '@/modules/accounting/services/ar/invoicePdfService';

const DATABASE_URL = process.env.DATABASE_URL;
const describeIfDb = DATABASE_URL ? describe : describe.skip;

const COMPANY = randomUUID();
const OTHER = randomUUID();
const FULL_USER = randomUUID();
const HALF_USER = randomUUID();
const TAG = `K057A-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;

let customer: string;
let supplier: string;

async function makeNote(fields: {
  clientId?: string | null;
  supplierId?: string | null;
  approvedBy?: string | null;
}): Promise<string> {
  const rows = (await sql`
    INSERT INTO credit_notes
      (company_id, type, client_id, supplier_id, credit_note_number, credit_date,
       reason, subtotal, tax_rate, tax_amount, total_amount, status, created_by,
       approved_by, approved_at)
    VALUES (${COMPANY}::UUID, ${fields.supplierId ? 'supplier' : 'customer'},
            ${fields.clientId ?? null}, ${fields.supplierId ?? null},
            ${`CN-${randomUUID().slice(0, 8)}`}, '2026-03-31', 'K-057 adjacent',
            1000, 15, 150, 1150, 'approved', ${FULL_USER},
            ${fields.approvedBy ?? null},
            ${fields.approvedBy ? '2026-04-01' : null})
    RETURNING id`) as { id: string }[];
  return rows[0]!.id;
}

const text = (buf: Buffer): string => buf.toString('latin1');

describeIfDb('K-057 credit-note PDF renders from the columns that exist', () => {
  beforeAll(async () => {
    await sql`INSERT INTO companies (id, name) VALUES (${COMPANY}::UUID, ${'K057A ' + TAG}),
                                                     (${OTHER}::UUID, ${'K057A other ' + TAG})`;
    await sql`INSERT INTO users (id, email, first_name, last_name)
              VALUES (${FULL_USER}, ${FULL_USER + '@k057a.test'}, 'Thandiwe', 'Mokoena'),
                     (${HALF_USER}, ${HALF_USER + '@k057a.test'}, 'Solo', NULL)`;
    customer = ((await sql`INSERT INTO customers (company_id, name) VALUES (${COMPANY}::UUID, ${'K057A customer ' + TAG}) RETURNING id`) as { id: string }[])[0]!.id;
    supplier = ((await sql`INSERT INTO suppliers (company_id, name) VALUES (${COMPANY}::UUID, ${'K057A supplier ' + TAG}) RETURNING id`) as { id: string }[])[0]!.id;
  }, 60000);

  afterAll(async () => {
    await sql`DELETE FROM credit_notes WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM suppliers WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM customers WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM companies WHERE id IN (${COMPANY}::UUID, ${OTHER}::UUID)`;
    await sql`DELETE FROM users WHERE id IN (${FULL_USER}, ${HALF_USER})`;
  }, 60000);

  it('builds the approver name from first_name and last_name', async () => {
    const id = await makeNote({ clientId: customer, approvedBy: FULL_USER });
    const buf = await generateCreditNotePdf(COMPANY, id);
    expect(text(buf)).toContain('Approved by: Thandiwe Mokoena');
  }, 60000);

  it('reaches the customer through client_id', async () => {
    const id = await makeNote({ clientId: customer, approvedBy: FULL_USER });
    const buf = await generateCreditNotePdf(COMPANY, id);
    expect(text(buf)).toContain(`K057A customer ${TAG}`);
  }, 60000);

  it('renders a note that was never approved', async () => {
    const id = await makeNote({ clientId: customer, approvedBy: null });
    const buf = await generateCreditNotePdf(COMPANY, id);
    expect(Buffer.isBuffer(buf)).toBe(true);
    expect(buf.length).toBeGreaterThan(0);
    expect(text(buf)).not.toContain('Approved by:');
  }, 60000);

  it('carries no stray space when only first_name is set', async () => {
    const id = await makeNote({ clientId: customer, approvedBy: HALF_USER });
    const buf = await generateCreditNotePdf(COMPANY, id);
    const rendered = text(buf);
    expect(rendered).toContain('Approved by: Solo');
    expect(rendered).not.toContain('Approved by: Solo  ');
  }, 60000);

  it('renders a supplier note whose client_id is NULL', async () => {
    const id = await makeNote({ clientId: null, supplierId: supplier, approvedBy: FULL_USER });
    const buf = await generateCreditNotePdf(COMPANY, id);
    expect(buf.length).toBeGreaterThan(0);
    expect(text(buf)).toContain('Approved by: Thandiwe Mokoena');
  }, 60000);

  it('does not serve another tenant credit note', async () => {
    const id = await makeNote({ clientId: customer, approvedBy: FULL_USER });
    await expect(generateCreditNotePdf(OTHER, id)).rejects.toThrow(/not found/i);
  }, 60000);
});
