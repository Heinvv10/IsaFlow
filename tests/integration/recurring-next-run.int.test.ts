/**
 * #2031 on PostgreSQL: the due check and the document dates are the South African day, a template that is not due yet
 * is refused, two runs of an overdue template make one document, and the anchor day (migration 1071) brings a schedule
 * back after a short month.
 */
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { Pool, type PoolClient } from 'pg';
import { als } from '../../src/lib/als';
import { todayInSast } from '../../src/lib/saDateParser';
import {
  createRecurringTemplate, executeRecurring, updateRecurringTemplate,
} from '../../src/modules/accounting/services/core/recurringTransactionService';
import { RecurringTemplateNotDueError } from '../../src/modules/accounting/services/core/recurringTransactionErrors';
import { RecurringTemplateEditConflict } from '../../src/modules/accounting/services/core/recurringTemplateEditBasis';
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
    'SELECT last_run_date::text AS last, next_run_date::text AS next, anchor_day AS anchor FROM recurring_transaction_templates WHERE id=$1',
    [id]);
  return r.rows[0] as { last: string | null; next: string; anchor: number | null };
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
  expect(await schedule(id)).toEqual({ last: '2031-03-01', next: '2031-04-01', anchor: 1 });
});

it('refuses a template whose date is still ahead: nothing is made and no period is skipped', async () => {
  const ahead = todayInSast(new Date(Date.now() + 40 * 86_400_000));
  const id = await seedTemplate('Not due yet', 'customer_invoice', ahead);

  await expect(inTx(() => executeRecurring(company, id, user))).rejects.toBeInstanceOf(RecurringTemplateNotDueError);

  expect.soft(await invoiceDates('customer_invoices', 'Not due yet')).toEqual([]);
  expect(await schedule(id)).toEqual({ last: null, next: ahead, anchor: null });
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
  expect.soft(await versionOf(id)).toBe(2);
  const after = await schedule(id);
  expect(after.next > todayInSast()).toBe(true);
});

/** A run on the day the template falls due, at noon in South Africa. */
async function runOnDueDay(id: string) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(`${(await schedule(id)).next}T10:00:00Z`));
  await inTx(() => executeRecurring(company, id, user));
  return schedule(id);
}

const input = (nextRunDate: string) => ({
  name: 'Anchored', entityType: 'customer_invoice' as const, frequency: 'monthly' as const, nextRunDate,
  templateData: { clientId: customer, subtotal: 100, vatAmount: 15, totalAmount: 115 },
});

const versionOf = async (id: string) => Number((await pool.query(
  'SELECT version FROM recurring_transaction_templates WHERE id=$1', [id])).rows[0].version);

/** A save from the edit form as just loaded. */
async function edit(id: string, updates: Parameters<typeof updateRecurringTemplate>[2]) {
  const version = await versionOf(id);
  return inTx(() => updateRecurringTemplate(company, id, { ...updates, version }, user));
}

it('stores the chosen day on create and when the date changes, and keeps it when the date does not', async () => {
  const { id } = await inTx(() => createRecurringTemplate(company, user, input('2032-01-31')));
  expect.soft(await schedule(id)).toMatchObject({ next: '2032-01-31', anchor: 31 });

  expect.soft((await runOnDueDay(id)).next).toBe('2032-02-29');
  // The edit form sends every field back, the clamped date with it: the anchor stays 31.
  await edit(id, { name: 'Renamed', nextRunDate: '2032-02-29' });
  expect.soft(await schedule(id)).toMatchObject({ next: '2032-02-29', anchor: 31 });
  await edit(id, { isActive: true });
  expect.soft(await schedule(id)).toMatchObject({ anchor: 31 });
  expect.soft((await runOnDueDay(id)).next).toBe('2032-03-31');

  await edit(id, { nextRunDate: '2032-04-29' });
  expect(await schedule(id)).toMatchObject({ next: '2032-04-29', anchor: 29 });
});

it('a row with no anchor day keeps its own day, and gains one at its first run', async () => {
  const id = await seedTemplate('No anchor', 'customer_invoice', '2032-01-28');
  expect.soft(await runOnDueDay(id)).toMatchObject({ next: '2032-02-28', anchor: 28 });
  expect(await runOnDueDay(id)).toMatchObject({ next: '2032-03-28', anchor: 28 });
});

it('a date written by the previous release wins over the anchor left behind', async () => {
  const { id } = await inTx(() => createRecurringTemplate(company, user, input('2032-05-31')));
  // What the old code does after a run: next_run_date only.
  await pool.query("UPDATE recurring_transaction_templates SET next_run_date='2032-06-23' WHERE id=$1", [id]);
  expect(await runOnDueDay(id)).toMatchObject({ next: '2032-07-23', anchor: 23 });
});

it('refuses an anchor day outside 1 to 31', async () => {
  const id = await seedTemplate('Bad anchor', 'customer_invoice', '2032-01-28');
  for (const day of [0, 32]) {
    await expect(pool.query('UPDATE recurring_transaction_templates SET anchor_day=$2 WHERE id=$1', [id, day]))
      .rejects.toMatchObject({ code: '23514' });
  }
});

it('a template on the 31st showing 28 February: the user chooses the 28th and the next run is 28 March', async () => {
  const { id } = await inTx(() => createRecurringTemplate(company, user, input('2033-01-31')));
  expect.soft((await runOnDueDay(id)).next).toBe('2033-02-28');
  // The date is sent back unchanged: only the chosen day says the 28th is meant.
  await edit(id, { nextRunDate: '2033-02-28', anchorDay: 28 });
  expect.soft(await schedule(id)).toMatchObject({ next: '2033-02-28', anchor: 28 });
  expect(await runOnDueDay(id)).toMatchObject({ next: '2033-03-28', anchor: 28 });
});

it('a day chosen at create is stored, and one the next run date cannot be is refused without a write', async () => {
  const { id, runDay } = await inTx(() => createRecurringTemplate(company, user, { ...input('2033-02-28'), anchorDay: 31 }));
  expect.soft(runDay).toBe(31);
  expect.soft(await schedule(id)).toMatchObject({ anchor: 31 });
  for (const anchorDay of [27, 15]) {
    await expect(edit(id, { name: 'No', anchorDay })).rejects.toThrow(/day/i);
  }
  await expect(inTx(() => createRecurringTemplate(company, user, { ...input('2033-03-15'), anchorDay: 31 }))).rejects.toThrow(/day/i);
  expect(await schedule(id)).toMatchObject({ next: '2033-02-28', anchor: 31 });
  expect((await runOnDueDay(id)).next).toBe('2033-03-31');
});

const notes = (name: string) => invoiceDates('customer_invoices', name);

it('a form opened before a run cannot put the next date back, so no second document follows', async () => {
  const sent = { ...input('2026-03-31'), templateData: { ...input('2026-03-31').templateData, notes: 'Stale form' } };
  const { id, version } = await inTx(() => createRecurringTemplate(company, user, sent));
  await inTx(() => executeRecurring(company, id, user));
  const after = await schedule(id);

  await expect(inTx(() => updateRecurringTemplate(company, id, { ...sent, version }, user)))
    .rejects.toMatchObject({ name: 'RecurringTemplateEditConflict', code: 'RECURRING_TEMPLATE_EDIT_CONFLICT' });

  expect.soft(await schedule(id)).toEqual(after);
  await expect(inTx(() => executeRecurring(company, id, user))).rejects.toBeInstanceOf(RecurringTemplateNotDueError);
  expect(await notes('Stale form')).toHaveLength(1);
});

it('a save that waits on a run is refused once the run commits', async () => {
  const id = await seedTemplate('Save race', 'customer_invoice', '2026-01-31');
  const version = await versionOf(id);
  const a = await pool.connect(), b = await pool.connect();
  try {
    await a.query('BEGIN');
    await b.query('BEGIN');
    await als.run(ctxFor(a), () => executeRecurring(company, id, user));

    let settled = false;
    const save = als.run(ctxFor(b), () => updateRecurringTemplate(company, id, { nextRunDate: '2026-01-31', version }, user));
    save.then(() => { settled = true; }, () => { settled = true; });
    await new Promise((r) => setTimeout(r, 300));
    expect.soft(settled).toBe(false); // the save waits on the run's row lock

    await a.query('COMMIT');
    await expect(save).rejects.toBeInstanceOf(RecurringTemplateEditConflict);
    await b.query('ROLLBACK');
  } finally {
    a.release(); b.release();
  }
  expect((await schedule(id)).next > todayInSast()).toBe(true);
});

it('every change of the row moves the version, the previous release\'s writes too; an unchanged write does not', async () => {
  const id = await seedTemplate('Versions', 'customer_invoice', '2032-01-28');
  expect.soft(await versionOf(id)).toBe(1);
  await inTx(() => updateRecurringTemplate(company, id, { isActive: false }, user)); // a pause, no version sent
  expect.soft(await versionOf(id)).toBe(2);
  await pool.query("UPDATE recurring_transaction_templates SET next_run_date='2032-02-28' WHERE id=$1", [id]);
  expect.soft(await versionOf(id)).toBe(3);
  await pool.query('UPDATE recurring_transaction_templates SET name=name WHERE id=$1', [id]);
  expect.soft(await versionOf(id)).toBe(3); // nothing changed
  await pool.query('UPDATE recurring_transaction_templates SET name=name, version=1 WHERE id=$1', [id]);
  expect(await versionOf(id)).toBe(4); // a writer cannot set the version back
});

it('a save without a version is refused and writes nothing; a pause and a resume need none', async () => {
  const id = await seedTemplate('No version', 'customer_invoice', '2032-01-28');
  for (const updates of [{ nextRunDate: '2032-01-28' }, { templateData: { clientId: customer } }, { name: 'Renamed' }]) {
    await expect(inTx(() => updateRecurringTemplate(company, id, updates, user)))
      .rejects.toMatchObject({ code: 'RECURRING_TEMPLATE_PAGE_OUTDATED' });
  }
  expect.soft(await versionOf(id)).toBe(1);
  await inTx(() => updateRecurringTemplate(company, id, { isActive: false }, user));
  await inTx(() => updateRecurringTemplate(company, id, { isActive: true }, user));
  expect(await versionOf(id)).toBe(3);
});

it('runs and pause/resume are never refused by their own change of version', async () => {
  const id = await seedTemplate('Own versions', 'customer_invoice', '2026-01-31');
  await inTx(() => executeRecurring(company, id, user));
  await inTx(() => updateRecurringTemplate(company, id, { isActive: false }, user));
  await inTx(() => updateRecurringTemplate(company, id, { isActive: true }, user));
  await runOnDueDay(id);
  await runOnDueDay(id);
  expect.soft(await notes('Own versions')).toHaveLength(3); // each run made its document
  expect(await versionOf(id)).toBe(6);
});

// The statements of the release before 1075, which serves until the colour switch and again after a code rollback.
it('the release before this one can still create, edit and run: the database refuses nothing and only raises the version', async () => {
  const created = await pool.query(
    `INSERT INTO recurring_transaction_templates
       (company_id, name, entity_type, template_data, frequency, next_run_date, is_active, auto_post, created_by, content_authors)
     VALUES ($1, 'Old release', 'customer_invoice', '{}'::JSONB, 'monthly', '2032-01-31', true, false, $2::UUID, ARRAY[$2::UUID])
     RETURNING id, version`, [company, user]);
  const id = created.rows[0].id as string;
  expect.soft(created.rows[0].version).toBe(1);
  const edited = await pool.query(
    `UPDATE recurring_transaction_templates SET name = COALESCE($3, name), frequency = COALESCE($4, frequency),
       next_run_date = COALESCE($5::DATE, next_run_date), is_active = COALESCE($6, is_active),
       auto_post = COALESCE($7, auto_post), template_data = COALESCE($8::JSONB, template_data)
     WHERE id = $1::UUID AND company_id = $2 RETURNING version`,
    [id, company, 'Old release renamed', null, '2032-02-28', null, null, null]);
  expect.soft(edited.rows).toEqual([{ version: 2 }]);
  const ran = await pool.query(
    `UPDATE recurring_transaction_templates SET last_run_date = $3::DATE, next_run_date = $4::DATE
     WHERE id = $1::UUID AND company_id = $2 RETURNING version`, [id, company, '2032-02-28', '2032-03-28']);
  expect(ran.rows).toEqual([{ version: 3 }]);
});

it('a template saved as weekly forgets its day, and back on monthly runs on the day shown', async () => {
  const { id } = await inTx(() => createRecurringTemplate(company, user, input('2034-01-31')));
  expect.soft((await runOnDueDay(id)).next).toBe('2034-02-28');
  await edit(id, { frequency: 'weekly', nextRunDate: '2034-02-28' });
  expect.soft(await schedule(id)).toMatchObject({ anchor: null });
  await edit(id, { frequency: 'monthly', nextRunDate: '2034-02-28' });
  expect.soft(await schedule(id)).toMatchObject({ anchor: 28 });
  expect((await runOnDueDay(id)).next).toBe('2034-03-28');
});

it('a weekly template takes no day of the month, on create or on an edit, and nothing is written', async () => {
  const weekly = { ...input('2034-02-28'), frequency: 'weekly' as const };
  const { id } = await inTx(() => createRecurringTemplate(company, user, weekly));
  expect.soft(await schedule(id)).toMatchObject({ anchor: null });
  await expect(inTx(() => createRecurringTemplate(company, user, { ...weekly, anchorDay: 28 }))).rejects.toThrow(/weekly template has no day/);
  await expect(edit(id, { name: 'No', anchorDay: 28 })).rejects.toThrow(/weekly template has no day/);
  expect(await schedule(id)).toMatchObject({ next: '2034-02-28', anchor: null });
});

it('after a run, a pause and a resume sent with the old version still go through; another field with them is refused', async () => {
  const id = await seedTemplate('Stale pause', 'customer_invoice', '2026-01-31');
  const version = await versionOf(id);
  await inTx(() => executeRecurring(company, id, user));
  const active = async () => (await pool.query('SELECT is_active FROM recurring_transaction_templates WHERE id=$1', [id])).rows[0].is_active;

  await inTx(() => updateRecurringTemplate(company, id, { isActive: false, version }, user));
  expect.soft(await active()).toBe(false);
  await inTx(() => updateRecurringTemplate(company, id, { isActive: true, version }, user));
  expect.soft(await active()).toBe(true);
  await expect(inTx(() => updateRecurringTemplate(company, id, { isActive: false, name: 'No', version }, user)))
    .rejects.toMatchObject({ code: 'RECURRING_TEMPLATE_EDIT_CONFLICT' });
  expect(await active()).toBe(true);
});
