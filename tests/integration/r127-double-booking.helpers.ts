// Fixture for the R-127 reproduction: does attachEvidenceToProvisional's flip
// of a bank-first provisional journal leave a later-approved supplier
// invoice's own Expense/VAT/AP journal double-booking the expense and input
// VAT for the same slip? Own tables, own company — no dependency on any other
// register item's fixture.
import { afterAll, beforeAll } from 'vitest';
import { Pool } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { als } from '@/lib/als';

assertDisposable();
export const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 });

export const company = crypto.randomUUID();
export const user = crypto.randomUUID();
export const supplier = crypto.randomUUID();
export const bankGl = crypto.randomUUID();
export const expenseGl = crypto.randomUUID();
export const vatGl = crypto.randomUUID();
export const payableGl = crypto.randomUUID();
export const today = new Date().toISOString().slice(0, 10);

export function useR127Fixture(): void {
  beforeAll(async () => {
    await pool.query('INSERT INTO companies(id,name) VALUES($1,$2)', [company, 'R127 owner']);
    await pool.query("INSERT INTO users(id,email,role,is_active) VALUES($1,$2,'admin',true)", [user, `${user}@test.local`]);
    await pool.query("INSERT INTO company_users(company_id,user_id,role) VALUES($1,$2,'admin')", [company, user]);
    await pool.query(
      `INSERT INTO gl_accounts(id,company_id,account_code,account_name,account_type,normal_balance,is_active,
                               is_system_account,account_subtype)
       VALUES ($1,$5,'R127BK','R127 Bank','asset','debit',true,true,'bank'),
              ($2,$5,'R127EX','R127 Expense','expense','debit',true,true,'default_expense'),
              ($3,$5,'R127VI','R127 VAT Input','asset','debit',true,true,'vat_input'),
              ($4,$5,'R127AP','R127 Accounts Payable','liability','credit',true,true,'payable')`,
      [bankGl, expenseGl, vatGl, payableGl, company],
    );
    await pool.query(
      `INSERT INTO fiscal_periods(company_id,period_name,period_number,fiscal_year,start_date,end_date,status)
       VALUES($1,'R127 year',1,2026,'2026-01-01','2026-12-31','open')`,
      [company],
    );
    await pool.query(
      "INSERT INTO suppliers(id,company_id,name,vat_number,is_active) VALUES($1,$2,'R127 Supplies CC','4123456789',true)",
      [supplier, company],
    );
  }, 60_000);

  afterAll(async () => {
    try {
      await pool.query('UPDATE bank_transactions SET provisional_je_id=NULL, matched_journal_line_id=NULL WHERE company_id=$1', [company]);
      await pool.query('DELETE FROM bank_transactions WHERE company_id=$1', [company]);
      await pool.query('UPDATE supplier_invoices SET gl_journal_entry_id=NULL WHERE company_id=$1', [company]);
      await pool.query('DELETE FROM supplier_invoice_items WHERE supplier_invoice_id IN (SELECT id FROM supplier_invoices WHERE company_id=$1)', [company]);
      await pool.query('DELETE FROM supplier_invoices WHERE company_id=$1', [company]);
      await pool.query('DELETE FROM gl_journal_lines WHERE journal_entry_id IN (SELECT id FROM gl_journal_entries WHERE company_id=$1)', [company]);
      await pool.query('UPDATE gl_journal_entries SET reversal_of_id=NULL WHERE company_id=$1', [company]);
      await pool.query('DELETE FROM gl_journal_entries WHERE company_id=$1', [company]);
      await pool.query('DELETE FROM captured_documents WHERE company_id=$1', [company]);
      await pool.query('DELETE FROM suppliers WHERE company_id=$1', [company]);
      await pool.query('DELETE FROM gl_account_balances WHERE gl_account_id IN (SELECT id FROM gl_accounts WHERE company_id=$1)', [company]);
      await pool.query('DELETE FROM gl_accounts WHERE company_id=$1', [company]);
      await pool.query('DELETE FROM fiscal_periods WHERE company_id=$1', [company]);
      await pool.query('DELETE FROM company_users WHERE company_id=$1', [company]);
      await pool.query('DELETE FROM companies WHERE id=$1', [company]);
      await pool.query('DELETE FROM users WHERE id=$1', [user]);
    } finally {
      await pool.end();
    }
  }, 60_000);
}

/**
 * A posted bank-first provisional journal exactly as postProvisional leaves
 * it: DR expense (net) / DR VAT input / CR bank, needs_evidence = true, and
 * the bank line at status = 'provisional' pointing at it.
 */
export async function seedProvisional(opts: { totalAmount: number; supplierId?: string | null }): Promise<{ je: string; bt: string }> {
  const je = crypto.randomUUID();
  const bt = crypto.randomUUID();
  const net = Math.round((opts.totalAmount * 100 / 115) * 100) / 100;
  const vat = Math.round((opts.totalAmount - net) * 100) / 100;
  await pool.query(
    `INSERT INTO gl_journal_entries(id,company_id,entry_date,description,source,status,created_by,
                                    posting_agent,needs_evidence)
     VALUES($1,$2,$3,'R127 provisional bank allocation','auto_bank_recon','draft',$4,'ai-provisional:v1',true)`,
    [je, company, today, user],
  );
  await pool.query(
    `INSERT INTO gl_journal_lines(company_id,journal_entry_id,gl_account_id,debit,credit,description,vat_type)
     VALUES ($1,$2,$3,$4,0,'R127 provisional expense',NULL),
            ($1,$2,$5,$6,0,'R127 provisional VAT','standard'),
            ($1,$2,$7,0,$8,'R127 provisional bank allocation',NULL)`,
    [company, je, expenseGl, net, vatGl, vat, bankGl, opts.totalAmount],
  );
  await pool.query(`UPDATE gl_journal_entries SET status='posted', posted_at=NOW(), posted_by=$2 WHERE id=$1`, [je, user]);
  await pool.query(
    `INSERT INTO bank_transactions(id,company_id,bank_account_id,transaction_date,amount,description,status,
                                   provisional_je_id,predicted_supplier_id,prediction_confidence)
     VALUES($1,$2,$3,$4,$5,'R127 SUPPLIES CC','provisional',$6,$7,0.9)`,
    [bt, company, bankGl, today, -opts.totalAmount, je, opts.supplierId ?? null],
  );
  return { je, bt };
}

/** A captured document already claimed by the capture posting route (posted_at set), as it is by the time the invoice INSERT and the follow-ups run. */
export async function seedDoc(): Promise<string> {
  const id = crypto.randomUUID();
  await pool.query(
    `INSERT INTO captured_documents(id,company_id,file_name,file_type,document_type,extracted_data,status,posted_at,raw_bytes_sha256)
     VALUES($1,$2,$3,'application/pdf','invoice','{}'::jsonb,'posted',NOW(),$4)`,
    [id, company, `r127-${id}.pdf`, `sha-${id}`],
  );
  return id;
}

/**
 * A supplier invoice as ai-invoice-pipeline leaves it: status = 'draft',
 * source_document_id = the captured slip, with a real line item (unit_price
 * VAT-exclusive) so buildExpenseLines has something to post — capture/[id]/post
 * inserts NO supplier_invoice_items row at all, which is a separate defect;
 * this fixture uses the shape that lets approveSupplierInvoice actually post.
 */
export async function seedDraftInvoice(opts: { documentId: string; totalAmount: number }): Promise<string> {
  const id = crypto.randomUUID();
  const net = Math.round((opts.totalAmount * 100 / 115) * 100) / 100;
  const vat = Math.round((opts.totalAmount - net) * 100) / 100;
  await pool.query(
    `INSERT INTO supplier_invoices(id,company_id,invoice_number,supplier_id,invoice_date,due_date,
                                   subtotal,tax_rate,tax_amount,total_amount,payment_terms,status,created_by,
                                   source_document_id,duplicate_fingerprint)
     VALUES($1,$2,'R127-INV-1',$3,$4,$4,$5,15,$6,$7,'net30','draft',$8,$9,'r127-fingerprint')`,
    [id, company, supplier, today, net, vat, opts.totalAmount, user, opts.documentId],
  );
  await pool.query(
    `INSERT INTO supplier_invoice_items(supplier_invoice_id,description,quantity,unit_price,tax_rate,tax_amount,line_total)
     VALUES($1,'As per invoice',1,$2,15,$3,$2)`,
    [id, net, vat],
  );
  return id;
}

export async function accountLineTotals(glAccountId: string): Promise<{ debit: number; credit: number }> {
  const { rows } = await pool.query(
    `SELECT COALESCE(SUM(l.debit),0)::float AS debit, COALESCE(SUM(l.credit),0)::float AS credit
     FROM gl_journal_lines l JOIN gl_journal_entries je ON je.id = l.journal_entry_id
     WHERE l.gl_account_id = $1 AND je.status = 'posted' AND je.reversed_at IS NULL`,
    [glAccountId],
  );
  return { debit: Number(rows[0].debit), credit: Number(rows[0].credit) };
}

export async function jeState(id: string) {
  const { rows } = await pool.query(
    'SELECT needs_evidence, source_document_id, status, reversed_at FROM gl_journal_entries WHERE id=$1',
    [id],
  );
  return rows[0] as { needs_evidence: boolean; source_document_id: string | null; status: string; reversed_at: Date | null };
}

export async function btState(id: string) {
  const { rows } = await pool.query(
    'SELECT status, matched_journal_line_id FROM bank_transactions WHERE id=$1',
    [id],
  );
  return rows[0] as { status: string; matched_journal_line_id: string | null };
}

export async function invoiceState(id: string) {
  const { rows } = await pool.query(
    'SELECT status, gl_journal_entry_id, total_amount FROM supplier_invoices WHERE id=$1',
    [id],
  );
  return rows[0] as { status: string; gl_journal_entry_id: string | null; total_amount: string };
}

/** Run fn inside a request transaction on its own connection, as withAuth runs one; COMMIT on success. */
export async function inTx<T>(fn: () => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const out = await als.run({ client: c, userId: user, companyId: company, claims: {} } as never, fn);
    await c.query('COMMIT');
    return out;
  } catch (err) {
    await c.query('ROLLBACK');
    throw err;
  } finally {
    c.release();
  }
}
