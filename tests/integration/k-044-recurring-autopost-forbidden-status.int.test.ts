/**
 * K-044: auto-posting a recurring invoice template wrote a status the CHECK
 * constraint forbids, and posted no journal.
 *
 * recurringTransactionService.ts:191 (customer) and :239 (supplier) ran
 * `UPDATE ... SET status = 'posted'` in place of the real approval/posting
 * path. Neither customer_invoices_status_check nor
 * supplier_invoices_status_check admits 'posted', so every auto-post raised
 * 23514. The route converted that into a 400, and because the aborted
 * transaction turns withAuth's COMMIT into a rollback the draft header went
 * with it: auto-post was simply impossible, and no journal was ever written.
 *
 * GREEN: both branches go through the canonical approval services, so the run
 * leaves an approved invoice with items and a balanced journal behind it.
 */
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { Pool } from 'pg';
import { SignJWT } from 'jose';
import { assertDisposable, response } from './mfa-impersonation-postgres.helpers';
import type { NextApiRequest } from 'next';
import execute from '../../pages/api/accounting/recurring-transactions-execute';

assertDisposable();

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const company = crypto.randomUUID();
const otherCompany = crypto.randomUUID();
const user = crypto.randomUUID();
const customer = crypto.randomUUID();
const supplier = crypto.randomUUID();
const template = crypto.randomUUID();
const supplierTemplate = crypto.randomUUID();
const brokenTemplate = crypto.randomUUID();
let token = '';

/** System accounts the approval journals resolve: AR/revenue/VAT and AP/expense/VAT. */
const SYSTEM_ACCOUNTS: [string, string, string, string, string][] = [
  ['1100', 'Accounts Receivable', 'asset', 'receivable', 'debit'],
  ['4000', 'Sales Revenue', 'revenue', 'default_revenue', 'credit'],
  ['2200', 'VAT Output', 'liability', 'vat_output', 'credit'],
  ['2100', 'Accounts Payable', 'liability', 'payable', 'credit'],
  ['2300', 'VAT Input', 'asset', 'vat_input', 'debit'],
  ['5000', 'General Expenses', 'expense', 'default_expense', 'debit'],
];

async function seedTemplate(
  id: string, name: string, entityType: string, data: unknown, autoPost = true,
): Promise<void> {
  await pool.query(
    `INSERT INTO recurring_transaction_templates(id,company_id,name,entity_type,template_data,frequency,is_active,auto_post,created_by)
     VALUES($1,$2,$3,$4,$5::jsonb,'monthly',true,$6,$7)`,
    [id, company, name, entityType, JSON.stringify(data), autoPost, user]);
}

async function post(templateId: string) {
  const csrf = 'disposable-postgres-workflow-csrf-0123456789';
  const cookies = { 'sb-access-token': token, active_company_id: company, isaflow_csrf: csrf };
  const req = {
    method: 'POST', url: '/api/accounting/recurring-transactions-execute', query: {}, cookies,
    headers: {
      cookie: Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; '),
      'x-csrf-token': csrf,
    },
    body: { templateId },
    socket: { remoteAddress: '127.0.0.85' },
  } as unknown as NextApiRequest;
  const result = response();
  await execute(req, result.res);
  return result.state;
}

/** Debits and credits of the journal a document carries, to the cent. */
async function journalOf(entryId: string) {
  const { rows } = await pool.query(
    `SELECT ga.account_code, SUM(l.debit)::float AS debit, SUM(l.credit)::float AS credit
     FROM gl_journal_lines l JOIN gl_accounts ga ON ga.id = l.gl_account_id
     WHERE l.journal_entry_id = $1 GROUP BY ga.account_code ORDER BY ga.account_code`, [entryId]);
  return rows as { account_code: string; debit: number; credit: number }[];
}

beforeAll(async () => {
  await pool.query('INSERT INTO companies(id,name) VALUES($1,$2)', [company, 'K044 company']);
  await pool.query('INSERT INTO companies(id,name) VALUES($1,$2)', [otherCompany, 'K044 other company']);
  await pool.query("INSERT INTO users(id,email,role,is_active) VALUES($1,$2,'admin',true)",
    [user, `k044-${user}@test.local`]);
  await pool.query("INSERT INTO company_users(company_id,user_id,role) VALUES($1,$2,'owner')", [company, user]);
  await pool.query('INSERT INTO customers(id,company_id,name) VALUES($1,$2,$3)', [customer, company, 'K044 customer']);
  await pool.query('INSERT INTO suppliers(id,company_id,name) VALUES($1,$2,$3)', [supplier, company, 'K044 supplier']);
  for (const [code, name, type, subtype, normal] of SYSTEM_ACCOUNTS) {
    await pool.query(
      `INSERT INTO gl_accounts(company_id,account_code,account_name,account_type,account_subtype,normal_balance,is_system_account,is_active)
       VALUES($1,$2,$3,$4,$5,$6,true,true)`, [company, code, name, type, subtype, normal]);
  }
  await seedTemplate(template, 'K044 monthly retainer', 'customer_invoice',
    { clientId: customer, subtotal: 1000, vatAmount: 150, totalAmount: 1150 });
  await seedTemplate(supplierTemplate, 'K044 monthly rent', 'supplier_invoice', {
    supplierId: supplier, subtotal: 2000, vatAmount: 300, totalAmount: 2300,
    lines: [
      { description: 'Rent — warehouse', quantity: 1, unitPrice: 1500, amount: 1500 },
      { description: 'Rent — parking', quantity: 1, unitPrice: 500, amount: 500 },
    ],
  });
  await seedTemplate(brokenTemplate, 'K044 mismatched lines', 'customer_invoice', {
    clientId: customer, subtotal: 1000, vatAmount: 150, totalAmount: 1150,
    lines: [{ description: 'Retainer', quantity: 1, unitPrice: 400, amount: 400 }],
  });
  token = await new SignJWT({ sub: user, aal: 'aal2' }).setProtectedHeader({ alg: 'HS256' })
    .setExpirationTime('1h').sign(new TextEncoder().encode(process.env.JWT_SECRET));
});

beforeEach(async () => {
  // Each run mints a deterministic invoice number, so clear documents between tests.
  await pool.query('DELETE FROM customer_invoices WHERE company_id=$1', [company]);
  await pool.query('DELETE FROM supplier_invoices WHERE company_id=$1', [company]);
});

afterAll(async () => {
  try {
    await pool.query('DELETE FROM gl_journal_lines WHERE journal_entry_id IN (SELECT id FROM gl_journal_entries WHERE company_id=$1)', [company]);
    await pool.query('DELETE FROM customer_invoices WHERE company_id=$1', [company]);
    await pool.query('DELETE FROM supplier_invoices WHERE company_id=$1', [company]);
    await pool.query('DELETE FROM gl_journal_entries WHERE company_id=$1', [company]);
    await pool.query('DELETE FROM gl_account_balances WHERE gl_account_id IN (SELECT id FROM gl_accounts WHERE company_id=$1)', [company]);
    await pool.query('DELETE FROM gl_accounts WHERE company_id=$1', [company]);
    await pool.query('DELETE FROM recurring_transaction_templates WHERE company_id=$1', [company]);
    await pool.query('DELETE FROM customers WHERE company_id=$1', [company]);
    await pool.query('DELETE FROM suppliers WHERE company_id=$1', [company]);
    await pool.query('DELETE FROM company_users WHERE company_id=$1', [company]);
    await pool.query('DELETE FROM fiscal_periods WHERE company_id = ANY($1::uuid[])', [[company, otherCompany]]);
    await pool.query('DELETE FROM companies WHERE id = ANY($1::uuid[])', [[company, otherCompany]]);
    await pool.query('DELETE FROM users WHERE id=$1', [user]);
  } finally { await pool.end(); }
});

it('auto-posts a recurring customer invoice to a legal status with a balanced journal behind it', async () => {
  const state = await post(template);
  expect({ status: state.statusCode }).toMatchObject({ status: 200 });

  const { rows } = await pool.query(
    'SELECT id, status, total_amount::float AS total, gl_journal_entry_id FROM customer_invoices WHERE company_id=$1', [company]);
  expect(rows).toHaveLength(1);
  expect(rows[0].status).toBe('approved');
  expect(rows[0].gl_journal_entry_id).not.toBeNull();

  const items = await pool.query(
    'SELECT amount::float AS amount FROM customer_invoice_items WHERE invoice_id=$1', [rows[0].id]);
  expect(items.rows.map((r: { amount: number }) => r.amount)).toEqual([1000]);

  // DR AR 1150 / CR Revenue 1000 / CR VAT Output 150 — balanced, and the
  // receivable leg equals the invoice total.
  const journal = await journalOf(rows[0].gl_journal_entry_id);
  expect(journal).toEqual([
    { account_code: '1100', debit: 1150, credit: 0 },
    { account_code: '2200', debit: 0, credit: 150 },
    { account_code: '4000', debit: 0, credit: 1000 },
  ]);
  const debits = journal.reduce((s, l) => s + l.debit, 0);
  const credits = journal.reduce((s, l) => s + l.credit, 0);
  expect(debits).toBeCloseTo(credits, 2);
  expect(debits).toBeCloseTo(rows[0].total, 2);

  const { rows: posted } = await pool.query(
    'SELECT status FROM gl_journal_entries WHERE id=$1', [rows[0].gl_journal_entry_id]);
  expect(posted[0].status).toBe('posted');
});

it('auto-posts a recurring supplier invoice with its own lines and a balanced journal', async () => {
  const state = await post(supplierTemplate);
  expect({ status: state.statusCode }).toMatchObject({ status: 200 });

  const { rows } = await pool.query(
    'SELECT id, status, total_amount::float AS total, gl_journal_entry_id FROM supplier_invoices WHERE company_id=$1', [company]);
  expect(rows).toHaveLength(1);
  expect(rows[0].status).toBe('approved');
  expect(rows[0].gl_journal_entry_id).not.toBeNull();

  // The template's two lines are the invoice's detail, not one lumped total.
  const items = await pool.query(
    'SELECT line_total::float AS line_total FROM supplier_invoice_items WHERE supplier_invoice_id=$1 ORDER BY line_total DESC',
    [rows[0].id]);
  expect(items.rows.map((r: { line_total: number }) => r.line_total)).toEqual([1500, 500]);

  // DR Expense 2000 / DR VAT Input 300 / CR AP 2300.
  const journal = await journalOf(rows[0].gl_journal_entry_id);
  expect(journal).toEqual([
    { account_code: '2100', debit: 0, credit: 2300 },
    { account_code: '2300', debit: 300, credit: 0 },
    { account_code: '5000', debit: 2000, credit: 0 },
  ]);
  const debits = journal.reduce((s, l) => s + l.debit, 0);
  expect(debits).toBeCloseTo(journal.reduce((s, l) => s + l.credit, 0), 2);
  expect(debits).toBeCloseTo(rows[0].total, 2);
});

it('rolls the whole run back when the template contradicts itself, and leaves the schedule alone', async () => {
  const before = await pool.query(
    'SELECT last_run_date, next_run_date FROM recurring_transaction_templates WHERE id=$1', [brokenTemplate]);

  const state = await post(brokenTemplate);
  expect(state.statusCode).toBe(400);

  // No half-built header survives the failure — the savepoint unwinds it even
  // though the route answers 400 and withAuth COMMITs on a 4xx.
  const { rows } = await pool.query('SELECT id FROM customer_invoices WHERE company_id=$1', [company]);
  expect(rows).toEqual([]);
  const after = await pool.query(
    'SELECT last_run_date, next_run_date FROM recurring_transaction_templates WHERE id=$1', [brokenTemplate]);
  expect(after.rows[0]).toEqual(before.rows[0]);
});

it('refuses to run a template that belongs to another company', async () => {
  const foreign = crypto.randomUUID();
  await pool.query(
    `INSERT INTO recurring_transaction_templates(id,company_id,name,entity_type,template_data,frequency,is_active,auto_post,created_by)
     VALUES($1,$2,'K044 foreign','customer_invoice','{}'::jsonb,'monthly',true,true,$3)`,
    [foreign, otherCompany, user]);
  try {
    const state = await post(foreign);
    expect(state.statusCode).toBe(400);
    const { rows } = await pool.query('SELECT id FROM customer_invoices WHERE company_id = ANY($1::uuid[])',
      [[company, otherCompany]]);
    expect(rows).toEqual([]);
  } finally {
    await pool.query('DELETE FROM recurring_transaction_templates WHERE id=$1', [foreign]);
  }
});
