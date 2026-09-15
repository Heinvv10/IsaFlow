/**
 * R-070 / R-077 / R-088 fixture: one company with the real posting roles, a
 * supplier and an employee, plus a caller for every route that turns a
 * captured document into a journal, a supplier invoice or an expense claim —
 * the four routes (five writers) the K-072 census lists.
 */
import type { Pool } from 'pg';
import { SignJWT } from 'jose';
import postExpenseRoute from '../../../pages/api/accounting/capture/[id]/post-expense';
import postRoute from '../../../pages/api/accounting/capture/[id]/post';
import receiptRoute from '../../../pages/api/accounting/receipt-to-journal';
import pipelineRoute from '../../../pages/api/accounting/ai-invoice-pipeline';
import jeActionRoute from '../../../pages/api/accounting/journal-entries-action';
import documentActionRoute from '../../../pages/api/accounting/document-capture-action';
import siActionRoute from '../../../pages/api/accounting/supplier-invoices-action';
import paymentsRoute from '../../../pages/api/accounting/supplier-payments';
import paymentsActionRoute from '../../../pages/api/accounting/supplier-payments-action';
import { request, response } from '../mfa-impersonation-postgres.helpers';
import { clearSystemAccountCache } from '@/modules/accounting/services/gl/systemAccountResolver';

export interface R088Fixture {
  pool: Pool;
  company: string;
  admin: string;
  employee: string;
  supplier: string;
  token: string;
  clientIp: string;
}

export const VENDOR = 'R088 Waltons Stationery';

/** An extraction of one slip. Same bytes → the same reading, so copies share it. */
export function slip(total: number, reference: string): Record<string, unknown> {
  const subtotal = Math.round((total / 1.15) * 100) / 100;
  return {
    documentType: 'invoice', vendorName: VENDOR, date: '2026-04-10', referenceNumber: reference,
    totalAmount: total, subtotal, vatAmount: Math.round((total - subtotal) * 100) / 100, vatRate: 15,
    confidence: 0.9, lineItems: [], warnings: [], extractionMethod: 'vlm',
  };
}

/** A content hash no other run or file shares. */
export const freshHash = (): string =>
  (crypto.randomUUID() + crypto.randomUUID()).replace(/-/g, '').slice(0, 64);

export async function seedR088(pool: Pool): Promise<R088Fixture> {
  const fx: R088Fixture = {
    pool, company: crypto.randomUUID(), admin: crypto.randomUUID(),
    employee: crypto.randomUUID(), supplier: crypto.randomUUID(), token: '',
    // `ai-invoice-pipeline` rate-limits on a persistent per-IP counter shared
    // with every other file; one address per run keeps the counter ours.
    clientIp: `127.2.${Math.floor(Math.random() * 254) + 1}.${Math.floor(Math.random() * 254) + 1}`,
  };
  await pool.query("INSERT INTO companies(id,name) VALUES($1,'R088 capture fixture')", [fx.company]);
  await pool.query("INSERT INTO users(id,email,role,is_active) VALUES($1,$2,'admin',true)",
    [fx.admin, `${fx.admin}@test.local`]);
  await pool.query("INSERT INTO company_users(company_id,user_id,role) VALUES($1,$2,'admin')",
    [fx.company, fx.admin]);
  await pool.query(
    `INSERT INTO fiscal_periods(company_id,period_name,period_number,fiscal_year,start_date,end_date,status)
     VALUES($1,'R088 FY',1,2026,'2026-01-01','2026-12-31','open')`, [fx.company]);
  for (const [code, name, type, subtype, normal] of [
    ['6000', 'R088 Expense', 'expense', 'default_expense', 'debit'],
    ['1000', 'R088 Bank', 'asset', 'bank', 'debit'],
    ['1300', 'R088 VAT Input', 'asset', 'vat_input', 'debit'],
    // `payable` is the subtype the real seeded chart uses (scripts/qa-seed/coa.ts:11)
    // and the one `getSystemAccount('payable')` resolves; the AP payment path needs it.
    ['2000', 'R088 Payables', 'liability', 'payable', 'credit'],
  ]) {
    await pool.query(
      `INSERT INTO gl_accounts(company_id,account_code,account_name,account_type,account_subtype,
         normal_balance,is_active,is_system_account) VALUES($1,$2,$3,$4,$5,$6,true,true)`,
      [fx.company, code, name, type, subtype, normal]);
  }
  clearSystemAccountCache(fx.company);
  await pool.query(
    `INSERT INTO payroll_employees(id,company_id,employee_number,first_name,last_name,start_date)
     VALUES($1,$2,'R088-E1','Ray','Tester','2026-01-01')`, [fx.employee, fx.company]);
  await pool.query('INSERT INTO suppliers(id,company_id,name,is_active) VALUES($1,$2,$3,true)',
    [fx.supplier, fx.company, VENDOR]);
  fx.token = await new SignJWT({ sub: fx.admin, aal: 'aal2' }).setProtectedHeader({ alg: 'HS256' })
    .setExpirationTime('1h').sign(new TextEncoder().encode(process.env.JWT_SECRET));
  return fx;
}

export async function purgeR088(pool: Pool, companies: string[], users: string[]): Promise<void> {
  const q = (text: string) => pool.query(text, [companies]);
  await q('UPDATE expense_claims SET posted_je_id=NULL WHERE company_id=ANY($1::uuid[])');
  await q('DELETE FROM expense_claim_lines WHERE company_id=ANY($1::uuid[])');
  await q('DELETE FROM expense_claims WHERE company_id=ANY($1::uuid[])');
  await q(`DELETE FROM supplier_invoice_items WHERE supplier_invoice_id IN
             (SELECT id FROM supplier_invoices WHERE company_id=ANY($1::uuid[]))`);
  await q('DELETE FROM supplier_coding_history WHERE company_id=ANY($1::uuid[])');
  await q('DELETE FROM supplier_coding_rules WHERE company_id=ANY($1::uuid[])');
  await q(`DELETE FROM payment_allocations WHERE payment_id IN
             (SELECT id FROM supplier_payments WHERE company_id=ANY($1::uuid[]))`);
  await q('DELETE FROM supplier_payments WHERE company_id=ANY($1::uuid[])');
  await q('DELETE FROM supplier_invoices WHERE company_id=ANY($1::uuid[])');
  await q('DELETE FROM gl_journal_lines WHERE company_id=ANY($1::uuid[])');
  await q('DELETE FROM gl_journal_entries WHERE company_id=ANY($1::uuid[])');
  await q('DELETE FROM capture_events WHERE company_id=ANY($1::uuid[])');
  await q('DELETE FROM captured_documents WHERE company_id=ANY($1::uuid[])');
  await q('DELETE FROM suppliers WHERE company_id=ANY($1::uuid[])');
  await q('DELETE FROM payroll_employees WHERE company_id=ANY($1::uuid[])');
  await q(`DELETE FROM gl_account_balances WHERE gl_account_id IN
             (SELECT id FROM gl_accounts WHERE company_id=ANY($1::uuid[]))`);
  await q('DELETE FROM gl_accounts WHERE company_id=ANY($1::uuid[])');
  await q('DELETE FROM fiscal_periods WHERE company_id=ANY($1::uuid[])');
  await q('DELETE FROM company_users WHERE company_id=ANY($1::uuid[])');
  await q('DELETE FROM companies WHERE id=ANY($1::uuid[])');
  await pool.query('DELETE FROM users WHERE id=ANY($1::text[])', [users]);
}

/** A captured document carrying `hash` as its content hash (null = legacy row with none). */
export async function seedDoc(
  fx: R088Fixture, hash: string | null, extracted: Record<string, unknown> | null,
  opts: { company?: string; postedAt?: boolean } = {},
): Promise<string> {
  const id = crypto.randomUUID();
  // `extracted === null` leaves the column to its DEFAULT '{}' — what every
  // ingest INSERT but the legacy one writes before extraction has run.
  await fx.pool.query(
    `INSERT INTO captured_documents(id,company_id,file_name,file_type,status,raw_bytes_sha256,posted_at
       ${extracted ? ',extracted_data' : ''})
     VALUES($1,$2,$3,'pdf','pending',$4,${opts.postedAt ? 'NOW()' : 'NULL'}${extracted ? ',$5::jsonb' : ''})`,
    [id, opts.company ?? fx.company, `r088-${id.slice(0, 8)}.pdf`, hash,
      ...(extracted ? [JSON.stringify(extracted)] : [])],
  );
  return id;
}

/** A capture event over `documentId`, as the inbox shows it. */
export async function seedEvent(fx: R088Fixture, documentId: string, status = 'extracted'): Promise<string> {
  const id = crypto.randomUUID();
  await fx.pool.query(
    `INSERT INTO capture_events(id,company_id,channel,status,captured_document_id)
     VALUES($1,$2,'api',$3,$4)`, [id, fx.company, status, documentId]);
  return id;
}

type Route = (req: never, res: never) => unknown;
export type Result = ReturnType<typeof response>;

function call(fx: R088Fixture, route: Route, url: string, body: unknown, eventId?: string): Promise<Result> {
  const req = request({ 'sb-access-token': fx.token, active_company_id: fx.company }, 'POST') as unknown as {
    url: string; body: unknown; query: Record<string, string>; socket: { remoteAddress: string };
  };
  req.url = url;
  req.body = body;
  req.query = eventId ? { id: eventId } : {};
  req.socket.remoteAddress = fx.clientIp;
  const result = response();
  return Promise.resolve(route(req as never, result.res as never)).then(() => result);
}

export const receiptToJournal = (fx: R088Fixture, documentId: string) =>
  call(fx, receiptRoute as Route, '/api/accounting/receipt-to-journal', { documentId });
export const pipeline = (fx: R088Fixture, documentId: string) =>
  call(fx, pipelineRoute as Route, '/api/accounting/ai-invoice-pipeline', { documentId });
export const capturePost = (fx: R088Fixture, eventId: string) =>
  call(fx, postRoute as Route, '/api/accounting/capture/x/post', {}, eventId);
export const postExpense = (fx: R088Fixture, eventId: string, body: Record<string, unknown> = {}) =>
  call(fx, postExpenseRoute as Route, '/api/accounting/capture/x/post-expense', body, eventId);
export const documentAction = (fx: R088Fixture, id: string, action: 'confirm' | 'reject') =>
  call(fx, documentActionRoute as Route, '/api/accounting/document-capture-action', { id, action });
export const invoiceAction = (fx: R088Fixture, invoiceId: string, action: 'cancel') =>
  call(fx, siActionRoute as Route, '/api/accounting/supplier-invoices-action', { action, invoiceId });
export const createPayment = (fx: R088Fixture, body: Record<string, unknown>) =>
  call(fx, paymentsRoute as Route, '/api/accounting/supplier-payments', body);
export const paymentAction = (fx: R088Fixture, paymentId: string, action: 'approve' | 'process' | 'void') =>
  call(fx, paymentsActionRoute as Route, '/api/accounting/supplier-payments-action', { action, paymentId });
export const journalAction = (fx: R088Fixture, id: string, action: 'post' | 'reverse') =>
  call(fx, jeActionRoute as Route, '/api/accounting/journal-entries-action', { id, action });

export function message(result: Result): string {
  return (result.state.body as { error?: { message?: string } }).error?.message ?? '';
}

/** Every ledger row a document produced: capture journals, supplier invoices, claim lines. */
export async function outputsOf(fx: R088Fixture, documentId: string) {
  const one = async (text: string) =>
    Number((await fx.pool.query(text, [fx.company, documentId])).rows[0].n);
  return {
    journals: await one(`SELECT count(*) AS n FROM gl_journal_entries
                          WHERE company_id=$1 AND source_document_id=$2 AND source='auto_expense_receipt'`),
    invoices: await one('SELECT count(*) AS n FROM supplier_invoices WHERE company_id=$1 AND source_document_id=$2'),
    claims: await one('SELECT count(*) AS n FROM expense_claim_lines WHERE company_id=$1 AND source_document_id=$2'),
  };
}

/** The supplier invoice a document produced, with the status it is in. */
export async function invoiceOf(fx: R088Fixture, documentId: string): Promise<{ id: string; status: string }> {
  const row = (await fx.pool.query(
    'SELECT id, status FROM supplier_invoices WHERE company_id=$1 AND source_document_id=$2 ORDER BY created_at LIMIT 1',
    [fx.company, documentId])).rows[0];
  return { id: String(row.id), status: String(row.status) };
}

export async function journalIdOf(fx: R088Fixture, documentId: string): Promise<string> {
  return String((await fx.pool.query(
    `SELECT id FROM gl_journal_entries WHERE company_id=$1 AND source_document_id=$2
      AND source='auto_expense_receipt' ORDER BY created_at LIMIT 1`, [fx.company, documentId])).rows[0].id);
}
