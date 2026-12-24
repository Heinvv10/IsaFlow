/**
 * The supplier ledger report counts the same bills, payments and credit notes as the supplier statement, and both are
 * measured against the creditors account. Documents are written by the product's own services; the two reports are read
 * through their routes. Disposable DB only.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'crypto';
import type { PoolClient } from 'pg';
import { SignJWT } from 'jose';
import { als } from '@/lib/als';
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
import { assertDisposable, request, response } from './mfa-impersonation-postgres.helpers';
import { seedFiscalYears, setPeriodsEndingBy } from './helpers/fiscalYearSeed';

const COMPANY = randomUUID(); const USER = randomUUID(); const OTHER = randomUUID();
const payable = randomUUID(); const expense = randomUUID(); const vatInput = randomUUID(); const bank = randomUUID();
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
/** What the report and the statement say is owed as at a date: one figure, or the two that differ. */
async function owed(asAt = '2026-03-31'): Promise<number | number[]> {
  const [ledger, statement] = [(await report({ dateTo: asAt })).closing_balance, (await get(statementRoute, { supplier_id: supplier, as_at_date: asAt })).summary.balance];
  return ledger === statement ? ledger : [ledger, statement];
}
/** Report, statement and the creditors account agree on `amount`. */
async function ties(amount: number, asAt = '2026-03-31'): Promise<void> {
  expect([await owed(asAt), await gl(asAt)]).toEqual([amount, amount]);
}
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
describe('supplier ledger report against the supplier statement and the creditors account', () => {
  beforeAll(async () => {
    assertDisposable();
    await sql`INSERT INTO companies (id, name) VALUES (${COMPANY}::UUID, ${'LEDGERTIE ' + COMPANY})`;
    for (const u of [USER, OTHER]) {
      await sql`INSERT INTO users (id, email, role, is_active) VALUES (${u}, ${u + '@test.local'}, 'admin', true)`;
      await sql`INSERT INTO company_users (company_id, user_id, role) VALUES (${COMPANY}::UUID, ${u}, ${u === OTHER ? 'owner' : 'admin'})`;
    }
    await seedFiscalYears(COMPANY, '2025-01-01', '2027-12-31');
    await account(payable, '2100', 'liability', 'credit', 'payable');
    await account(expense, '5000', 'expense', 'debit', 'default_expense');
    await account(vatInput, '1300', 'asset', 'debit', 'vat_input');
    await account(bank, '1000', 'asset', 'debit', 'bank');
    supplier = ((await sql`INSERT INTO suppliers (company_id, name) VALUES (${COMPANY}::UUID, 'Tie supplier') RETURNING id`) as { id: string }[])[0]!.id;
    token = await new SignJWT({ sub: USER, aal: 'aal2' }).setProtectedHeader({ alg: 'HS256' }).setExpirationTime('1h').sign(new TextEncoder().encode(process.env.JWT_SECRET));
  }, 120_000);

  let main = '';

  it('leaves out draft, pending and cancelled bills', async () => {
    main = await bill('B1', '2026-03-02', 1000);
    await ties(1150);
    await bill('B2', '2026-03-03', 100, 'draft', false);
    await bill('B3', '2026-03-03', 100, 'pending_approval', false);
    const cancelled = await bill('B4', '2026-03-04', 200);
    await inTx(() => cancelSupplierInvoice(COMPANY, cancelled, USER));
    await ties(1150);
  }, 120_000);

  it('takes off a part payment and a payment not allocated to a bill, and leaves a draft payment out', async () => {
    await payment('2026-03-05', 500, main, 'processed');
    await ties(650);
    await payment('2026-03-06', 200, null, 'processed');
    await payment('2026-03-07', 50, main, 'draft');
    await ties(450);
  }, 120_000);

  it('leaves an approved payment off until it is processed', async () => {
    const approved = await payment('2026-03-08', 60, main, 'approved');
    expect(await owed()).toBe(450);
    await inTx(() => cancelSupplierPayment(COMPANY, approved, USER));
    await ties(450);
  }, 120_000);

  it('takes off a credit note, and leaves a draft or cancelled one out', async () => {
    await credit('2026-03-09', 100, main, true);
    await ties(335);
    await credit('2026-03-10', 10, main, false);
    const cancelled = await credit('2026-03-10', 20, undefined, true);
    await inTx(() => cancelCreditNote(COMPANY, cancelled, USER, 'entered twice'));
    await ties(335);
  }, 120_000);

  it('is back where it was after a payment is reversed or a bill deleted', async () => {
    const paid = await payment('2026-03-11', 70, null, 'processed');
    await ties(265);
    await inTx(() => voidSupplierPayment(COMPANY, paid, USER));
    const deleted = await bill('B5', '2026-03-12', 300);
    await inTx(() => softDelete(COMPANY, 'supplier_invoice', deleted, USER, { allowReversal: true }));
    await ties(335);
  }, 120_000);

  it('opens with what was owed, adds the movements and closes: a month, a year end and an empty period', async () => {
    await bill('OLD', '2025-11-30', 100);
    await bill('DEC', '2025-12-01', 200);
    await bill('JAN', '2026-01-31', 300);
    await bill('LAST', '2026-03-31', 10);
    const periods = [
      { dateFrom: '2026-03-01', dateTo: '2026-03-31', opening: 690, closing: 1036.5, first: '2026-03-02', last: '2026-03-31' },
      { dateFrom: '2025-12-01', dateTo: '2026-01-31', opening: 115, closing: 690, first: '2025-12-01', last: '2026-01-31' },
      { dateFrom: '2026-04-01', dateTo: '2026-04-30', opening: 1036.5, closing: 1036.5, first: undefined, last: undefined },
    ];
    for (const p of periods) {
      const r = await report({ dateFrom: p.dateFrom, dateTo: p.dateTo });
      const moved = r.transactions.reduce((sum, t) => sum + Math.round((t.debit - t.credit) * 100), 0);
      expect([r.opening_balance, r.closing_balance, Math.round(r.opening_balance * 100) + moved,
        r.transactions[0]?.transaction_date, r.transactions.at(-1)?.transaction_date])
        .toEqual([p.opening, p.closing, Math.round(p.closing * 100), p.first, p.last]);
      await ties(p.closing, p.dateTo);
    }
  }, 120_000);

  it('agrees with the statement after documents of a closed month are cancelled', async () => {
    const paid = await payment('2026-03-13', 80, null, 'processed');
    const billed = await bill('B6', '2026-03-14', 300);
    const note = await credit('2026-03-15', 20, undefined, true);
    await setPeriodsEndingBy(COMPANY, '2026-03-31', 'closed');
    await inTx(() => voidSupplierPayment(COMPANY, paid, USER));
    await inTx(() => cancelSupplierInvoice(COMPANY, billed, USER));
    await inTx(() => cancelCreditNote(COMPANY, note, USER, 'entered twice'));
    // As at the closed month the payment and the note still stood: their reversals are dated today.
    expect([await owed(), await owed('2027-12-31')]).toEqual([933.5, 1036.5]);
  }, 120_000);

  it('keeps a bill deleted today in a period that had closed, as the statement does, and leaves it out from today', async () => {
    const gone = await bill('B7', '2026-04-10', 40);
    await setPeriodsEndingBy(COMPANY, '2026-04-30', 'closed');
    await inTx(() => softDelete(COMPANY, 'supplier_invoice', gone, USER, { allowReversal: true }));
    expect([await owed('2026-04-30'), await owed('2027-12-31')]).toEqual([979.5, 1036.5]);
  }, 120_000);

  it('includes a payment and a credit note dated on the last day of the period', async () => {
    const paid = await payment('2026-06-10', 7, null, 'processed');
    const note = await credit('2026-06-11', 10, undefined, true);
    const [onPayment, onNote] = [await report({ dateFrom: '2026-06-10', dateTo: '2026-06-10' }), await report({ dateFrom: '2026-06-11', dateTo: '2026-06-11' })];
    expect([onPayment.transactions.map((t) => t.transaction_id), onNote.transactions.map((t) => t.transaction_id)]).toEqual([[paid], [note]]);
    expect([await owed('2026-06-10'), await owed('2026-06-11')]).toEqual([972.5, 961]);
  }, 120_000);

  it('agrees with the statement row for row, a day\'s documents in the statement\'s order', async () => {
    // Two bills, a credit note and a payment on one day: bills, then credit notes, then payments, each by id.
    await bill('D1', '2026-07-01', 100);
    await bill('D2', '2026-07-01', 200);
    await credit('2026-07-01', 30, undefined, true);
    await payment('2026-07-01', 50, null, 'processed');
    await payment('2026-07-01', 60, null, 'draft');
    const rows = async (route: unknown, query: Record<string, string>) => (await get(route, query)).transactions as unknown as Array<Record<string, unknown>>;
    const ledger = await rows(reportRoute, { supplierId: supplier, dateTo: '2027-12-31' });
    const statement = await rows(statementRoute, { supplier_id: supplier, as_at_date: '2027-12-31' });
    expect(ledger.map((t) => [t.transaction_id, t.debit, t.credit, t.running_balance]))
      .toEqual(statement.map((t) => [t.id, t.debit, t.credit, Math.round(Number(t.balance) * 100) / 100]));
  }, 120_000);

  it('adds in cents, takes a refund as money owed again, and reads only this supplier and company', async () => {
    const other = ((await sql`INSERT INTO suppliers (company_id, name) VALUES (${COMPANY}::UUID, 'Cents supplier') RETURNING id`) as { id: string }[])[0]!.id;
    const elsewhere = randomUUID();
    await sql`INSERT INTO companies (id, name) VALUES (${elsewhere}::UUID, ${'LEDGERTIE other ' + elsewhere})`;
    const pay = (company: string, number: string, date: string, amount: number) => sql`
      INSERT INTO supplier_payments (company_id, supplier_id, payment_number, payment_date, total_amount, payment_method, status, created_by)
      VALUES (${company}::UUID, ${other}::UUID, ${number}, ${date}::date, ${amount}, ${amount < 0 ? 'refund' : 'eft'}, 'processed', ${USER}::UUID)`;
    const before = (await report({ dateTo: '2027-12-31' })).closing_balance;
    await pay(COMPANY, 'C1', '2026-02-01', 0.07);
    // These three and the refund do not add up exactly as floating point numbers (17.089999999999996).
    await pay(COMPANY, 'C2', '2026-03-01', 0.07);
    await pay(COMPANY, 'C3', '2026-03-02', 32.77);
    await pay(COMPANY, 'REFUND', '2026-03-03', -50);
    // Rows carrying this supplier's id in another company: nothing writes them, and neither report may read them (the
    // company filter and row security both keep them out).
    await pay(elsewhere, 'F1', '2026-03-04', 999);
    await sql`INSERT INTO credit_notes (company_id, supplier_id, type, credit_note_number, credit_date, subtotal, tax_amount, total_amount, status, created_by)
      VALUES (${elsewhere}::UUID, ${other}::UUID, 'supplier', 'F2', '2026-03-04', 888, 0, 888, 'approved', ${USER}::UUID)`;
    await sql`INSERT INTO supplier_invoices (company_id, supplier_id, invoice_number, invoice_date, due_date, status, subtotal, tax_amount, total_amount, amount_paid, created_by)
      VALUES (${elsewhere}::UUID, ${other}::UUID, 'F3', '2026-03-04', '2026-03-04', 'approved', 777, 0, 777, 0, ${USER}::UUID)`;
    const mine = await get(reportRoute, { supplierId: other, dateFrom: '2026-03-01', dateTo: '2026-03-31' });
    expect([mine.opening_balance, mine.closing_balance, mine.transactions.map((t) => [t.debit, t.credit])])
      .toEqual([-0.07, 17.09, [[0, 0.07], [0, 32.77], [0, -50]]]);
    const statement = await get(statementRoute, { supplier_id: other, as_at_date: '2026-03-31' });
    expect([Math.round(statement.summary.balance * 100) / 100, statement.transactions.length]).toEqual([17.09, 4]);
    expect((await report({ dateTo: '2027-12-31' })).closing_balance).toBe(before);
  }, 120_000);

  it.each(['abc', '2026-02-31', '2026-3-1', '2026-03-01T00:30:00+02:00'])('refuses %s as a date with a 400', async (value) => {
    for (const name of ['dateFrom', 'dateTo']) {
      const req = request({ 'sb-access-token': token, active_company_id: COMPANY }, 'GET');
      (req as unknown as { query: unknown }).query = { supplierId: supplier, [name]: value };
      const res = response();
      await (reportRoute as unknown as (a: unknown, b: unknown) => Promise<unknown>)(req, res.res);
      expect([res.state.statusCode, JSON.stringify(res.state.body)]).toEqual([400, expect.stringContaining(`${name} must be a real date`)]);
    }
  }, 120_000);
});
