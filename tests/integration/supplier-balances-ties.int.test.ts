/**
 * One rule for what is owed to a supplier: the statement page, the balances list, the statement given to connected
 * assistants, the ledger report and the aged creditors (netted) each equal the creditors account, before, on and after a
 * month end and the tax year end. Documents are written by the product's own services. Disposable DB only.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'crypto';
import type { PoolClient } from 'pg';
import { SignJWT } from 'jose';
import { als } from '@/lib/als';
import { fmtDate } from '@/lib/fmtDate';
import { sql, getPoolForTests } from '@/lib/neon';
import { postSupplierInvoiceToGL } from '@/modules/accounting/services/ap/supplierInvoiceWorkflowService';
import { cancelSupplierInvoice } from '@/modules/accounting/services/ap/supplierInvoiceCancelFlow';
import { createSupplierPayment } from '@/modules/accounting/services/ap/supplierPaymentService';
import { approveSupplierPayment } from '@/modules/accounting/services/ap/supplierPaymentApproval';
import { processSupplierPayment, voidSupplierPayment } from '@/modules/accounting/services/ap/supplierPaymentWorkflowService';
import { createCreditNote } from '@/modules/accounting/services/ar/creditNoteService';
import { approveCreditNote } from '@/modules/accounting/services/ar/creditNoteApproveService';
import { cancelCreditNote } from '@/modules/accounting/services/ar/creditNoteCancelService';
import { cancelSupplierPayment } from '@/modules/accounting/services/ap/supplierPaymentCancel';
import { softDelete } from '@/modules/accounting/services/core/softDeleteService';
import statementRoute from '../../pages/api/accounting/supplier-statement-detail';
import reportRoute from '../../pages/api/accounting/reports-supplier-ledger';
import { getUnappliedByEntity, netAgingRows } from '@/modules/accounting/services/shared/agedNetting';
import { getAPAging } from '@/modules/accounting/services/ap/apAgingService';
import { getUnappliedDocuments } from '@/modules/accounting/services/shared/unappliedDocuments';
import { getSupplierStatementBalances } from '@/modules/accounting/services/ap/supplierStatementBalancesService';
import { supplierStatementTool } from '@/lib/mcp/tools/inventoryAndAp';
import { assertDisposable, request, response } from './mfa-impersonation-postgres.helpers';
import { seedFiscalYears, setPeriodsEndingBy } from './helpers/fiscalYearSeed';

let COMPANY = randomUUID(); const USER = randomUUID(); const OTHER = randomUUID();
let payable = ''; let expense = ''; let vatInput = ''; let bank = '';
let supplier = ''; let token = '';

async function inTx<T>(fn: () => Promise<T>, user = USER): Promise<T> {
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
async function get(route: unknown, query: Record<string, string>) {
  const req = request({ 'sb-access-token': token, active_company_id: COMPANY }, 'GET');
  (req as unknown as { query: unknown }).query = query;
  const res = response();
  await (route as (a: unknown, b: unknown) => Promise<unknown>)(req, res.res);
  expect(res.state.statusCode).toBe(200);
  return (res.state.body as { data: never }).data as Body;
}
const gl = async (asAt: string) => Number(((await sql`
  SELECT COALESCE(SUM(l.credit - l.debit), 0) AS net FROM gl_journal_lines l JOIN gl_journal_entries e ON e.id = l.journal_entry_id
   WHERE e.company_id = ${COMPANY}::UUID AND l.gl_account_id = ${payable}::UUID AND e.status = 'posted' AND e.entry_date <= ${asAt}::date`) as { net: string }[])[0]!.net);
const report = (dates: Record<string, string>) => get(reportRoute, { supplierId: supplier, ...dates });
const account = (id: string, code: string, type: string, normal: string, subtype: string) => sql`
  INSERT INTO gl_accounts (id, company_id, account_code, account_name, account_type, normal_balance, level, is_active, is_system_account, account_subtype)
  VALUES (${id}::UUID, ${COMPANY}::UUID, ${code}, ${'P ' + code}, ${type}, ${normal}, 3, true, true, ${subtype})`;
async function bill(number: string, date: string, net: number, status = 'approved', post = true): Promise<string> {
  const vat = Math.round(net * 15) / 100;
  const id = ((await sql`INSERT INTO supplier_invoices (company_id, supplier_id, invoice_number, invoice_date, due_date, status, subtotal, tax_amount, total_amount, amount_paid, created_by)
    VALUES (${COMPANY}::UUID, ${supplier}::UUID, ${number}, ${date}::date, ${date}::date, ${status}, ${net}, ${vat}, ${net + vat}, 0, ${USER}::UUID) RETURNING id`) as { id: string }[])[0]!.id;
  await sql`INSERT INTO supplier_invoice_items (supplier_invoice_id, description, quantity, unit_price, tax_rate, tax_amount, line_total, gl_account_id)
    VALUES (${id}::UUID, 'line', 1, ${net}, 15, ${vat}, ${net}, ${expense}::UUID)`;
  if (post) await inTx(() => postSupplierInvoiceToGL(COMPANY, id, USER));
  return id;
}
async function payment(date: string, amount: number, billId: string | null, upTo: 'draft' | 'approved' | 'processed') {
  const p = await inTx(() => createSupplierPayment(COMPANY, { supplierId: supplier, paymentDate: date, totalAmount: amount, bankAccountId: bank,
    allocations: billId ? [{ invoiceId: billId, amount }] : [] }, USER));
  if (upTo !== 'draft') await inTx(() => approveSupplierPayment(COMPANY, p.id, OTHER), OTHER);
  if (upTo === 'processed') await inTx(() => processSupplierPayment(COMPANY, p.id, USER));
  return p.id;
}
async function credit(date: string, net: number, billId: string | undefined, approve: boolean) {
  const cn = await inTx(() => createCreditNote(COMPANY, { type: 'supplier', supplierId: supplier, supplierInvoiceId: billId, creditDate: date, subtotal: net, taxRate: 15, reason: 'r' } as never, USER));
  if (approve) await inTx(() => approveCreditNote(COMPANY, cn.id, OTHER), OTHER);
  return cn.id;
}

const DATES = ['2026-01-31', '2026-02-01', '2026-02-28', '2026-03-01', '2027-02-28', '2027-12-31'];

async function fresh() {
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

const cents = (n: number) => Math.round(n * 100) / 100;
/** The five figures as at a date. */
async function five(asAt: string) {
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
async function ties(dates = DATES): Promise<number[]> {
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
 * last figure repeats), `after` from it, so the suite reads the same once a listed date is in the past.
 */
const reversedToday = (standing: number[], after: number) =>
  DATES.map((d, i) => (d < fmtDate(new Date()) ? standing[i] ?? standing[standing.length - 1]! : after));
const close = (to: string) => setPeriodsEndingBy(COMPANY, to, 'closed');
/** What the page and the report name apart as approved and not yet paid. */
async function approvedLine(asAt = '2027-12-31') {
  const page = (await get(statementRoute, { supplier_id: supplier, as_at_date: asAt })).summary as unknown as { approvedNotPaid: number };
  const ledger = await report({ dateTo: asAt }) as unknown as { approved_not_paid: number };
  return [page.approvedNotPaid, ledger.approved_not_paid];
}

describe('what is owed to a supplier equals the creditors account everywhere', () => {
  beforeAll(async () => {
    assertDisposable();
    for (const u of [USER, OTHER]) await sql`INSERT INTO users (id, email, role, is_active) VALUES (${u}, ${u + '@test.local'}, 'admin', true)`;
  }, 120_000);

  it('draft, pending and draft-payment: nothing moves', async () => {
    await fresh();
    const b = await bill('B', '2026-01-10', 1000);
    await bill('D', '2026-01-11', 100, 'draft', false);
    await bill('P', '2026-01-11', 100, 'pending_approval', false);
    await payment('2026-01-20', 50, b, 'draft');
    expect(await ties()).toEqual([1150, 1150, 1150, 1150, 1150, 1150]);
    expect(await approvedLine()).toEqual([0, 0]);
  }, 300_000);

  it('an approved payment, set against a bill or not, lowers nothing until processed and is named apart', async () => {
    await fresh();
    const b = await bill('B', '2026-01-10', 1000);
    const allocated = await payment('2026-01-31', 500, b, 'approved');
    await payment('2026-02-28', 200, null, 'approved');
    expect(await ties()).toEqual([1150, 1150, 1150, 1150, 1150, 1150]);
    expect([await approvedLine('2026-01-31'), await approvedLine()]).toEqual([[500, 500], [700, 700]]);
    await inTx(() => processSupplierPayment(COMPANY, allocated, USER));
    expect(await ties()).toEqual([650, 650, 650, 650, 650, 650]);
    expect(await approvedLine()).toEqual([200, 200]);
  }, 300_000);

  it('a processed payment voided after its month closed counts until the reversal', async () => {
    await fresh();
    const b = await bill('B', '2026-01-10', 1000);
    const p = await payment('2026-02-01', 500, b, 'processed');
    await close('2026-02-28');
    await inTx(() => voidSupplierPayment(COMPANY, p, USER));
    expect(await ties()).toEqual(reversedToday([1150, 650], 1150));
  }, 300_000);

  it('a payment on account voided after its month closed, the same', async () => {
    await fresh();
    await bill('B', '2026-01-10', 1000);
    const p = await payment('2026-01-31', 200, null, 'processed');
    await close('2026-02-28');
    await inTx(() => voidSupplierPayment(COMPANY, p, USER));
    expect(await ties()).toEqual(reversedToday([950], 1150));
  }, 300_000);

  it.each(['against a bill', 'on its own'])('a credit note %s cancelled after its month closed counts until the reversal', async (which) => {
    await fresh();
    const b = await bill('B', '2026-01-10', 1000);
    const c = await credit('2026-01-31', 100, which === 'on its own' ? undefined : b, true);
    await close('2026-02-28');
    await inTx(() => cancelCreditNote(COMPANY, c, USER, 'entered twice'));
    expect(await ties()).toEqual(reversedToday([1035], 1150));
  }, 300_000);

  it('a cancellation while the month is open is dated back: never owed, and no line is shown', async () => {
    await fresh();
    await bill('B', '2026-01-10', 1000);
    const p = await payment('2026-01-20', 200, null, 'processed');
    const c = await credit('2026-01-21', 100, undefined, true);
    await inTx(() => voidSupplierPayment(COMPANY, p, USER));
    await inTx(() => cancelCreditNote(COMPANY, c, USER, 'entered twice'));
    expect(await ties()).toEqual([1150, 1150, 1150, 1150, 1150, 1150]);
    const statement = await get(statementRoute, { supplier_id: supplier, as_at_date: '2027-12-31' });
    expect(statement.transactions).toHaveLength(1);
  }, 300_000);

  it('a bill deleted after its month closed stays with a line for the reversal, so a period opens where the last closed', async () => {
    await fresh();
    const b = await bill('B', '2026-01-10', 1000);
    await close('2026-02-28');
    await inTx(() => softDelete(COMPANY, 'supplier_invoice', b, USER, { allowReversal: true }));
    expect(await ties()).toEqual([1150, 1150, 1150, 1150, 0, 0]);
    const reversedOn = String(((await sql`SELECT to_char(entry_date, 'YYYY-MM-DD') AS d FROM gl_journal_entries WHERE company_id = ${COMPANY}::UUID AND reversal_of_id IS NOT NULL`) as { d: string }[])[0]!.d);
    const after = await report({ dateFrom: '2026-02-01', dateTo: '2027-12-31' }) as unknown as { opening_balance: number; transactions: Array<{ type: string; transaction_date: string; debit: number; credit: number }> };
    expect([after.opening_balance, after.transactions.map((t) => [t.type, t.transaction_date, t.debit, t.credit])])
      .toEqual([1150, [['reversal', reversedOn, 0, 1150]]]);
  }, 300_000);

  it('a part-applied credit note and a part-paid bill', async () => {
    await fresh();
    const b = await bill('B', '2026-01-10', 200);
    await payment('2026-01-12', 170, b, 'processed');
    await credit('2026-01-20', 100, b, true);
    expect(await ties()).toEqual([-55, -55, -55, -55, -55, -55]);
    // An older note marked 'applied' with a rest on it: its journal took all of it off, so all of it still counts.
    await sql`UPDATE credit_notes SET status = 'applied' WHERE company_id = ${COMPANY}::UUID`;
    expect(await ties()).toEqual([-55, -55, -55, -55, -55, -55]);
  }, 300_000);

  it.each(['partially_applied', 'applied'])('the unused part of a %s credit note shows as credit beside the bill still open', async (status) => {
    await fresh();
    const b = await bill('B', '2026-01-10', 200);
    await payment('2026-01-12', 170, b, 'processed');
    await credit('2026-01-20', 100, b, true);
    await bill('B2', '2026-01-21', 1000);
    await sql`UPDATE credit_notes SET status = ${status} WHERE company_id = ${COMPANY}::UUID`;
    expect(await ties()).toEqual([1095, 1095, 1095, 1095, 1095, 1095]);
    // Never only netted away: the open bill, and what stands against it, are each there to see.
    const [row] = await getSupplierStatementBalances(COMPANY, '2026-02-28');
    expect({ openBills: cents(row!.total), onAccount: cents(row!.onAccount), net: cents(row!.netBalance) }).toEqual({ openBills: 1150, onAccount: 55, net: 1095 });
    expect((await getUnappliedDocuments(COMPANY, 'ap', '2026-02-28')).map((d) => [d.kind, cents(d.amount)])).toEqual([['credit_note', 55]]);
    const page = await get(statementRoute, { supplier_id: supplier, as_at_date: '2026-02-28' });
    expect(page.transactions.map((t) => [t.debit, t.credit])).toContainEqual([0, 115]);
  }, 300_000);
});
