/**
 * R-090: the bank-first poster DERIVES a provisional journal's VAT (15/115 of
 * the bank amount). `attachEvidenceToProvisional` used to mark that journal
 * evidenced by any captured slip that matched supplier, amount and date — a
 * slip whose VAT was never read, or reads another figure, then appeared to
 * support the input-VAT claim. Proved against the DB, by outcome:
 *
 *   - the read VAT is absent, or differs by more than a cent: the document is
 *     NOT linked (r2: `source_document_id` is the evidence pointer the VAT201
 *     drill-down reads), the journal stays provisional (needs_evidence, its
 *     poster, no evidenced_at) and its bank line provisional; the result says why;
 *   - the other direction: a slip whose read VAT equals the journal's is
 *     evidenced, and a journal claiming no VAT is evidenced by a slip with none read.
 */
import { afterAll, beforeAll, expect, it } from 'vitest';
import { Pool, type PoolClient } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { als } from '@/lib/als';
import { attachEvidenceToProvisional, type AttachResult } from '@/modules/accounting/services/capture/evidenceAttachmentService';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const company = crypto.randomUUID();
const admin = crypto.randomUUID();
const supplier = crypto.randomUUID();
const A: Record<string, string> = {};

/** A provisional journal as `postProvisional` posts it, and its bank line. */
async function provisional(total: number, vat: number, date: string) {
  const { rows: [je] } = await pool.query(`INSERT INTO gl_journal_entries(company_id,entry_number,entry_date,description,source,status,
    created_by,posting_agent,needs_evidence) VALUES($1,$2,$3,'R090 provisional','auto_bank_recon','posted',$4,'ai-provisional:v1',true)
    RETURNING id`, [company, `R090-${crypto.randomUUID().slice(0, 8)}`, date, admin]);
  const lines: Array<[string, number, number]> = [[A.exp!, total - vat, 0], [A.bank!, 0, total]];
  if (vat > 0) lines.push([A.vat!, vat, 0]);
  for (const [account, debit, credit] of lines) {
    await pool.query(`INSERT INTO gl_journal_lines(journal_entry_id,company_id,gl_account_id,debit,credit,description)
      VALUES($1,$2,$3,$4,$5,'R090')`, [je.id, company, account, debit, credit]);
  }
  const { rows: [bt] } = await pool.query(`INSERT INTO bank_transactions(company_id,bank_account_id,transaction_date,amount,description,
    status,provisional_je_id,predicted_supplier_id) VALUES($1,$2,$3,$4,'R090 debit','provisional',$5,$6) RETURNING id`,
  [company, A.bank, date, -total, je.id, supplier]);
  return { je: je.id as string, bt: bt.id as string };
}

async function slip(extracted: Record<string, unknown>): Promise<string> {
  const id = crypto.randomUUID();
  await pool.query(`INSERT INTO captured_documents(id,company_id,file_name,file_type,extracted_data,status)
    VALUES($1,$2,$3,'jpg',$4::jsonb,'pending')`, [id, company, `r090-${id}.jpg`, JSON.stringify({ confidence: 0.9, ...extracted })]);
  return id;
}

async function attach(doc: string, total: number, date: string): Promise<AttachResult> {
  const client: PoolClient = await pool.connect();
  await client.query('BEGIN');
  try {
    const out = await als.run({ client, userId: admin, companyId: company, claims: {} } as never,
      () => attachEvidenceToProvisional(company, doc, supplier, total, date));
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally { client.release(); }
}

async function state(je: string, bt: string) {
  const { rows: [j] } = await pool.query(`SELECT needs_evidence, posting_agent, evidenced_at IS NOT NULL AS evidenced,
    source_document_id FROM gl_journal_entries WHERE id=$1`, [je]);
  const { rows: [b] } = await pool.query('SELECT status FROM bank_transactions WHERE id=$1', [bt]);
  return { ...j, bank: b.status };
}

beforeAll(async () => {
  await pool.query("INSERT INTO companies(id,name) VALUES($1,'R090 evidence VAT')", [company]);
  await pool.query("INSERT INTO users(id,email,role,is_active) VALUES($1,$2,'admin',true)", [admin, `${admin}@test.local`]);
  await pool.query('INSERT INTO company_users(company_id,user_id,role) VALUES($1,$2,$3)', [company, admin, 'admin']);
  await pool.query(`INSERT INTO fiscal_periods(company_id,period_name,period_number,fiscal_year,start_date,end_date,status)
    VALUES($1,'R090 FY',1,2026,'2026-01-01','2026-12-31','open')`, [company]);
  for (const [key, code, name, type, subtype, normal] of [['exp', '6000', 'R090 Expense', 'expense', 'default_expense', 'debit'],
    ['vat', '1300', 'R090 VAT Input', 'asset', 'vat_input', 'debit'], ['bank', '1000', 'R090 Bank', 'asset', 'bank', 'debit']]) {
    const { rows } = await pool.query(`INSERT INTO gl_accounts(company_id,account_code,account_name,account_type,account_subtype,normal_balance,
      is_active,is_system_account) VALUES($1,$2,$3,$4,$5,$6,true,true) RETURNING id`, [company, code, name, type, subtype, normal]);
    A[key] = rows[0].id as string;
  }
  await pool.query('INSERT INTO suppliers(id,company_id,name,is_active) VALUES($1,$2,$3,true)', [supplier, company, 'R090 Hardware']);
});

afterAll(async () => {
  try {
    for (const q of ['DELETE FROM bank_transactions WHERE company_id=$1', 'DELETE FROM gl_journal_lines WHERE company_id=$1',
      'DELETE FROM gl_journal_entries WHERE company_id=$1', 'DELETE FROM captured_documents WHERE company_id=$1',
      'DELETE FROM suppliers WHERE company_id=$1',
      'DELETE FROM gl_account_balances WHERE gl_account_id IN (SELECT id FROM gl_accounts WHERE company_id=$1)',
      'DELETE FROM gl_accounts WHERE company_id=$1', 'DELETE FROM fiscal_periods WHERE company_id=$1',
      'DELETE FROM company_users WHERE company_id=$1', 'DELETE FROM companies WHERE id=$1']) await pool.query(q, [company]);
    await pool.query('DELETE FROM users WHERE id=$1', [admin]);
  } finally { await pool.end(); }
});

// r2 MEDIUM-2: a refused match is not LINKED either — `source_document_id` is the journal's evidence pointer, and the
// VAT201 box-15 drill-down shows it as the source of the claim. The reviewer's probe shapes, each its own amount.
it.each([
  ['a slip whose VAT was never read', { vatAmount: null }, 1150, 150, '2026-03-02'],
  ['a slip whose read VAT is another figure', { vatAmount: 130 }, 1265, 165, '2026-03-04'],
  ['a slip reading two cents off', { vatAmount: 172.52 }, 1322.5, 172.5, '2026-03-06'],
  ['a slip with no vatAmount key', {}, 1380, 180, '2026-03-08'],
  ['a slip whose VAT is a string', { vatAmount: '187.50' }, 1437.5, 187.5, '2026-03-10'],
  ['a slip reading 0.00', { vatAmount: 0 }, 1495, 195, '2026-03-12'],
])('%s is neither evidence nor linked to the derived-VAT journal', async (_tag, extracted, total, vat, date) => {
  const { je, bt } = await provisional(total, vat, date);
  const doc = await slip({ totalAmount: total, ...extracted });
  const result = await attach(doc, total, date);
  expect(result).toMatchObject({ attachedJeId: null, bankTxId: null, evidenced: false });
  expect(result.reason).toMatch(/not the VAT read off the captured document/);
  expect(await state(je, bt)).toEqual({ needs_evidence: true, posting_agent: 'ai-provisional:v1', evidenced: false,
    source_document_id: null, bank: 'provisional' });
});

it.each([
  ['a slip whose read VAT is the journal\'s', { totalAmount: 1380, vatAmount: 180 }, 1380, 180, '2026-04-02'],
  ['a slip with no VAT read, on a journal claiming none', { totalAmount: 1495, vatAmount: null }, 1495, 0, '2026-04-09'],
  ['a slip reading a cent off the journal\'s VAT (K-072\'s shared tolerance)', { totalAmount: 1552.5, vatAmount: 202.51 }, 1552.5, 202.5, '2026-04-16'],
])('the other direction: %s marks the journal evidenced', async (_tag, extracted, total, vat, date) => {
  const { je, bt } = await provisional(total, vat, date);
  const doc = await slip(extracted);
  expect(await attach(doc, total, date)).toEqual({ attachedJeId: je, bankTxId: bt, evidenced: true, reason: null });
  expect(await state(je, bt)).toEqual({ needs_evidence: false, posting_agent: 'ai-evidenced:v1', evidenced: true,
    source_document_id: doc, bank: 'matched' });
});
