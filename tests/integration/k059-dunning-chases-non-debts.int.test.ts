/**
 * K-059 — the dunning cron chases invoices that are not debts.
 *
 * dunningCronService.ts:115 filters `ci.status NOT IN ('cancelled','paid')`
 * and never mentions `ci.deleted_at`. customer_invoices allows 'draft' and
 * 'pending_approval' (customer_invoices_status_check) and carries a
 * `deleted_at` column, so an unapproved draft and a soft-deleted invoice are
 * both selected and emailed to the customer as overdue debt.
 */
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';

const sent: string[] = [];
vi.mock('../../src/modules/accounting/services/ar/dunningService', () => ({
  sendDunning: vi.fn(async (args: { invoiceId: string }) => {
    sent.push(args.invoiceId);
    return { emailStatus: 'sent' as const, emailError: null };
  }),
}));

const { runDunningCron } = await import('../../src/modules/accounting/services/ar/dunningCronService');

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const company = crypto.randomUUID(), user = crypto.randomUUID(), customer = crypto.randomUUID();
const template = crypto.randomUUID();
const draft = crypto.randomUUID(), pending = crypto.randomUUID(), deleted = crypto.randomUUID(), sentInv = crypto.randomUUID();
const approved = crypto.randomUUID(), partial = crypto.randomUUID(), overdue = crypto.randomUUID();
const paidInv = crypto.randomUUID(), cancelled = crypto.randomUUID();

// Second company — the WHERE clause must stay scoped per company_id.
const otherCompany = crypto.randomUUID(), otherCustomer = crypto.randomUUID();
const otherTemplate = crypto.randomUUID();
const otherDeleted = crypto.randomUUID(), otherSent = crypto.randomUUID();

async function invoice(
  id: string, number: string, status: string, deletedAt: string | null,
  opts: { companyId?: string; customerId?: string; amountPaid?: number } = {},
) {
  await pool.query(
    `INSERT INTO customer_invoices(id,company_id,invoice_number,customer_id,client_id,subtotal,total_amount,
       amount_paid,status,created_by,invoice_date,due_date,deleted_at)
     VALUES($1,$2,$3,$4,$4,1000,1000,$8,$5,$6,CURRENT_DATE - 40,CURRENT_DATE - 30,$7)`,
    [id, opts.companyId ?? company, number, opts.customerId ?? customer, status, user, deletedAt, opts.amountPaid ?? 0],
  );
}

beforeAll(async () => {
  await pool.query('INSERT INTO companies(id,name) VALUES($1,$2)', [company, 'K059 dunning fixture']);
  await pool.query("INSERT INTO users(id,email,role,is_active) VALUES($1,$2,'admin',true)", [user, `${user}@test.local`]);
  await pool.query('INSERT INTO customers(id,company_id,name,email) VALUES($1,$2,$3,$4)', [customer, company, 'K059 customer', 'k059@test.local']);
  await pool.query('INSERT INTO dunning_settings(company_id,auto_send_enabled,min_outstanding_zar) VALUES($1,true,0)', [company]);
  await pool.query(
    `INSERT INTO dunning_templates(id,company_id,name,days_overdue_min,days_overdue_max,subject_template,body_template,escalation_order,send_weekdays_only,active)
     VALUES($1,$2,'K059 first reminder',1,NULL,'Overdue','Please pay',1,false,true)`,
    [template, company],
  );
  await invoice(draft, 'K059-DRAFT', 'draft', null);
  await invoice(pending, 'K059-PENDING', 'pending_approval', null);
  await invoice(deleted, 'K059-DELETED', 'sent', new Date().toISOString());
  await invoice(sentInv, 'K059-SENT', 'sent', null);
  await invoice(approved, 'K059-APPROVED', 'approved', null);
  await invoice(partial, 'K059-PARTIAL', 'partially_paid', null, { amountPaid: 400 });
  await invoice(overdue, 'K059-OVERDUE', 'overdue', null);
  await invoice(paidInv, 'K059-PAID', 'paid', null);
  await invoice(cancelled, 'K059-CANCELLED', 'cancelled', null);

  await pool.query('INSERT INTO companies(id,name) VALUES($1,$2)', [otherCompany, 'K059 other company']);
  await pool.query('INSERT INTO customers(id,company_id,name,email) VALUES($1,$2,$3,$4)', [otherCustomer, otherCompany, 'K059 other customer', 'k059-other@test.local']);
  await pool.query('INSERT INTO dunning_settings(company_id,auto_send_enabled,min_outstanding_zar) VALUES($1,true,0)', [otherCompany]);
  await pool.query(
    `INSERT INTO dunning_templates(id,company_id,name,days_overdue_min,days_overdue_max,subject_template,body_template,escalation_order,send_weekdays_only,active)
     VALUES($1,$2,'K059 other reminder',1,NULL,'Overdue','Please pay',1,false,true)`,
    [otherTemplate, otherCompany],
  );
  await invoice(otherDeleted, 'K059-OTHER-DELETED', 'sent', new Date().toISOString(), { companyId: otherCompany, customerId: otherCustomer });
  await invoice(otherSent, 'K059-OTHER-SENT', 'sent', null, { companyId: otherCompany, customerId: otherCustomer });
});

afterAll(async () => {
  try {
    for (const c of [company, otherCompany]) {
      await pool.query('DELETE FROM dunning_sends WHERE company_id=$1', [c]);
      await pool.query('DELETE FROM dunning_templates WHERE company_id=$1', [c]);
      await pool.query('DELETE FROM dunning_settings WHERE company_id=$1', [c]);
      await pool.query('DELETE FROM customer_invoices WHERE company_id=$1', [c]);
      await pool.query('DELETE FROM customers WHERE company_id=$1', [c]);
      await pool.query('DELETE FROM companies WHERE id=$1', [c]);
    }
    await pool.query('DELETE FROM users WHERE id=$1', [user]);
  } finally { await pool.end(); }
});

// 2026-09-09 is a Wednesday; the weekend gate is not what these tests measure.
const WEDNESDAY = new Date('2026-09-09T09:00:00Z');

it('emails only the real debt — not the draft, the unapproved bill or the deleted invoice', async () => {
  sent.length = 0;
  await runDunningCron({ now: WEDNESDAY });
  const mine = sent.filter(id => [draft, pending, deleted, sentInv].includes(id)).sort();
  expect(mine).toEqual([sentInv]);
});

it('still chases every other issued status, and never a paid or cancelled invoice', async () => {
  sent.length = 0;
  await runDunningCron({ now: WEDNESDAY });
  const issued = sent.filter(id => [approved, partial, overdue].includes(id)).sort();
  expect(issued).toEqual([approved, partial, overdue].sort());
  expect(sent.filter(id => [paidInv, cancelled].includes(id))).toEqual([]);
});

it('applies the same filter inside a second company without leaking across the tenant', async () => {
  sent.length = 0;
  await runDunningCron({ now: WEDNESDAY });
  const theirs = sent.filter(id => [otherDeleted, otherSent].includes(id)).sort();
  expect(theirs).toEqual([otherSent]);
});
