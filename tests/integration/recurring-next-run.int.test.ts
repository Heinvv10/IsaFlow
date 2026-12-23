/**
 * #2031 on PostgreSQL: the due check and the document dates are the South African day, a template that is not due yet
 * is refused, and two runs of an overdue template make one document.
 */
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { Pool, type PoolClient } from 'pg';
import { als } from '../../src/lib/als';
import { todayInSast } from '../../src/lib/saDateParser';
import { executeRecurring } from '../../src/modules/accounting/services/core/recurringTransactionService';
import { RecurringTemplateNotDueError } from '../../src/modules/accounting/services/core/recurringTransactionErrors';
import { ensureDocumentNumbers } from '../../src/modules/accounting/services/core/companySettingsService';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const company = crypto.randomUUID();
const user = crypto.randomUUID();
const customer = crypto.randomUUID();
const supplier = crypto.randomUUID();

const ctxFor = (client: PoolClient) =>
  ({ client, userId: user, companyId: company, claims: {} } as unknown as Parameters<typeof als.run>[0]);

/** Run inside a real request transaction, as withAuth does. */
async function inTx<T>(fn: () => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await als.run(ctxFor(client), fn);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** A monthly invoice template; its name is the note its invoices carry. */
async function seedTemplate(name: string, entityType: 'customer_invoice' | 'supplier_invoice', nextRunDate: string) {
  const id = crypto.randomUUID();
  const party = entityType === 'customer_invoice' ? { clientId: customer } : { supplierId: supplier };
  await pool.query(
    `INSERT INTO recurring_transaction_templates(id,company_id,name,entity_type,template_data,frequency,next_run_date,created_by)
     VALUES($1,$2,$3,$4,$5,'monthly',$6,$7)`,
    [id, company, name, entityType, JSON.stringify({ ...party, subtotal: 100, vatAmount: 15, totalAmount: 115 }), nextRunDate, user]);
  return id;
}

async function schedule(id: string) {
  const r = await pool.query(
    'SELECT last_run_date::text AS last, next_run_date::text AS next FROM recurring_transaction_templates WHERE id=$1', [id]);
  return r.rows[0] as { last: string | null; next: string };
}

async function invoiceDates(table: 'customer_invoices' | 'supplier_invoices', note: string): Promise<string[]> {
  const r = await pool.query(`SELECT invoice_date::text AS day FROM ${table} WHERE company_id=$1 AND notes=$2`, [company, note]);
  return r.rows.map((x) => x.day as string);
}

beforeAll(async () => {
  await pool.query('INSERT INTO companies(id,name) VALUES($1,$2)', [company, '2031 fixture']);
  await pool.query("INSERT INTO users(id,email,role,is_active) VALUES($1,$2,'admin',true)", [user, `${user}@test.local`]);
  await pool.query("INSERT INTO company_users(company_id,user_id,role) VALUES($1,$2,'admin')", [company, user]);
  await pool.query('INSERT INTO customers(id,company_id,name) VALUES($1,$2,$3)', [customer, company, 'Monthly Client']);
  await pool.query('INSERT INTO suppliers(id,company_id,name) VALUES($1,$2,$3)', [supplier, company, 'Monthly Supplier']);
  await ensureDocumentNumbers(company);
});

afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

afterAll(async () => {
  try {
    await pool.query('DELETE FROM recurring_transaction_templates WHERE company_id=$1', [company]);
    await pool.query('DELETE FROM supplier_invoice_items WHERE supplier_invoice_id IN (SELECT id FROM supplier_invoices WHERE company_id=$1)', [company]);
    await pool.query('DELETE FROM customer_invoice_items WHERE invoice_id IN (SELECT id FROM customer_invoices WHERE company_id=$1)', [company]);
    await pool.query('DELETE FROM supplier_invoices WHERE company_id=$1', [company]);
    await pool.query('DELETE FROM customer_invoices WHERE company_id=$1', [company]);
    await pool.query('DELETE FROM company_document_numbers WHERE company_id=$1', [company]);
    await pool.query('DELETE FROM suppliers WHERE company_id=$1', [company]);
    await pool.query('DELETE FROM customers WHERE company_id=$1', [company]);
    await pool.query('DELETE FROM company_users WHERE company_id=$1', [company]);
    await pool.query('DELETE FROM companies WHERE id=$1', [company]);
    await pool.query('DELETE FROM users WHERE id=$1', [user]);
  } finally { await pool.end(); }
});

it.each([
  ['customer_invoice', 'customer_invoices'],
  ['supplier_invoice', 'supplier_invoices'],
] as const)('at 00:30 South African time a %s template due that day runs, dated that day', async (entityType, table) => {
  // 22:30 UTC on 28 February: still February in UTC and on a UTC database, already March in South Africa. The year is
  // ahead of the database's CURRENT_DATE, so only the day the service passes in can make the template due.
  // The server's zone is set to UTC, so a date taken from the server's own clock would read 28 February.
  vi.stubEnv('TZ', 'UTC');
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2031-02-28T22:30:00Z'));
  const id = await seedTemplate(`SAST ${entityType}`, entityType, '2031-03-01');

  await inTx(() => executeRecurring(company, id, user));

  expect.soft(await invoiceDates(table, `SAST ${entityType}`)).toEqual(['2031-03-01']);
  expect(await schedule(id)).toEqual({ last: '2031-03-01', next: '2031-04-01' });
});

it('refuses a template whose date is still ahead: nothing is made and no period is skipped', async () => {
  const ahead = todayInSast(new Date(Date.now() + 40 * 86_400_000));
  const id = await seedTemplate('Not due yet', 'customer_invoice', ahead);

  await expect(inTx(() => executeRecurring(company, id, user))).rejects.toBeInstanceOf(RecurringTemplateNotDueError);

  expect.soft(await invoiceDates('customer_invoices', 'Not due yet')).toEqual([]);
  expect(await schedule(id)).toEqual({ last: null, next: ahead });
});

it('two runs at once of a template months overdue make one document', async () => {
  const id = await seedTemplate('Overdue race', 'customer_invoice', '2026-01-31');
  const a = await pool.connect(), b = await pool.connect();
  try {
    await a.query('BEGIN');
    await b.query('BEGIN');
    await als.run(ctxFor(a), () => executeRecurring(company, id, user));

    let settled = false;
    const attempt = als.run(ctxFor(b), () => executeRecurring(company, id, user));
    attempt.then(() => { settled = true; }, () => { settled = true; });
    await new Promise((r) => setTimeout(r, 300));
    expect.soft(settled).toBe(false); // B waits on A's row

    await a.query('COMMIT');
    await expect(attempt).rejects.toBeInstanceOf(RecurringTemplateNotDueError);
    await b.query('ROLLBACK');
  } finally {
    a.release(); b.release();
  }

  expect.soft(await invoiceDates('customer_invoices', 'Overdue race')).toHaveLength(1);
  const after = await schedule(id);
  expect(after.next > todayInSast()).toBe(true);
});
