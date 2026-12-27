/**
 * The supplier ledger report: credit notes reduce what is owed, and a date range opens with what was owed before it.
 * Through the real route (withAuth, app_user, RLS). Disposable DB only (rig).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import ledger from '../../pages/api/accounting/reports-supplier-ledger';
import statement from '../../pages/api/accounting/supplier-statement-detail';
import { rig, type Route } from './brkr.helpers';
import { cleanup, type R } from './pe-payslip-email.helpers';

interface Ledger {
  opening_balance: number; closing_balance: number;
  transactions: Array<{ type: string; reference: string; debit: number; credit: number; running_balance: number }>;
}

let r: R;
let supplier: string;

const get = async <T>(route: unknown, query: Record<string, string>): Promise<T> => {
  const res = await r.call(((req: { query: Record<string, unknown> }, out: never) => {
    req.query = query;
    return (route as Route)(req as never, out);
  }) as Route, 'GET', '/api/accounting/report', undefined, {});
  expect([res.statusCode, res.body.error?.message]).toEqual([200, undefined]);
  return res.body.data as T;
};
const report = (dates: Record<string, string> = {}) => get<Ledger>(ledger, { supplierId: supplier, ...dates });
const rows = (l: Ledger) => l.transactions.map((t) => [t.type, t.reference, t.debit - t.credit, t.running_balance]);

beforeAll(async () => {
  r = await rig('supplier-ledger-credit');
  await r.setup();
  const make = async (name: string) => String((await r.pool.query(
    'INSERT INTO suppliers (company_id, name) VALUES ($1, $2) RETURNING id', [r.company, name])).rows[0]!.id);
  supplier = await make('Ledger supplier');
  const other = await make('Another supplier');
  const bill = (number: string, date: string, total: number) => r.pool.query(
    `INSERT INTO supplier_invoices (company_id, supplier_id, invoice_number, invoice_date, due_date, status, subtotal, tax_amount, total_amount, amount_paid, created_by)
     VALUES ($1, $2, $3, $4, $4, 'approved', $5, 0, $5, 0, $6)`, [r.company, supplier, number, date, total, r.admin]);
  const credit = (number: string, date: string, total: number, status = 'approved', to = supplier, type = 'supplier') => r.pool.query(
    `INSERT INTO credit_notes (company_id, credit_note_number, type, supplier_id, credit_date, subtotal, total_amount, status, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $6, $7, $8)`, [r.company, number, type, to, date, total, status, r.admin]);
  await bill('OLD-BILL', '2026-02-10', 1000);
  await credit('OLD-CN', '2026-02-20', 200);
  await bill('BILL', '2026-03-05', 1500);
  await credit('FULL-CN', '2026-03-06', 1500, 'applied');
  await credit('PART-CN', '2026-03-07', 40, 'partially_applied');
  await r.pool.query(
    `INSERT INTO supplier_payments (company_id, supplier_id, payment_number, payment_date, total_amount, status, created_by)
     VALUES ($1, $2, 'PAY', '2026-03-10', 300, 'processed', $3)`, [r.company, supplier, r.admin]);
  await credit('DRAFT-CN', '2026-03-11', 99, 'draft');
  await credit('VOID-CN', '2026-03-12', 98, 'cancelled');
  await credit('OTHER-CN', '2026-03-13', 97, 'approved', other);
  await credit('CUSTOMER-CN', '2026-03-14', 96, 'approved', supplier, 'customer');
  await credit('LATER-CN', '2026-04-02', 95);
}, 120_000);

afterAll(async () => {
  for (const table of ['credit_notes', 'supplier_payments', 'supplier_invoices', 'suppliers']) {
    await r.pool.query(`DELETE FROM ${table} WHERE company_id = $1`, [r.company]);
  }
  await cleanup(r);
});

describe('supplier ledger report', () => {
  it('takes live credit notes off the balance, as the supplier statement does', async () => {
    const all = await report({ dateTo: '2026-03-31' });
    expect(rows(all)).toEqual([
      ['invoice', 'OLD-BILL', 1000, 1000], ['credit_note', 'OLD-CN', -200, 800], ['invoice', 'BILL', 1500, 2300],
      ['credit_note', 'FULL-CN', -1500, 800], ['credit_note', 'PART-CN', -40, 760], ['payment', 'PAY', -300, 460],
    ]);
    expect([all.opening_balance, all.closing_balance]).toEqual([0, 460]);
    const stated = await get<{ summary: { balance: number } }>(statement, { supplier_id: supplier, as_at_date: '2026-03-31' });
    expect(stated.summary.balance).toBe(460);
  });

  it('counts a document dated on the first day of the range inside it, under its own date', async () => {
    const fromBill = await report({ dateFrom: '2026-03-05', dateTo: '2026-03-31' });
    expect([fromBill.opening_balance, (fromBill.transactions[0] as unknown as { transaction_date: string }).transaction_date]).toEqual([800, '2026-03-05']);
  });

  it('opens a date range with what was owed before it, and closes on the same balance', async () => {
    const march = await report({ dateFrom: '2026-03-01', dateTo: '2026-03-31' });
    expect([march.opening_balance, march.closing_balance]).toEqual([800, 460]);
    expect(rows(march)).toEqual([
      ['invoice', 'BILL', 1500, 2300], ['credit_note', 'FULL-CN', -1500, 800], ['credit_note', 'PART-CN', -40, 760], ['payment', 'PAY', -300, 460],
    ]);
  });
});
