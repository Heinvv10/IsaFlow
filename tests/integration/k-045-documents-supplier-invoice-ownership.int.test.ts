/**
 * K-045 RED: a document cannot be attached to, or listed against, a real
 * supplier invoice.
 *
 * documentStorageService.ts:83 verifyEntityOwnership unions
 * sage_supplier_invoices — the Sage migration staging table — but never
 * supplier_invoices, the live AP bill table that entity_type
 * 'supplier_invoice' actually refers to everywhere else (autoLinkSupplierInvoice
 * aside). pages/api/accounting/documents.ts:118 refuses the upload on a false
 * return, and documentQueryService.listEntityDocuments:53 refuses the read.
 */
import { afterAll, beforeAll, expect, it } from 'vitest';
import { Pool } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { verifyEntityOwnership } from '../../src/modules/accounting/services/core/documentStorageService';
import { listEntityDocuments } from '../../src/modules/accounting/services/core/documentQueryService';

assertDisposable();

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const company = crypto.randomUUID();
const user = crypto.randomUUID();
const supplier = crypto.randomUUID();
const bill = crypto.randomUUID();
const invoice = crypto.randomUUID();
const customer = crypto.randomUUID();
const otherCompany = crypto.randomUUID();
const otherSupplier = crypto.randomUUID();
const otherBill = crypto.randomUUID();

beforeAll(async () => {
  await pool.query('INSERT INTO companies(id,name) VALUES($1,$2)', [company, 'K045 company']);
  await pool.query("INSERT INTO users(id,email,role,is_active) VALUES($1,$2,'admin',true)",
    [user, `k045-${user}@test.local`]);
  await pool.query('INSERT INTO suppliers(id,company_id,name) VALUES($1,$2,$3)', [supplier, company, 'K045 supplier']);
  await pool.query('INSERT INTO customers(id,company_id,name) VALUES($1,$2,$3)', [customer, company, 'K045 customer']);
  await pool.query(
    `INSERT INTO supplier_invoices(id,company_id,invoice_number,supplier_id,invoice_date,subtotal,total_amount,created_by,status)
     VALUES($1,$2,'K045-BILL-001',$3,CURRENT_DATE,1000,1150,$4,'approved')`,
    [bill, company, supplier, user]);
  // A second tenant with its own bill, to show the new UNION branch stays
  // company-scoped: widening the allowed set must not widen tenant reach.
  await pool.query('INSERT INTO companies(id,name) VALUES($1,$2)', [otherCompany, 'K045 other company']);
  await pool.query('INSERT INTO suppliers(id,company_id,name) VALUES($1,$2,$3)', [otherSupplier, otherCompany, 'K045 other supplier']);
  await pool.query(
    `INSERT INTO supplier_invoices(id,company_id,invoice_number,supplier_id,invoice_date,subtotal,total_amount,created_by,status)
     VALUES($1,$2,'K045-BILL-002',$3,CURRENT_DATE,500,575,$4,'draft')`,
    [otherBill, otherCompany, otherSupplier, user]);
  // A customer invoice, to show the same call succeeds for a table that IS unioned.
  await pool.query(
    `INSERT INTO customer_invoices(id,company_id,invoice_number,client_id,customer_id,invoice_date,subtotal,total_amount,status,created_by)
     VALUES($1,$2,'K045-INV-001',$3,$3,CURRENT_DATE,1000,1150,'draft',$4)`,
    [invoice, company, customer, user]);
});

afterAll(async () => {
  try {
    await pool.query('DELETE FROM customer_invoices WHERE company_id=$1', [company]);
    await pool.query('DELETE FROM supplier_invoices WHERE company_id = ANY($1::uuid[])', [[company, otherCompany]]);
    await pool.query('DELETE FROM customers WHERE company_id=$1', [company]);
    await pool.query('DELETE FROM suppliers WHERE company_id = ANY($1::uuid[])', [[company, otherCompany]]);
    await pool.query('DELETE FROM companies WHERE id = ANY($1::uuid[])', [[company, otherCompany]]);
    await pool.query('DELETE FROM users WHERE id=$1', [user]);
  } finally { await pool.end(); }
});

it('recognises a live supplier invoice as an owned document entity', async () => {
  // Control: the customer invoice branch of the same UNION works.
  await expect(verifyEntityOwnership(invoice, company)).resolves.toBe(true);
  // RED: the live AP bill is not recognised, so uploads and listings are refused.
  await expect(verifyEntityOwnership(bill, company)).resolves.toBe(true);
});

it('lists documents for a live supplier invoice instead of reporting entity_not_found', async () => {
  const result = await listEntityDocuments(company, 'supplier_invoice', bill, 20, 0);
  expect(result).toMatchObject({ ok: true });
});

it('refuses a supplier invoice that belongs to another company', async () => {
  // The bill exists, so a missing company_id predicate would return true here.
  await expect(verifyEntityOwnership(otherBill, company)).resolves.toBe(false);
  await expect(verifyEntityOwnership(bill, otherCompany)).resolves.toBe(false);
  const cross = await listEntityDocuments(company, 'supplier_invoice', otherBill, 20, 0);
  expect(cross).toMatchObject({ ok: false, reason: 'entity_not_found' });
});

it('still refuses an id that is in no parent table at all', async () => {
  await expect(verifyEntityOwnership(crypto.randomUUID(), company)).resolves.toBe(false);
});
