/**
 * Characterisation, reported with #2031 and NOT fixed there: recurring INVOICES and recurring JOURNALS still treat a
 * month end as sticky, so a schedule on 28 January moves to 31 March and stays on month ends. Recurring transaction
 * templates keep their day (recurring-next-run.int.test.ts). #1108 changes these two; update these cases with it.
 */
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { Pool } from 'pg';

// The run approves (posts) the invoice; only the schedule arithmetic is under test here.
vi.mock('../../src/modules/accounting/services/ar/customerInvoiceApprovalService', () => ({ approveCustomerInvoice: vi.fn() }));

import { generateInvoiceFromRecurring } from '../../src/modules/accounting/services/ar/recurringInvoiceRun';
import { runRecurringJournal } from '../../src/modules/accounting/services/gl/recurringJournalService';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { cleanupPr6 } from './r035-pr6.helpers';
import { company, plantTemplate, request, templateState, type Co, type Month } from './helpers/recurringJournalMcpFixture';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
const companies: string[] = [];
const user = crypto.randomUUID();
const months: Month[] = [
  { period: '2026-01', start: '2026-01-01', end: '2026-01-31', lastDay: 31 },
  { period: '2026-02', start: '2026-02-01', end: '2026-02-28', lastDay: 28 },
];
let co: Co;

beforeAll(async () => {
  await pool.query("INSERT INTO users(id,email,role,is_active) VALUES($1,$2,'admin',true)", [user, `${user}@test.local`]);
  co = await company(pool, user, months, companies);
});
afterAll(async () => {
  for (const table of ['recurring_invoices', 'customers']) {
    if (table === 'customers') {
      await pool.query('DELETE FROM customer_invoice_items WHERE invoice_id IN (SELECT id FROM customer_invoices WHERE company_id=$1)', [co.c]);
      await pool.query('DELETE FROM customer_invoices WHERE company_id=$1', [co.c]);
    }
    await pool.query(`DELETE FROM ${table} WHERE company_id=$1`, [co.c]);
  }
  await cleanupPr6(pool, companies, [user]); // ends the pool too
});

it('a recurring journal on 28 January goes to 28 February and then 31 March', async () => {
  const id = await plantTemplate(pool, co, user, { name: 'Drift', frequency: 'monthly', next: '2026-01-28' });

  await request(pool, co, user, () => runRecurringJournal(co.c, id, user));
  expect((await templateState(pool, id)).next).toBe('2026-02-28');
  await request(pool, co, user, () => runRecurringJournal(co.c, id, user));
  expect((await templateState(pool, id)).next).toBe('2026-03-31');
});

it('a recurring invoice on 28 January goes to 28 February and then 31 March', async () => {
  const customer = crypto.randomUUID();
  const id = crypto.randomUUID();
  await pool.query('INSERT INTO customers(id,company_id,name) VALUES($1,$2,$3)', [customer, co.c, 'Drift customer']);
  await pool.query(
    `INSERT INTO recurring_invoices(id,company_id,template_name,client_id,frequency,next_run_date,line_items,
       tax_rate,subtotal,tax_amount,total_amount,status,created_by)
     VALUES($1,$2,'Drift',$3,'monthly','2026-01-28',$4::JSONB,0,100,0,100,'active',$5)`,
    [id, co.c, customer, JSON.stringify([{ description: 'Retainer', quantity: 1, unitPrice: 100 }]), user]);
  const next = async () => String((await pool.query('SELECT next_run_date::text AS d FROM recurring_invoices WHERE id=$1', [id])).rows[0].d);

  await request(pool, co, user, () => generateInvoiceFromRecurring(co.c, id, user));
  expect(await next()).toBe('2026-02-28');
  await request(pool, co, user, () => generateInvoiceFromRecurring(co.c, id, user));
  expect(await next()).toBe('2026-03-31');
});
