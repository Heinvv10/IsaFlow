/**
 * R-084 fixture: one company's books, every document driven through the REAL
 * posting services so each journal is linked to its document by the columns
 * production writes — never by columns a test chose.
 *
 * Every journal type that settles or reverses a document is here, alongside
 * the plain shapes, so a reconciliation over this company has nothing false to
 * say: the subledger, the control account and the ageing agree.
 */
import { randomUUID } from 'crypto';
import type { PoolClient } from 'pg';
import { als } from '@/lib/als';
import { sql, getPoolForTests } from '@/lib/neon';
import { fmtDate } from '@/lib/fmtDate';
import { postCustomerInvoiceToGL, confirmCustomerPayment, cancelCustomerPayment } from '@/modules/accounting/services/ar/customerPaymentAllocationService';
import { cancelCustomerInvoice } from '@/modules/accounting/services/ar/customerInvoiceCancelService';
import { postSupplierInvoiceToGL, cancelSupplierInvoice } from '@/modules/accounting/services/ap/supplierInvoiceWorkflowService';
import { processSupplierPayment, voidSupplierPayment } from '@/modules/accounting/services/ap/supplierPaymentWorkflowService';
import { approveCreditNote } from '@/modules/accounting/services/ar/creditNoteApproveService';
import { cancelCreditNote } from '@/modules/accounting/services/ar/creditNoteCancelService';
import { voidPaymentDocument } from '@/modules/accounting/services/core/paymentVoidService';
import { allocateTransaction } from '@/modules/accounting/services/bank/bankAllocationService';
import { createBatch, approveBatch, processBatch } from '@/modules/accounting/services/ap/batchPaymentService';
import { reverseJournalEntry } from '@/modules/accounting/services/gl/journalEntryService';

export function shift(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return fmtDate(d);
}
export const TODAY = fmtDate(new Date());
export const DOC = shift(-60);
export const DUE = shift(-30);
/** After every document, before any settlement. */
export const PAST = shift(-45);
export const SETTLED = shift(-20);
/** After the settlements. The reversals a cancel posts land on SETTLED too. */
export const MID = shift(-15);
export const GROSS = 1150;

export interface R084Books {
  company: string;
  user: string;
  tag: string;
  customer: string;
  bankCustomer: string;
  supplier: string;
  expense: string;
  bank: string;
  ar: string;
  ap: string;
}

export function newBooks(): R084Books {
  return {
    company: randomUUID(), user: randomUUID(), tag: `R84${Math.floor(Math.random() * 1e8)}`,
    customer: '', bankCustomer: '', supplier: '', expense: '', bank: '', ar: '', ap: '',
  };
}

export async function inTx<T>(b: R084Books, fn: () => Promise<T>, rollback = false): Promise<T> {
  const client: PoolClient = await getPoolForTests().connect();
  try {
    await client.query('BEGIN');
    const result = await als.run({ client, userId: b.user, companyId: b.company, claims: {} }, fn);
    await client.query(rollback ? 'ROLLBACK' : 'COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

async function account(b: R084Books, code: string, name: string, type: string, normal: string, subtype: string): Promise<string> {
  return ((await sql`
    INSERT INTO gl_accounts (company_id, account_code, account_name, account_type,
      normal_balance, level, is_active, is_system_account, account_subtype)
    VALUES (${b.company}::UUID, ${code}, ${name}, ${type}, ${normal}, 3, true, true, ${subtype})
    RETURNING id`) as { id: string }[])[0]!.id;
}

export async function seedCompany(b: R084Books): Promise<void> {
  await sql`INSERT INTO companies (id, name, registration_number) VALUES (${b.company}::UUID, ${'R084 ' + b.tag}, ${b.tag})`;
  await sql`INSERT INTO users (id, email, role, is_active) VALUES (${b.user}, ${b.user + '@test.local'}, 'admin', true)`;
  await sql`INSERT INTO fiscal_periods (company_id, period_name, period_number, fiscal_year, start_date, end_date, status)
            VALUES (${b.company}::UUID, ${'R084 ' + b.tag}, 1, 2026, '2026-01-01', '2026-12-31', 'open')`;
  b.ar = await account(b, '1120', 'Trade Debtors', 'asset', 'debit', 'receivable');
  b.ap = await account(b, '2100', 'Trade Creditors', 'liability', 'credit', 'payable');
  b.bank = await account(b, '1000', 'Bank', 'asset', 'debit', 'bank');
  await account(b, '4000', 'Sales', 'revenue', 'credit', 'default_revenue');
  b.expense = await account(b, '5000', 'Materials', 'expense', 'debit', 'default_expense');
  await account(b, '2200', 'VAT Output', 'liability', 'credit', 'vat_output');
  await account(b, '1300', 'VAT Input', 'asset', 'debit', 'vat_input');
  const cust = (name: string, strategy: string) => sql`
    INSERT INTO customers (company_id, name, auto_allocate_strategy)
    VALUES (${b.company}::UUID, ${name + ' ' + b.tag}, ${strategy}) RETURNING id`;
  b.customer = ((await cust('cust', 'off')) as { id: string }[])[0]!.id;
  // The bank-path receipt is applied by the customer's own strategy, so it gets
  // a customer with exactly one open invoice for the strategy to find.
  b.bankCustomer = ((await cust('bank cust', 'oldest')) as { id: string }[])[0]!.id;
  b.supplier = ((await sql`INSERT INTO suppliers (company_id, name) VALUES (${b.company}::UUID, ${'supp ' + b.tag}) RETURNING id`) as { id: string }[])[0]!.id;
}

export async function arDoc(b: R084Books, n: string, customer = b.customer): Promise<string> {
  const id = ((await sql`
    INSERT INTO customer_invoices (company_id, client_id, customer_id, invoice_number, invoice_date,
      due_date, status, subtotal, tax_rate, tax_amount, total_amount, amount_paid, created_by)
    VALUES (${b.company}::UUID, ${customer}::UUID, ${customer}::UUID, ${b.tag + n}, ${DOC}::date,
      ${DUE}::date, 'approved', 1000, 15, 150, ${GROSS}, 0, ${b.user}::UUID)
    RETURNING id`) as { id: string }[])[0]!.id;
  await inTx(b, () => postCustomerInvoiceToGL(b.company, id, b.user));
  return id;
}

export async function apDoc(b: R084Books, n: string): Promise<string> {
  const id = ((await sql`
    INSERT INTO supplier_invoices (company_id, supplier_id, invoice_number, invoice_date, due_date,
      status, subtotal, tax_amount, total_amount, amount_paid, created_by)
    VALUES (${b.company}::UUID, ${b.supplier}::UUID, ${b.tag + n}, ${DOC}::date, ${DUE}::date,
      'approved', 1000, 150, ${GROSS}, 0, ${b.user}::UUID)
    RETURNING id`) as { id: string }[])[0]!.id;
  await sql`
    INSERT INTO supplier_invoice_items (supplier_invoice_id, description, quantity, unit_price, tax_rate, tax_amount, line_total, gl_account_id)
    VALUES (${id}::UUID, ${'R084 line'}, 1, 1000, 15, 150, 1000, ${b.expense}::UUID)`;
  await inTx(b, () => postSupplierInvoiceToGL(b.company, id, b.user));
  return id;
}

/** A confirmed receipt of `total`, with `allocs` applied (invoice id -> amount). */
export async function receipt(b: R084Books, n: string, total: number, allocs: Array<[string, number]>): Promise<string> {
  const id = ((await sql`
    INSERT INTO customer_payments (company_id, payment_number, client_id, payment_date, total_amount, status, created_by)
    VALUES (${b.company}::UUID, ${b.tag + n}, ${b.customer}::UUID, ${SETTLED}::date, ${total}, 'draft', ${b.user}::UUID)
    RETURNING id`) as { id: string }[])[0]!.id;
  for (const [inv, amt] of allocs) {
    await sql`INSERT INTO customer_payment_allocations (payment_id, invoice_id, amount_allocated) VALUES (${id}::UUID, ${inv}::UUID, ${amt})`;
  }
  await inTx(b, () => confirmCustomerPayment(b.company, id, b.user));
  return id;
}

/** A processed supplier payment of `total`, with `allocs` applied. */
export async function payment(b: R084Books, n: string, total: number, allocs: Array<[string, number]>): Promise<string> {
  const id = ((await sql`
    INSERT INTO supplier_payments (company_id, payment_number, supplier_id, payment_date, total_amount, status, created_by)
    VALUES (${b.company}::UUID, ${b.tag + n}, ${b.supplier}::UUID, ${SETTLED}::date, ${total}, 'approved', ${b.user}::UUID)
    RETURNING id`) as { id: string }[])[0]!.id;
  for (const [inv, amt] of allocs) {
    await sql`INSERT INTO payment_allocations (payment_id, invoice_id, amount_allocated) VALUES (${id}::UUID, ${inv}::UUID, ${amt})`;
  }
  await inTx(b, () => processSupplierPayment(b.company, id, b.user));
  return id;
}

export async function creditNote(b: R084Books, n: string, type: 'customer' | 'supplier', invoice: string | null): Promise<string> {
  const id = ((await sql`
    INSERT INTO credit_notes (company_id, type, client_id, supplier_id, customer_invoice_id, supplier_invoice_id,
      credit_note_number, credit_date, subtotal, tax_amount, total_amount, status, created_by, applied_amount)
    VALUES (${b.company}::UUID, ${type},
      ${type === 'customer' ? b.customer : null}::UUID, ${type === 'supplier' ? b.supplier : null}::UUID,
      ${type === 'customer' ? invoice : null}::UUID, ${type === 'supplier' ? invoice : null}::UUID,
      ${b.tag + n}, ${SETTLED}::date, 200, 30, 230, 'draft', ${b.user}::UUID, 0)
    RETURNING id`) as { id: string }[])[0]!.id;
  await inTx(b, () => approveCreditNote(b.company, id, b.user));
  return id;
}

export const cancelNote = (b: R084Books, id: string) => inTx(b, () => cancelCreditNote(b.company, id, b.user, 'R084'));
export const voidDoc = (b: R084Books, kind: 'customer' | 'supplier', id: string, reversalDate?: string) =>
  inTx(b, () => voidPaymentDocument(b.company, kind, id, b.user, reversalDate ? { reversalDate } : undefined));
/** A hand reversal of a journal: the ledger moves, the document does not. Returns the reversal's id. */
export const handReverse = (b: R084Books, journalId: string) =>
  inTx(b, async () => (await reverseJournalEntry(b.company, journalId, b.user)).id);
export async function journalOf(b: R084Books, table: 'customer_payments' | 'supplier_payments' | 'credit_notes', id: string): Promise<string> {
  const rows = (await sql`SELECT gl_journal_entry_id AS j FROM ${sql.unsafe(table)}
    WHERE id = ${id}::UUID AND company_id = ${b.company}::UUID`) as { j: string }[];
  return rows[0]!.j;
}
export const cancelReceipt = (b: R084Books, id: string) => inTx(b, () => cancelCustomerPayment(b.company, id, b.user, 'R084'));
export const voidPayment = (b: R084Books, id: string) => inTx(b, () => voidSupplierPayment(b.company, id, b.user));
export const cancelInvoice = (b: R084Books, id: string) => inTx(b, () => cancelCustomerInvoice(b.company, id, b.user));
export const cancelBill = (b: R084Books, id: string) => inTx(b, () => cancelSupplierInvoice(b.company, id, b.user));

/** A bank receipt allocated to `bankCustomer`, applied by that customer's strategy. Returns the receipt id. */
export async function bankReceipt(b: R084Books, amount: number): Promise<string> {
  const tx = ((await sql`
    INSERT INTO bank_transactions (company_id, bank_account_id, transaction_date, amount, description, status)
    VALUES (${b.company}::UUID, ${b.bank}::UUID, ${SETTLED}::date, ${amount}, ${'R084 receipt ' + b.tag}, 'imported')
    RETURNING id`) as { id: string }[])[0]!.id;
  const { journalEntryId } = await inTx(b, () => allocateTransaction(b.company, tx, null, b.user, undefined, 'customer', b.bankCustomer));
  return ((await sql`SELECT id FROM customer_payments WHERE company_id = ${b.company}::UUID
    AND gl_journal_entry_id = ${journalEntryId}::UUID`) as { id: string }[])[0]!.id;
}

/** A supplier batch: one payment per entry, each applied to the bills given. Returns the batch id. */
export async function batch(b: R084Books, payments: Array<Array<[string, number]>>): Promise<string> {
  const created = await inTx(b, () => createBatch(b.company, {
    batchDate: SETTLED, bankAccountId: b.bank,
    payments: payments.map((allocs) => ({ supplierId: b.supplier, invoiceAllocations: allocs.map(([invoiceId, amount]) => ({ invoiceId, amount })) })),
  }, b.user));
  await inTx(b, () => approveBatch(b.company, created.id, b.user));
  await inTx(b, () => processBatch(b.company, created.id, b.user));
  return created.id;
}

export async function cleanup(b: R084Books): Promise<void> {
  const c = b.company;
  await sql`DELETE FROM customer_payment_allocations WHERE payment_id IN (SELECT id FROM customer_payments WHERE company_id = ${c}::UUID)`;
  await sql`DELETE FROM payment_allocations WHERE payment_id IN (SELECT id FROM supplier_payments WHERE company_id = ${c}::UUID)`;
  await sql`DELETE FROM customer_payments WHERE company_id = ${c}::UUID`;
  await sql`DELETE FROM supplier_payments WHERE company_id = ${c}::UUID`;
  await sql`DELETE FROM supplier_payment_batches WHERE company_id = ${c}::UUID`;
  await sql`DELETE FROM bank_transactions WHERE company_id = ${c}::UUID`;
  await sql`DELETE FROM credit_notes WHERE company_id = ${c}::UUID`;
  await sql`DELETE FROM supplier_invoice_items WHERE supplier_invoice_id IN (SELECT id FROM supplier_invoices WHERE company_id = ${c}::UUID)`;
  await sql`DELETE FROM customer_invoices WHERE company_id = ${c}::UUID`;
  await sql`DELETE FROM supplier_invoices WHERE company_id = ${c}::UUID`;
  await sql`DELETE FROM gl_journal_lines WHERE company_id = ${c}::UUID`;
  await sql`DELETE FROM gl_journal_entries WHERE company_id = ${c}::UUID AND reversal_of_id IS NOT NULL`;
  await sql`DELETE FROM gl_journal_entries WHERE company_id = ${c}::UUID`;
  await sql`DELETE FROM gl_account_balances WHERE gl_account_id IN (SELECT id FROM gl_accounts WHERE company_id = ${c}::UUID)`;
  await sql`DELETE FROM gl_accounts WHERE company_id = ${c}::UUID`;
  await sql`DELETE FROM fiscal_periods WHERE company_id = ${c}::UUID`;
  await sql`DELETE FROM customers WHERE company_id = ${c}::UUID`;
  await sql`DELETE FROM suppliers WHERE company_id = ${c}::UUID`;
  await sql`DELETE FROM companies WHERE id = ${c}::UUID`;
  await sql`DELETE FROM users WHERE id = ${b.user}`;
}
