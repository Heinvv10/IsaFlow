/**
 * K-050 — the close-readiness sub-ledger checks compared a CURRENT sub-ledger
 * to an AS-AT GL balance.
 *
 * arSubLedgerCheck / apSubLedgerCheck bound the GL side with
 * `je.entry_date <= period.endDate`, but the sub-ledger side read `status` and
 * `amount_paid` / the generated `balance` as they stand TODAY. An invoice
 * raised inside the period and settled AFTER it therefore dropped out of the
 * sub-ledger sum while its GL leg was still inside the as-at window, so
 * re-running close readiness on a closed month reported a variance that does
 * not exist.
 *
 * Each scenario gets its own company: that is also what proves the checks stay
 * inside one tenant.
 */
import { afterAll, beforeAll, expect, it } from 'vitest';
import { Pool } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { arSubLedgerCheck } from '../../src/modules/accounting/services/gl/closeReadinessChecks/arSubLedgerCheck';
import { apSubLedgerCheck } from '../../src/modules/accounting/services/gl/closeReadinessChecks/apSubLedgerCheck';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const user = crypto.randomUUID();
const PERIOD_END = '2026-03-31';

/** AR post-period receipt, plus a receipt dated exactly on period end. */
const A = crypto.randomUUID();
/** AP post-period supplier payment. */
const B = crypto.randomUUID();
/** A genuine mis-tie: the sub-ledger and the GL really do disagree. */
const C = crypto.randomUUID();
/** A credit note approved after period end. */
const D = crypto.randomUUID();
/** A credit note in force at period end and cancelled after it. */
const E = crypto.randomUUID();
const companies = [A, B, C, D, E];

const acc: Record<string, { ar: string; ap: string; rev: string; exp: string; bank: string }> = {};
const party: Record<string, { customer: string; supplier: string }> = {};

async function seedCompany(company: string, label: string) {
  await pool.query('INSERT INTO companies(id,name) VALUES($1,$2)', [company, `K050 ${label}`]);
  const ids = {
    ar: crypto.randomUUID(), ap: crypto.randomUUID(), rev: crypto.randomUUID(),
    exp: crypto.randomUUID(), bank: crypto.randomUUID(),
  };
  acc[company] = ids;
  await pool.query(
    `INSERT INTO gl_accounts(id,company_id,account_code,account_name,account_type,account_subtype,normal_balance,level,is_active)
     VALUES($1,$6,'K050-1100','AR','asset','receivable','debit',3,true),
            ($2,$6,'K050-2100','AP','liability','payable','credit',3,true),
            ($3,$6,'K050-4000','Revenue','revenue',NULL,'credit',3,true),
            ($4,$6,'K050-5000','Expenses','expense',NULL,'debit',3,true),
            ($5,$6,'K050-1000','Bank','asset','bank','debit',3,true)`,
    [ids.ar, ids.ap, ids.rev, ids.exp, ids.bank, company]);
  const customer = crypto.randomUUID(), supplier = crypto.randomUUID();
  party[company] = { customer, supplier };
  await pool.query('INSERT INTO customers(id,company_id,name) VALUES($1,$2,$3)', [customer, company, 'K050 customer']);
  await pool.query('INSERT INTO suppliers(id,company_id,name) VALUES($1,$2,$3)', [supplier, company, 'K050 supplier']);
}

async function postJournal(company: string, entryNumber: string, entryDate: string, legs: [string, number, number][]) {
  const { rows } = await pool.query(
    `INSERT INTO gl_journal_entries(company_id,entry_number,entry_date,description,source,status,created_by,posted_at)
     VALUES($1,$2,$3::date,$4,'manual','posted',$5,NOW()) RETURNING id`,
    [company, entryNumber, entryDate, entryNumber, user]);
  const debit = legs.reduce((t, l) => t + l[1], 0), credit = legs.reduce((t, l) => t + l[2], 0);
  expect(debit).toBeCloseTo(credit, 2);
  for (const [account, dr, cr] of legs) {
    await pool.query(
      'INSERT INTO gl_journal_lines(journal_entry_id,gl_account_id,debit,credit,company_id) VALUES($1,$2,$3,$4,$5)',
      [rows[0].id, account, dr, cr, company]);
  }
}

async function customerInvoice(company: string, number: string, date: string, total: number, paid: number, status: string) {
  const id = crypto.randomUUID();
  await pool.query(
    `INSERT INTO customer_invoices(id,company_id,invoice_number,customer_id,client_id,invoice_date,due_date,
       total_amount,amount_paid,status,created_by)
     VALUES($1,$2,$3,$4,$4,$5::date,$5::date,$6,$7,$8,$9)`,
    [id, company, number, party[company]!.customer, date, total, paid, status, user]);
  return id;
}

async function receipt(company: string, number: string, date: string, amount: number, invoiceId: string) {
  const id = crypto.randomUUID();
  await pool.query(
    `INSERT INTO customer_payments(id,company_id,payment_number,client_id,payment_date,total_amount,status,created_by)
     VALUES($1,$2,$3,$4,$5::date,$6,'confirmed',$7)`,
    [id, company, number, party[company]!.customer, date, amount, user]);
  await pool.query(
    'INSERT INTO customer_payment_allocations(payment_id,invoice_id,amount_allocated) VALUES($1,$2,$3)',
    [id, invoiceId, amount]);
}

async function supplierInvoice(company: string, number: string, date: string, total: number, paid: number, status: string) {
  const id = crypto.randomUUID();
  await pool.query(
    `INSERT INTO supplier_invoices(id,company_id,invoice_number,supplier_id,invoice_date,due_date,
       subtotal,total_amount,amount_paid,status,created_by)
     VALUES($1,$2,$3,$4,$5::date,$5::date,$6,$6,$7,$8,$9)`,
    [id, company, number, party[company]!.supplier, date, total, paid, status, user]);
  return id;
}

beforeAll(async () => {
  await pool.query("INSERT INTO users(id,email,role,is_active) VALUES($1,$2,'admin',true)", [user, `${user}@test.local`]);
  await seedCompany(A, 'AR post-period receipt');
  await seedCompany(B, 'AP post-period payment');
  await seedCompany(C, 'genuine variance');
  await seedCompany(D, 'credit note after period end');
  await seedCompany(E, 'credit note cancelled after period end');

  // A — raised 15 Mar, receipted 15 Apr. Sub-ledger row today: paid in full.
  const a1 = await customerInvoice(A, 'K050-INV-001', '2026-03-15', 1000, 1000, 'paid');
  await receipt(A, 'K050-RCT-001', '2026-04-15', 1000, a1);
  await postJournal(A, 'K050-A-INV', '2026-03-15', [[acc[A]!.ar, 1000, 0], [acc[A]!.rev, 0, 1000]]);
  await postJournal(A, 'K050-A-RCT', '2026-04-15', [[acc[A]!.bank, 1000, 0], [acc[A]!.ar, 0, 1000]]);
  // A — boundary: receipted ON period end. Both sides must drop it, not one.
  const a2 = await customerInvoice(A, 'K050-INV-002', '2026-03-05', 400, 400, 'paid');
  await receipt(A, 'K050-RCT-002', '2026-03-31', 400, a2);
  await postJournal(A, 'K050-A-INV2', '2026-03-05', [[acc[A]!.ar, 400, 0], [acc[A]!.rev, 0, 400]]);
  await postJournal(A, 'K050-A-RCT2', '2026-03-31', [[acc[A]!.bank, 400, 0], [acc[A]!.ar, 0, 400]]);

  // B — bill raised 15 Mar, paid 15 Apr.
  const b1 = await supplierInvoice(B, 'K050-BILL-001', '2026-03-15', 2500, 2500, 'paid');
  const bp = crypto.randomUUID();
  await pool.query(
    `INSERT INTO supplier_payments(id,company_id,payment_number,supplier_id,payment_date,total_amount,status,created_by)
     VALUES($1,$2,'K050-SP-001',$3,'2026-04-15',2500,'processed',$4)`,
    [bp, B, party[B]!.supplier, user]);
  await pool.query('INSERT INTO payment_allocations(payment_id,invoice_id,amount_allocated) VALUES($1,$2,2500)', [bp, b1]);
  await postJournal(B, 'K050-B-BILL', '2026-03-15', [[acc[B]!.exp, 2500, 0], [acc[B]!.ap, 0, 2500]]);
  await postJournal(B, 'K050-B-PAY', '2026-04-15', [[acc[B]!.ap, 2500, 0], [acc[B]!.bank, 0, 2500]]);

  // C — a real mis-tie: R5,000 owed, R7,500 posted to the control account.
  await customerInvoice(C, 'K050-INV-C1', '2026-03-10', 5000, 0, 'approved');
  await postJournal(C, 'K050-C-INV', '2026-03-10', [[acc[C]!.ar, 7500, 0], [acc[C]!.rev, 0, 7500]]);

  // D — credit note approved 20 Apr against a 18 Mar invoice.
  const d1 = await customerInvoice(D, 'K050-INV-D1', '2026-03-18', 2000, 2000, 'paid');
  await pool.query(
    `INSERT INTO credit_notes(company_id,credit_note_number,type,customer_invoice_id,credit_date,
       subtotal,total_amount,applied_amount,status,created_by)
     VALUES($1,'K050-CN-D1','customer',$2,'2026-04-20',2000,2000,2000,'approved',$3)`,
    [D, d1, user]);
  await postJournal(D, 'K050-D-INV', '2026-03-18', [[acc[D]!.ar, 2000, 0], [acc[D]!.rev, 0, 2000]]);
  await postJournal(D, 'K050-D-CN', '2026-04-20', [[acc[D]!.rev, 2000, 0], [acc[D]!.ar, 0, 2000]]);

  // E — credit note in force at period end, cancelled 5 Apr. amount_paid has
  // already been put back, so the rewind must take it off again.
  const e1 = await customerInvoice(E, 'K050-INV-E1', '2026-03-05', 3000, 0, 'approved');
  await pool.query(
    `INSERT INTO credit_notes(company_id,credit_note_number,type,customer_invoice_id,credit_date,
       subtotal,total_amount,applied_amount,status,cancelled_at,created_by)
     VALUES($1,'K050-CN-E1','customer',$2,'2026-03-10',3000,3000,3000,'cancelled','2026-04-05',$3)`,
    [E, e1, user]);
  await postJournal(E, 'K050-E-INV', '2026-03-05', [[acc[E]!.ar, 3000, 0], [acc[E]!.rev, 0, 3000]]);
  await postJournal(E, 'K050-E-CN', '2026-03-10', [[acc[E]!.rev, 3000, 0], [acc[E]!.ar, 0, 3000]]);
  await postJournal(E, 'K050-E-CNX', '2026-04-05', [[acc[E]!.ar, 3000, 0], [acc[E]!.rev, 0, 3000]]);
});

afterAll(async () => {
  try {
    for (const c of companies) {
      await pool.query('DELETE FROM customer_payment_allocations WHERE payment_id IN (SELECT id FROM customer_payments WHERE company_id=$1)', [c]);
      await pool.query('DELETE FROM payment_allocations WHERE payment_id IN (SELECT id FROM supplier_payments WHERE company_id=$1)', [c]);
      await pool.query('DELETE FROM customer_payments WHERE company_id=$1', [c]);
      await pool.query('DELETE FROM supplier_payments WHERE company_id=$1', [c]);
      await pool.query('DELETE FROM credit_notes WHERE company_id=$1', [c]);
      await pool.query('DELETE FROM gl_journal_lines WHERE company_id=$1', [c]);
      await pool.query('DELETE FROM gl_journal_entries WHERE company_id=$1', [c]);
      await pool.query('DELETE FROM customer_invoices WHERE company_id=$1', [c]);
      await pool.query('DELETE FROM supplier_invoices WHERE company_id=$1', [c]);
      await pool.query('DELETE FROM customers WHERE company_id=$1', [c]);
      await pool.query('DELETE FROM suppliers WHERE company_id=$1', [c]);
      await pool.query('DELETE FROM gl_account_balances WHERE gl_account_id IN (SELECT id FROM gl_accounts WHERE company_id=$1)', [c]);
      await pool.query('DELETE FROM gl_accounts WHERE company_id=$1', [c]);
      await pool.query('DELETE FROM companies WHERE id=$1', [c]);
    }
    await pool.query('DELETE FROM users WHERE id=$1', [user]);
  } finally { await pool.end(); }
});

it('ties AR to the GL as at period end when the invoice was settled after it', async () => {
  const item = await arSubLedgerCheck(A, { endDate: PERIOD_END });
  expect(item.status).toBe('pass');
  expect(item.reason).toContain('R1000.00');
});

it('drops an invoice receipted ON period end from both sides', async () => {
  // Proven by the assertion above: A holds a second R400 invoice receipted on
  // 31 Mar. R1,000, not R1,400, is what a correct rewind reports.
  const item = await arSubLedgerCheck(A, { endDate: PERIOD_END });
  expect(item.reason).not.toContain('R1400.00');
});

it('ties AP to the GL as at period end when the bill was paid after it', async () => {
  const item = await apSubLedgerCheck(B, { endDate: PERIOD_END });
  expect(item.status).toBe('pass');
  expect(item.reason).toContain('R2500.00');
});

it('still fails on a genuine sub-ledger to GL variance', async () => {
  const item = await arSubLedgerCheck(C, { endDate: PERIOD_END });
  expect(item.status).toBe('fail');
  expect(item.reason).toContain('R2500.00');
});

it('does not let one company see another: A is R1,000 while C carries R5,000', async () => {
  const a = await arSubLedgerCheck(A, { endDate: PERIOD_END });
  const c = await arSubLedgerCheck(C, { endDate: PERIOD_END });
  expect(a.reason).toContain('R1000.00');
  expect(c.reason).toContain('R5000.00');
  expect(a.reason).not.toContain('5000');
});

it('ignores a credit note approved after period end', async () => {
  const item = await arSubLedgerCheck(D, { endDate: PERIOD_END });
  expect(item.status).toBe('pass');
  expect(item.reason).toContain('R2000.00');
});

it('keeps a credit note that was in force at period end and cancelled since', async () => {
  const item = await arSubLedgerCheck(E, { endDate: PERIOD_END });
  expect(item.status).toBe('pass');
  expect(item.reason).toContain('R0.00');
});
