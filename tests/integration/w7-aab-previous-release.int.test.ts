/**
 * Wave 7 AAb (migration 1065): the previous release (AAb part 1, 95a60d9847) runs on this schema during a deploy and
 * after a rollback. Its author-array updates and reads, the uuid[] overload, and its real template and time-entry
 * INSERTs, as that release sends them: each INSERT is its statement's text with every `${…}` a numbered parameter.
 * The updates and reads carry the author expression of the statement named beside them, not all of its other columns.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { createUser, plantBill } from './r035-approval.helpers';
import { cleanupPr2, postableCompany } from './r035-pr2.helpers';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const companies: string[] = [];
const tokens: Record<string, string> = {};
let a: string, b: string, m: string;
beforeAll(async () => { a = await createUser(pool, tokens); b = await createUser(pool, tokens); m = await createUser(pool, tokens); });
afterAll(() => cleanupPr2(pool, companies, [a, b, m]));
const company = (members: [string, string][]) => postableCompany(pool, members, companies);

describe('the old colour (AAb part 1) runs on this schema', () => {
  it('its author-array updates and reads, and the uuid[] overload a practice copy calls', async () => {
    const c = await company([[a, 'owner']]);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const supplier = (await client.query("INSERT INTO suppliers(company_id,name) VALUES($1,'aab old') RETURNING id", [c])).rows[0].id;
      // supplierPaymentAuthors.recordBankDetailsSetter (part 1), a re-point then an append.
      for (const [repointed, by] of [[true, a], [false, m]] as const) {
        await client.query(`UPDATE suppliers SET bank_details_setters = approval_add_author(CASE WHEN $1 THEN NULL ELSE bank_details_setters END,
          $2::UUID) WHERE id = $3::UUID AND company_id = $4::UUID`, [repointed, by, supplier, c]);
      }
      expect((await client.query('SELECT bank_details_setters AS s FROM suppliers WHERE id = $1', [supplier])).rows[0].s).toEqual([a, m]);
      // supplierInvoiceContentEditor / manualJournalApproval (part 1): approval_add_author(col, $1::UUID).
      const bill = await plantBill(client, c, a);
      await client.query('UPDATE supplier_invoices SET content_authors = approval_add_author(content_authors, $1::UUID) WHERE id = $2', [m, bill.id]);
      expect((await client.query('SELECT content_authors AS s FROM supplier_invoices WHERE id = $1', [bill.id])).rows[0].s).toEqual([m]);
      // practiceTimeEntryWorkflow (part 1): the uuid[] overload. The INSERTs that use both forms are the next case.
      const r = await client.query(`SELECT ARRAY[$1::UUID]::text[] AS lit, approval_add_author($2::UUID[], $1::UUID)::text[] AS copy`, [a, `{${m}}`]);
      expect(r.rows[0]).toEqual({ lit: [a], copy: [m, a] });
      // customerInvoiceUpstreamAuthors / manualJournalAuthors (part 1): the author read as lower-case text.
      const read = await client.query(`SELECT lower(x) AS author FROM suppliers s, unnest(s.bank_details_setters::TEXT[] || ARRAY[NULL::text]) x
        WHERE s.id = $1 AND x ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'`, [supplier]);
      expect(read.rows.map((x) => x.author).sort()).toEqual([a, m].sort());
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('its template and time-entry INSERTs write their uuid[] authors into the text[] columns', async () => {
    const c = await company([[a, 'owner']]);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const customer = (await client.query("INSERT INTO customers(company_id,name) VALUES($1,'aab old') RETURNING id", [c])).rows[0].id;
      // recurringInvoiceService.createRecurringInvoice
      const ri = await client.query(`
    INSERT INTO recurring_invoices (
      company_id, template_name, client_id, project_id, frequency, next_run_date,
      end_date, description, line_items, subtotal, tax_rate, tax_amount,
      total_amount, payment_terms, created_by, content_authors
    ) VALUES (
      $1, $2, $3::UUID,
      $4, $5, $6,
      $7, $8,
      $9::JSONB, $10, $11,
      $12, $13, $14, $15,
      ARRAY[$16::UUID]
    ) RETURNING *`, [c, 'aab old', customer, null, 'monthly', '2027-01-01', null, null, '[]', 100, 15, 15, 115, null, a, a]);
      expect(ri.rows[0]).toMatchObject({ created_by: a, content_authors: [a] });
      // recurringTransactionService.createRecurringTemplate
      const rt = await client.query(`
    INSERT INTO recurring_transaction_templates
      (company_id, name, entity_type, template_data, frequency, next_run_date, is_active, auto_post, created_by,
       content_authors)
    VALUES (
      $1, $2, $3,
      $4::JSONB,
      $5, $6,
      $7, $8, $9, ARRAY[$10::UUID]
    )
    RETURNING *`, [c, 'aab old', 'journal_entry', '{}', 'monthly', '2027-01-01', true, false, a, a]);
      expect(rt.rows[0]).toMatchObject({ created_by: a, content_authors: [a] });
      // timeTrackingService.createTimeEntry: with a rate, the logger is an author; without, nobody.
      const time = (rate: number | null) => client.query(`
    INSERT INTO time_entries (
      company_id, user_id, project_name, task_description, entry_date,
      hours, rate, billable, customer_id, notes, content_authors
    ) VALUES (
      $1::UUID, $2::UUID, $3,
      $4, $5::DATE,
      $6, $7,
      $8, $9::UUID,
      $10,
      CASE WHEN $11::NUMERIC IS NOT NULL THEN ARRAY[$12::UUID] ELSE '{}'::UUID[] END
    ) RETURNING *`, [c, a, null, 'aab old', '2026-06-01', 1, rate, true, customer, null, rate, a]);
      expect((await time(100)).rows[0].content_authors).toEqual([a]);
      expect((await time(null)).rows[0].content_authors).toEqual([]);
      // practiceTimeEntryWorkflow.duplicatePracticeEntry: `m` copies a's entry, whose author is `b`.
      const copy = await client.query(`
    INSERT INTO time_entries (
      company_id, user_id, entry_date, hours,
      practice_client_id, job_category_id, work_item_id,
      task_description, notes, billable,
      applied_rate, line_total, rate, amount,
      origin, status, job_id, content_authors
    ) VALUES (
      $1::UUID, $2::UUID, $3::DATE, $4,
      $5::UUID, $6::UUID, $7::UUID,
      $8, $9, $10,
      $11, $12, $13, $14,
      'recurring', 'draft', $15::UUID,
      CASE WHEN $16::UUID IS DISTINCT FROM $17::UUID
           THEN approval_add_author($18::UUID[], $19::UUID) ELSE $20::UUID[] END
    ) RETURNING *`, [c, a, '2026-06-02', 1, null, null, null, 'aab old', null, false, null, null, null, null, null, m, a, `{${b}}`, m, `{${b}}`]);
      expect(copy.rows[0].content_authors).toEqual([b, m]);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});
