/** Documents written by the product's services, and the five figures of what is owed to a supplier. Disposable DB only. */
import { expect } from 'vitest';
import { randomUUID } from 'crypto';
import type { PoolClient } from 'pg';
import { SignJWT } from 'jose';
import { als } from '@/lib/als';
import { fmtDate } from '@/lib/fmtDate';
import { sql, getPoolForTests } from '@/lib/neon';
import { postSupplierInvoiceToGL } from '@/modules/accounting/services/ap/supplierInvoiceWorkflowService';
import { createSupplierPayment } from '@/modules/accounting/services/ap/supplierPaymentService';
import { approveSupplierPayment } from '@/modules/accounting/services/ap/supplierPaymentApproval';
import { processSupplierPayment } from '@/modules/accounting/services/ap/supplierPaymentWorkflowService';
import { createCreditNote } from '@/modules/accounting/services/ar/creditNoteService';
import { approveCreditNote } from '@/modules/accounting/services/ar/creditNoteApproveService';
import { processBatch } from '@/modules/accounting/services/ap/batchPaymentService';
import statementRoute from '../../../pages/api/accounting/supplier-statement-detail';
import reportRoute from '../../../pages/api/accounting/reports-supplier-ledger';
import { getUnappliedByEntity, netAgingRows } from '@/modules/accounting/services/shared/agedNetting';
import { getAPAging } from '@/modules/accounting/services/ap/apAgingService';
import { getSupplierStatementBalances } from '@/modules/accounting/services/ap/supplierStatementBalancesService';
import { supplierStatementTool } from '@/lib/mcp/tools/inventoryAndAp';
import { assertDisposable, request, response } from '../mfa-impersonation-postgres.helpers';
import { seedFiscalYears, setPeriodsEndingBy } from './fiscalYearSeed';

export let COMPANY = randomUUID(); export const USER = randomUUID(); export const OTHER = randomUUID();
export let payable = ''; let expense = ''; let vatInput = ''; let bank = '';
export let supplier = ''; export let token = '';

export async function inTx<T>(fn: () => Promise<T>, user = USER): Promise<T> {
  const client: PoolClient = await getPoolForTests().connect();
  try {
    await client.query('BEGIN');
    const result = await als.run({ client, userId: user, companyId: COMPANY, claims: {} }, fn);
    await client.query('COMMIT');
    return result;
  } catch (err) { await client.query('ROLLBACK').catch(() => undefined); throw err; } finally { client.release(); }
}
interface Body {
  opening_balance: number; closing_balance: number; summary: { balance: number };
  transactions: Array<{ transaction_date: string; debit: number; credit: number }>;
}
export async function get(route: unknown, query: Record<string, string>) {
  const req = request({ 'sb-access-token': token, active_company_id: COMPANY }, 'GET');
  (req as unknown as { query: unknown }).query = query;
  const res = response();
  await (route as (a: unknown, b: unknown) => Promise<unknown>)(req, res.res);
  expect(res.state.statusCode).toBe(200);
  return (res.state.body as { data: never }).data as Body;
}
export const gl = async (asAt: string) => Number(((await sql`
  SELECT COALESCE(SUM(l.credit - l.debit), 0) AS net FROM gl_journal_lines l JOIN gl_journal_entries e ON e.id = l.journal_entry_id
   WHERE e.company_id = ${COMPANY}::UUID AND l.gl_account_id = ${payable}::UUID AND e.status = 'posted' AND e.entry_date <= ${asAt}::date`) as { net: string }[])[0]!.net);
export const report = (dates: Record<string, string>) => get(reportRoute, { supplierId: supplier, ...dates });
const account = (id: string, code: string, type: string, normal: string, subtype: string) => sql`
  INSERT INTO gl_accounts (id, company_id, account_code, account_name, account_type, normal_balance, level, is_active, is_system_account, account_subtype)
  VALUES (${id}::UUID, ${COMPANY}::UUID, ${code}, ${'P ' + code}, ${type}, ${normal}, 3, true, true, ${subtype})`;
export async function bill(number: string, date: string, net: number, status = 'approved', post = true): Promise<string> {
  const vat = Math.round(net * 15) / 100;
  const id = ((await sql`INSERT INTO supplier_invoices (company_id, supplier_id, invoice_number, invoice_date, due_date, status, subtotal, tax_amount, total_amount, amount_paid, created_by)
    VALUES (${COMPANY}::UUID, ${supplier}::UUID, ${number}, ${date}::date, ${date}::date, ${status}, ${net}, ${vat}, ${net + vat}, 0, ${USER}::UUID) RETURNING id`) as { id: string }[])[0]!.id;
  await sql`INSERT INTO supplier_invoice_items (supplier_invoice_id, description, quantity, unit_price, tax_rate, tax_amount, line_total, gl_account_id)
    VALUES (${id}::UUID, 'line', 1, ${net}, 15, ${vat}, ${net}, ${expense}::UUID)`;
  if (post) await inTx(() => postSupplierInvoiceToGL(COMPANY, id, USER));
  return id;
}
export async function payment(date: string, amount: number, billId: string | null, upTo: 'draft' | 'approved' | 'processed') {
  const p = await inTx(() => createSupplierPayment(COMPANY, { supplierId: supplier, paymentDate: date, totalAmount: amount, bankAccountId: bank,
    allocations: billId ? [{ invoiceId: billId, amount }] : [] }, USER));
  if (upTo !== 'draft') await inTx(() => approveSupplierPayment(COMPANY, p.id, OTHER), OTHER);
  if (upTo === 'processed') await inTx(() => processSupplierPayment(COMPANY, p.id, USER));
  return p.id;
}
export async function credit(date: string, net: number, billId: string | undefined, approve: boolean) {
  const cn = await inTx(() => createCreditNote(COMPANY, { type: 'supplier', supplierId: supplier, supplierInvoiceId: billId, creditDate: date, subtotal: net, taxRate: 15, reason: 'r' } as never, USER));
  if (approve) await inTx(() => approveCreditNote(COMPANY, cn.id, OTHER), OTHER);
  return cn.id;
}

/** A processed payment batch of one payment against a bill: the journal is the batch's, the payment has none. */
export async function batchPayment(date: string, amount: number, billId: string): Promise<string> {
  const batch = randomUUID();
  await sql`INSERT INTO supplier_payment_batches (id, company_id, batch_number, batch_date, total_amount, payment_count, payment_method, bank_account_id, status, created_by)
    VALUES (${batch}::UUID, ${COMPANY}::UUID, ${'TIE-' + batch.slice(0, 8)}, ${date}::date, ${amount}, 1, 'eft', ${bank}::UUID, 'approved', ${USER}::UUID)`;
  const id = ((await sql`INSERT INTO supplier_payments (company_id, supplier_id, payment_date, total_amount, payment_method, status, batch_id, created_by)
    VALUES (${COMPANY}::UUID, ${supplier}::UUID, ${date}::date, ${amount}, 'eft', 'approved', ${batch}::UUID, ${USER}::UUID) RETURNING id`) as { id: string }[])[0]!.id;
  await sql`INSERT INTO payment_allocations (payment_id, invoice_id, amount_allocated) VALUES (${id}::UUID, ${billId}::UUID, ${amount})`;
  await inTx(() => processBatch(COMPANY, batch, USER));
  return batch;
}

export const DATES = ['2026-01-31', '2026-02-01', '2026-02-28', '2026-03-01', '2027-02-28', '2027-12-31'];

export async function fresh() {
  COMPANY = randomUUID(); payable = randomUUID(); expense = randomUUID(); vatInput = randomUUID(); bank = randomUUID();
  await sql`INSERT INTO companies (id, name) VALUES (${COMPANY}::UUID, ${'PARTYTIE ' + COMPANY})`;
  for (const u of [USER, OTHER]) await sql`INSERT INTO company_users (company_id, user_id, role) VALUES (${COMPANY}::UUID, ${u}, ${u === OTHER ? 'owner' : 'admin'})`;
  await seedFiscalYears(COMPANY, '2025-01-01', '2027-12-31');
  await account(payable, '2100', 'liability', 'credit', 'payable');
  await account(expense, '5000', 'expense', 'debit', 'default_expense');
  await account(vatInput, '1300', 'asset', 'debit', 'vat_input');
  await account(bank, '1000', 'asset', 'debit', 'bank');
  supplier = ((await sql`INSERT INTO suppliers (company_id, name) VALUES (${COMPANY}::UUID, 'Tie supplier') RETURNING id`) as { id: string }[])[0]!.id;
  token = await new SignJWT({ sub: USER, aal: 'aal2' }).setProtectedHeader({ alg: 'HS256' }).setExpirationTime('1h').sign(new TextEncoder().encode(process.env.JWT_SECRET));
}

export const cents = (n: number) => Math.round(n * 100) / 100;
/** The five figures as at a date. */
export async function five(asAt: string) {
  const page = (await get(statementRoute, { supplier_id: supplier, as_at_date: asAt })).summary.balance;
  const list = (await getSupplierStatementBalances(COMPANY, asAt)).find((b) => b.entityId === supplier)?.netBalance ?? 0;
  const out = await supplierStatementTool.handler({ supplier_id: supplier, as_at: asAt },
    { companyId: COMPANY, userId: USER, scopes: ['read:reports'], companyRole: 'admin', tokenJti: null, oauthAppId: null } as never) as { content: Array<{ text: string }> };
  const assistant = (JSON.parse(out.content[0]!.text) as { summary: { balance: number }; faults?: string[] });
  expect(assistant.faults ?? []).toEqual([]);
  const ledger = (await report({ dateTo: asAt })).closing_balance;
  const rows = await getAPAging(COMPANY, asAt);
  const netted = netAgingRows(rows, await getUnappliedByEntity(COMPANY, 'ap', asAt)).find((b) => b.entityId === supplier)?.net ?? 0;
  return { page: cents(page), list: cents(list), assistant: cents(assistant.summary.balance), ledger: cents(ledger), aged: cents(netted) };
}
/** All five equal the creditors account on every date; returns the account's figures by date. */
export async function ties(dates = DATES): Promise<number[]> {
  const account: number[] = [];
  for (const date of dates) {
    const owed = cents(await gl(date));
    expect({ date, ...(await five(date)) }).toEqual({ date, page: owed, list: owed, assistant: owed, ledger: owed, aged: owed });
    account.push(owed);
  }
  return account;
}
/**
 * The figures on DATES when the product dates the reversal today (its month is closed): `standing` before that day (its
 * last figure repeats), `after` from it, so a suite reads the same once a listed date is in the past.
 */
export const reversedToday = (standing: number[], after: number) =>
  DATES.map((d, i) => (d < fmtDate(new Date()) ? standing[i] ?? standing[standing.length - 1]! : after));
export const close = (to: string) => setPeriodsEndingBy(COMPANY, to, 'closed');
/** What the page and the report name apart as approved and not yet paid. */
export async function approvedLine(asAt = '2027-12-31') {
  const page = (await get(statementRoute, { supplier_id: supplier, as_at_date: asAt })).summary as unknown as { approvedNotPaid: number };
  const ledger = await report({ dateTo: asAt }) as unknown as { approved_not_paid: number };
  return [page.approvedNotPaid, ledger.approved_not_paid];
}

