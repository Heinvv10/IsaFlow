/**
 * R-074 / R-083 fixture: one throwaway company with a real chart, and helpers
 * that drive every document through the REAL posting services — invoice
 * posting, payment confirm/process, credit-note approve/cancel — so each row
 * carries the columns production writes (applied_amount, cancelled_at, the
 * journal links), not columns a test chose.
 */
import { randomUUID } from 'crypto';
import type { PoolClient } from 'pg';
import { SignJWT } from 'jose';
import { expect } from 'vitest';
import { als } from '@/lib/als';
import { sql, getPoolForTests } from '@/lib/neon';
import { fmtDate } from '@/lib/fmtDate';
import { postCustomerInvoiceToGL, confirmCustomerPayment } from '@/modules/accounting/services/ar/customerPaymentAllocationService';
import { postSupplierInvoiceToGL } from '@/modules/accounting/services/ap/supplierInvoiceWorkflowService';
import { processSupplierPayment } from '@/modules/accounting/services/ap/supplierPaymentWorkflowService';
import { approveCreditNote } from '@/modules/accounting/services/ar/creditNoteApproveService';
import { request, response } from '../mfa-impersonation-postgres.helpers';

export interface R083Fx {
  company: string;
  user: string;
  tag: string;
  customer: string;
  supplier: string;
  expense: string;
  token: string;
}

export const SUB = 1000;
export const VAT = 150;
export const GROSS = SUB + VAT;

export function shift(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return fmtDate(d);
}

export async function inTx<T>(fx: R083Fx, fn: () => Promise<T>): Promise<T> {
  const client: PoolClient = await getPoolForTests().connect();
  try {
    await client.query('BEGIN');
    const result = await als.run({ client, userId: fx.user, companyId: fx.company, claims: {} }, fn);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

async function account(company: string, code: string, name: string, type: string, normal: string, subtype: string): Promise<string> {
  return ((await sql`
    INSERT INTO gl_accounts (company_id, account_code, account_name, account_type,
      normal_balance, level, is_active, is_system_account, account_subtype)
    VALUES (${company}::UUID, ${code}, ${name}, ${type}, ${normal}, 3, true, true, ${subtype})
    RETURNING id`) as { id: string }[])[0]!.id;
}

/** Periods default to one open 2026 year; pass ranges to split it. */
export async function seedCompany(
  prefix: string,
  periods: { start: string; end: string; status: string }[] = [{ start: '2026-01-01', end: '2026-12-31', status: 'open' }],
): Promise<R083Fx> {
  const company = randomUUID();
  const user = randomUUID();
  // Short: it prefixes payment_number and credit_note_number.
  const tag = `${prefix}${Math.floor(Math.random() * 1e7)}`;
  await sql`INSERT INTO companies (id, name, registration_number) VALUES (${company}::UUID, ${prefix + ' ' + tag}, ${tag})`;
  await sql`INSERT INTO users (id, email, role, is_active) VALUES (${user}, ${user + '@test.local'}, 'admin', true)`;
  await sql`INSERT INTO company_users (company_id, user_id, role) VALUES (${company}::UUID, ${user}, 'admin')`;
  for (const [i, p] of periods.entries()) {
    await sql`INSERT INTO fiscal_periods (company_id, period_name, period_number, fiscal_year, start_date, end_date, status)
              VALUES (${company}::UUID, ${`${prefix} ${tag} ${i + 1}`}, ${i + 1}, 2026, ${p.start}::date, ${p.end}::date, ${p.status})`;
  }
  await account(company, '1120', 'Trade Debtors', 'asset', 'debit', 'receivable');
  await account(company, '2100', 'Trade Creditors', 'liability', 'credit', 'payable');
  await account(company, '1000', 'Bank', 'asset', 'debit', 'bank');
  await account(company, '4000', 'Sales', 'revenue', 'credit', 'default_revenue');
  const expense = await account(company, '5000', 'Materials', 'expense', 'debit', 'default_expense');
  await account(company, '2200', 'VAT Output', 'liability', 'credit', 'vat_output');
  await account(company, '1300', 'VAT Input', 'asset', 'debit', 'vat_input');
  const customer = ((await sql`INSERT INTO customers (company_id, name) VALUES (${company}::UUID, ${'cust ' + tag}) RETURNING id`) as { id: string }[])[0]!.id;
  const supplier = ((await sql`INSERT INTO suppliers (company_id, name) VALUES (${company}::UUID, ${'supp ' + tag}) RETURNING id`) as { id: string }[])[0]!.id;
  const token = await new SignJWT({ sub: user, aal: 'aal2' }).setProtectedHeader({ alg: 'HS256' }).setExpirationTime('1h')
    .sign(new TextEncoder().encode(process.env.JWT_SECRET));
  return { company, user, tag, customer, supplier, expense, token };
}

/** A posted customer invoice of GROSS, raised `date`. */
export async function arInvoice(fx: R083Fx, n: string, date: string, due: string): Promise<string> {
  const id = ((await sql`
    INSERT INTO customer_invoices (company_id, client_id, customer_id, invoice_number, invoice_date,
      due_date, status, subtotal, tax_rate, tax_amount, total_amount, amount_paid, created_by)
    VALUES (${fx.company}::UUID, ${fx.customer}::UUID, ${fx.customer}::UUID, ${fx.tag + n}, ${date}::date,
      ${due}::date, 'approved', ${SUB}, 15, ${VAT}, ${GROSS}, 0, ${fx.user}::UUID)
    RETURNING id`) as { id: string }[])[0]!.id;
  await inTx(fx, () => postCustomerInvoiceToGL(fx.company, id, fx.user));
  return id;
}

/** A posted supplier bill of GROSS, raised `date`. */
export async function apBill(fx: R083Fx, n: string, date: string, due: string): Promise<string> {
  const id = ((await sql`
    INSERT INTO supplier_invoices (company_id, supplier_id, invoice_number, invoice_date, due_date,
      status, subtotal, tax_amount, total_amount, amount_paid, created_by)
    VALUES (${fx.company}::UUID, ${fx.supplier}::UUID, ${fx.tag + n}, ${date}::date, ${due}::date,
      'approved', ${SUB}, ${VAT}, ${GROSS}, 0, ${fx.user}::UUID)
    RETURNING id`) as { id: string }[])[0]!.id;
  await sql`
    INSERT INTO supplier_invoice_items (supplier_invoice_id, description, quantity, unit_price, tax_rate, tax_amount, line_total, gl_account_id)
    VALUES (${id}::UUID, ${'R083 line'}, 1, ${SUB}, 15, ${VAT}, ${SUB}, ${fx.expense}::UUID)`;
  await inTx(fx, () => postSupplierInvoiceToGL(fx.company, id, fx.user));
  return id;
}

/** A credit note of 230 dated `date`, approved through the service (linked notes auto-apply). */
export async function creditNote(fx: R083Fx, n: string, type: 'customer' | 'supplier', invoice: string | null, date: string): Promise<string> {
  const ar = type === 'customer';
  const id = ((await sql`
    INSERT INTO credit_notes (company_id, type, client_id, supplier_id, customer_invoice_id, supplier_invoice_id,
      credit_note_number, credit_date, subtotal, tax_amount, total_amount, status, created_by, applied_amount)
    VALUES (${fx.company}::UUID, ${type},
      ${ar ? fx.customer : null}::UUID, ${ar ? null : fx.supplier}::UUID,
      ${ar ? invoice : null}::UUID, ${ar ? null : invoice}::UUID,
      ${fx.tag + n}, ${date}::date, 200, 30, 230, 'draft', ${fx.user}::UUID, 0)
    RETURNING id`) as { id: string }[])[0]!.id;
  await inTx(fx, () => approveCreditNote(fx.company, id, fx.user));
  return id;
}

/** A customer receipt dated `date`, allocated as given, confirmed through the service. */
export async function customerPayment(
  fx: R083Fx, n: string, date: string, total: number, allocations: { invoice: string; amount: number }[],
): Promise<string> {
  const id = ((await sql`
    INSERT INTO customer_payments (company_id, payment_number, client_id, payment_date, total_amount, status, created_by)
    VALUES (${fx.company}::UUID, ${fx.tag + n}, ${fx.customer}::UUID, ${date}::date, ${total}, 'draft', ${fx.user}::UUID)
    RETURNING id`) as { id: string }[])[0]!.id;
  for (const a of allocations) {
    await sql`INSERT INTO customer_payment_allocations (payment_id, invoice_id, amount_allocated)
              VALUES (${id}::UUID, ${a.invoice}::UUID, ${a.amount})`;
  }
  await inTx(fx, () => confirmCustomerPayment(fx.company, id, fx.user));
  return id;
}

/** A supplier payment dated `date`, allocated as given; processed through the service unless `approveOnly`. */
export async function supplierPayment(
  fx: R083Fx, n: string, date: string, total: number, allocations: { invoice: string; amount: number }[],
  approveOnly = false,
): Promise<string> {
  const id = ((await sql`
    INSERT INTO supplier_payments (company_id, payment_number, supplier_id, payment_date, total_amount, status, created_by)
    VALUES (${fx.company}::UUID, ${fx.tag + n}, ${fx.supplier}::UUID, ${date}::date, ${total}, 'approved', ${fx.user}::UUID)
    RETURNING id`) as { id: string }[])[0]!.id;
  for (const a of allocations) {
    await sql`INSERT INTO payment_allocations (payment_id, invoice_id, amount_allocated)
              VALUES (${id}::UUID, ${a.invoice}::UUID, ${a.amount})`;
  }
  if (!approveOnly) await inTx(fx, () => processSupplierPayment(fx.company, id, fx.user));
  return id;
}

/** Drive a Pages API route the way withAuth runs it and return `data`. */
export async function callRoute<T>(fx: R083Fx, route: unknown, query: Record<string, string>): Promise<T> {
  const req = request({ 'sb-access-token': fx.token, active_company_id: fx.company }, 'GET');
  (req as unknown as { query: unknown }).query = query;
  const result = response();
  await (route as (a: unknown, b: unknown) => Promise<void>)(req, result.res);
  expect(result.state.statusCode).toBe(200);
  return (result.state.body as { data: T }).data;
}

export async function teardown(fx: R083Fx): Promise<void> {
  const c = fx.company;
  await sql`DELETE FROM customer_payment_allocations WHERE payment_id IN (SELECT id FROM customer_payments WHERE company_id = ${c}::UUID)`;
  await sql`DELETE FROM payment_allocations WHERE payment_id IN (SELECT id FROM supplier_payments WHERE company_id = ${c}::UUID)`;
  await sql`DELETE FROM customer_payments WHERE company_id = ${c}::UUID`;
  await sql`DELETE FROM supplier_payments WHERE company_id = ${c}::UUID`;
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
  await sql`DELETE FROM company_users WHERE user_id = ${fx.user}`;
  await sql`DELETE FROM companies WHERE id = ${c}::UUID`;
  await sql`DELETE FROM users WHERE id = ${fx.user}`;
}
