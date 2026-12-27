// GET /api/accounting/bank-line-invoices (#1657), against real Postgres: the bills / invoices a bank line's payment
// paid, with each line's CC1 / CC2 / BU, and 404 for another company's line. Reuses the settled-evidence fixture.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import type { NextApiRequest, NextApiResponse } from 'next';
import { dropSettledFixture, seedSettledFixture, type SettledFixture } from './bank-settled-evidence.helpers';

vi.mock('@/lib/auth', () => ({ withAuth: (fn: unknown) => fn }));
vi.mock('@/lib/api-error-handler', () => ({ withErrorHandler: (fn: unknown) => fn }));

import handler from '../../pages/api/accounting/bank-line-invoices';
import { getSupplierInvoiceById } from '@/modules/accounting/services/ap/supplierInvoiceService';

const url = process.env.DATABASE_URL ?? '';
const describeIfDb = url && !url.includes('dummy') ? describe : describe.skip;
const pool = new Pool({ connectionString: url });
const uuid = () => crypto.randomUUID();
let f: SettledFixture;
const dim = { cc1: uuid(), cc2: uuid(), bu: uuid(), pick: uuid(), foreignCc: uuid() };

async function call(companyId: string, id: string) {
  const out = { status: 0, body: null as { data?: unknown } | null };
  const res = {
    status(code: number) { out.status = code; return res; },
    json(body: { data?: unknown }) { out.body = body; return res; },
    setHeader() { return res; },
  } as unknown as NextApiResponse;
  const req = { method: 'GET', query: { id }, companyId } as unknown as NextApiRequest;
  await (handler as (q: NextApiRequest, s: NextApiResponse) => Promise<unknown>)(req, res);
  return out;
}
interface Line { description: string; amount: number; dimensions: Record<string, string | null> }
interface Invoice { linesExclVat: boolean; type: string; id: string; number: string; partyName: string; applied: number; outstanding: number; total: number; paymentNumbers: string[]; lines: Line[] }
const invoicesOf = async (line: string) => {
  const out = await call(f.company, line);
  expect(out.status).toBe(200);
  return (out.body!.data as { invoices: Invoice[]; lineAmount: number }).invoices;
};

describeIfDb('bank line linked invoices', () => {
  beforeAll(async () => {
    f = await seedSettledFixture(pool);
    const q = (text: string, values: unknown[]) => pool.query(text, values);
    await q(`INSERT INTO cost_centres(id,company_id,code,name,cc_type) VALUES
      ($1,$5,'C1','North','cc1'), ($2,$5,'P7','Rollout','cc2'), ($3,$5,'OLD','Legacy pick','cc1'),
      ($4,$6,'THEIRS','Other company centre','cc1')`, [dim.cc1, dim.cc2, dim.pick, dim.foreignCc, f.company, f.other]);
    await q(`UPDATE suppliers SET name = 'Supplier A' WHERE company_id = $1`, [f.company]);
    await q(`UPDATE customers SET name = 'Customer A' WHERE company_id = $1`, [f.company]);
    await q(`INSERT INTO business_units(id,company_id,code,name) VALUES($1,$2,'BU1','Region')`, [dim.bu, f.company]);
    // SIV-1: a fully tagged line, then a line with only a legacy pick. SIV-2: a line naming another company's centre.
    await q(`INSERT INTO supplier_invoice_items(supplier_invoice_id,description,quantity,unit_price,line_total,cc1_id,cc2_id,bu_id,created_at)
      VALUES($1,'Trenching',1,900,900,$2,$3,$4,'2026-10-20T08:00:00Z')`, [f.bills.b1, dim.cc1, dim.cc2, dim.bu]);
    await q(`INSERT INTO supplier_invoice_items(supplier_invoice_id,description,quantity,unit_price,line_total,cost_center_id,created_at)
      VALUES($1,'Couplers',1,100,100,$2,'2026-10-20T09:00:00Z')`, [f.bills.b1, dim.pick]);
    await q(`INSERT INTO supplier_invoice_items(supplier_invoice_id,description,quantity,unit_price,line_total,cc1_id)
      VALUES($1,'Poles',1,500,500,$2)`, [f.bills.b2, dim.foreignCc]);
    await q(`INSERT INTO customer_invoice_items(invoice_id,description,quantity,unit_price,amount,cc1_id,bu_id)
      VALUES($1,'Activation',1,2300,2300,$2,$3)`, [f.invoice, dim.cc1, dim.bu]);
  });
  afterAll(async () => {
    try {
      if (f) {
        await pool.query('DELETE FROM supplier_invoice_items WHERE supplier_invoice_id = ANY($1::uuid[])', [Object.values(f.bills)]);
        await pool.query('DELETE FROM customer_invoice_items WHERE invoice_id = $1', [f.invoice]);
        await pool.query('DELETE FROM business_units WHERE company_id = ANY($1::uuid[])', [[f.company, f.other]]);
        await pool.query('DELETE FROM cost_centres WHERE company_id = ANY($1::uuid[])', [[f.company, f.other]]);
        await dropSettledFixture(pool, f);
      }
    } finally { await pool.end(); }
  });

  it('a payment of two bills: both, with each line\'s CC1, CC2 and BU', async () => {
    const [b1, b2, ...rest] = await invoicesOf(f.lines.full);
    expect(rest).toEqual([]);
    expect(b1).toMatchObject({ type: 'supplier_invoice', id: f.bills.b1, number: 'SIV-1', partyName: 'Supplier A', total: 1000,
      applied: 1000, outstanding: 0, paymentNumbers: ['SP-1'] });
    expect(b1!.lines.map((l) => [l.description, l.amount, l.dimensions])).toEqual([
      ['Trenching', 900, { cc1: 'C1 North', cc2: 'P7 Rollout', bu: 'BU1 Region', costCentre: null }],
      ['Couplers', 100, { cc1: null, cc2: null, bu: null, costCentre: 'OLD Legacy pick' }],
    ]);
    // Another company's centre is never named.
    expect(b2!.lines[0]!.dimensions.cc1).toBe('unknown');
  });

  // A scanned bill keeps the printed, VAT-inclusive price on its line: "excl. VAT" is said only where the header proves it.
  it.each([
    ['the printed price was kept on the lines', 'b1', 869.57, 130.43, false],
    ['the header does not add up', 'b1', 1000, 130.43, false],
    ['no VAT is recorded', 'b1', 1000, 0, false],
    ['the lines add to the subtotal and the VAT on top makes the total', 'b2', 434.78, 65.22, true],
  ] as const)('lines are called exclusive of VAT only when certain: %s', async (_case, key, subtotal, tax, says) => {
    const bill = f.bills[key];
    if (says) await pool.query('UPDATE supplier_invoice_items SET unit_price = $2, line_total = $2 WHERE supplier_invoice_id = $1', [bill, subtotal]);
    await pool.query('UPDATE supplier_invoices SET subtotal = $2, tax_amount = $3 WHERE id = $1', [bill, subtotal, tax]);
    const found = (await invoicesOf(f.lines.full)).find((i) => i.id === bill)!;
    expect(found.linesExclVat).toBe(says);
  });

  it('a received payment: the customer invoice it paid, with its dimensions', async () => {
    const rows = await invoicesOf(f.lines.receipt);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ type: 'customer_invoice', id: f.invoice, number: 'INV-1', partyName: 'Customer A',
      applied: 2300, outstanding: 0, paymentNumbers: ['CP-1'] });
    expect(rows[0]!.lines[0]!.dimensions).toEqual({ cc1: 'C1 North', cc2: null, bu: 'BU1 Region', costCentre: null });
  });

  it('a part payment says what is still open; a credit note is not listed as an invoice', async () => {
    expect(await invoicesOf(f.lines.partial)).toMatchObject([{ number: 'SIV-3', applied: 300, outstanding: 700 }]);
    expect((await invoicesOf(f.lines.credit)).map((i) => i.number)).toEqual(['SIV-4']);
  });

  it('a line that paid no invoice has an empty list', async () => {
    expect(await invoicesOf(f.lines.unapplied)).toEqual([]);
    expect(await invoicesOf(f.lines.expense)).toEqual([]);
  });

  it('another company\'s line id is a 404, both ways round, and so is an unknown id', async () => {
    expect((await call(f.other, f.lines.full)).status).toBe(404);
    expect((await call(f.company, f.lines.foreign)).status).toBe(404);
    expect((await call(f.company, uuid())).status).toBe(404);
    expect((await call(f.company, 'not-a-uuid')).status).toBe(400);
  });

  it('a bill or invoice wrongly linked to another company\'s supplier or customer names no one', async () => {
    const theirCustomer = uuid();
    await pool.query(`INSERT INTO customers(id,company_id,name) VALUES($1,$2,'Other company customer')`, [theirCustomer, f.other]);
    const ours = (await pool.query('SELECT supplier_id FROM supplier_invoices WHERE id = $1', [f.bills.b1])).rows[0]!.supplier_id;
    const ourCustomer = (await pool.query('SELECT customer_id FROM customer_invoices WHERE id = $1', [f.invoice])).rows[0]!.customer_id;
    const theirs = (await pool.query('SELECT id FROM suppliers WHERE company_id = $1', [f.other])).rows[0]!.id;
    await pool.query('UPDATE supplier_invoices SET supplier_id = $2 WHERE id = $1', [f.bills.b1, theirs]);
    await pool.query('UPDATE customer_invoices SET customer_id = $2, client_id = NULL WHERE id = $1', [f.invoice, theirCustomer]);
    try {
      expect((await invoicesOf(f.lines.full)).map((i) => [i.number, i.partyName])).toEqual([['SIV-1', null], ['SIV-2', 'Supplier A']]);
      expect((await invoicesOf(f.lines.receipt)).map((i) => [i.number, i.partyName])).toEqual([['INV-1', null]]);
    } finally {
      await pool.query('UPDATE supplier_invoices SET supplier_id = $2 WHERE id = $1', [f.bills.b1, ours]);
      await pool.query('UPDATE customer_invoices SET customer_id = $2 WHERE id = $1', [f.invoice, ourCustomer]);
      await pool.query('DELETE FROM customers WHERE id = $1', [theirCustomer]);
    }
  });

  it('a payment of exactly 200 bills lists them all with their whole total; one more says the list is cut', async () => {
    const [je, leg, tx, payment] = [uuid(), uuid(), uuid(), uuid()];
    const account = async (code: string) => (await pool.query('SELECT id FROM gl_accounts WHERE company_id = $1 AND account_code = $2', [f.company, code])).rows[0]!.id;
    const supplier = (await pool.query('SELECT supplier_id FROM supplier_invoices WHERE id = $1', [f.bills.b2])).rows[0]!.supplier_id;
    await pool.query(`INSERT INTO gl_journal_entries(id,company_id,entry_date,created_by,status) VALUES($1,$2,'2026-11-02',$3,'posted')`, [je, f.company, f.user]);
    await pool.query(`INSERT INTO gl_journal_lines(id,journal_entry_id,company_id,gl_account_id,debit,credit) VALUES
      ($1,$2,$3,$4,0,201), ($5,$2,$3,$6,201,0)`, [leg, je, f.company, f.bank, uuid(), await account('SEAP')]);
    await pool.query(`INSERT INTO bank_transactions(id,company_id,bank_account_id,transaction_date,amount,description,status,matched_journal_line_id)
      VALUES($1,$2,$3,'2026-11-02',-201,'two hundred bills','allocated',$4)`, [tx, f.company, f.bank, leg]);
    await pool.query(`INSERT INTO supplier_payments(id,company_id,supplier_id,payment_number,payment_date,total_amount,status,gl_journal_entry_id,created_by)
      VALUES($1,$2,$3,'SP-200','2026-11-02',201,'processed',$4,$5)`, [payment, f.company, supplier, je, f.user]);
    const pay = (from: number, to: number) => pool.query(
      `WITH bills AS (
         INSERT INTO supplier_invoices(id,company_id,supplier_id,invoice_number,invoice_date,total_amount,created_by,status)
         SELECT gen_random_uuid(), $1, $2, 'M-' || lpad(n::text, 3, '0'), '2026-10-20', 1, $3, 'approved' FROM generate_series($4::int, $5::int) n
         RETURNING id)
       INSERT INTO payment_allocations(payment_id,invoice_id,amount_allocated) SELECT $6, id, 1 FROM bills`,
      [f.company, supplier, f.user, from, to, payment]);
    const read = async () => (await call(f.company, tx)).body!.data as { invoices: Invoice[]; truncated: boolean };

    await pay(1, 200);
    const whole = await read();
    expect([whole.invoices.length, whole.truncated, whole.invoices.reduce((sum, i) => sum + i.applied, 0)]).toEqual([200, false, 200]);
    await pay(201, 201);
    const cut = await read();
    expect([cut.invoices.length, cut.truncated]).toEqual([200, true]);
  });

  it('the supplier invoice read carries the same dimensions, scoped to the company', async () => {
    const bill = await getSupplierInvoiceById(f.company, f.bills.b1);
    expect(bill!.items.map((i) => i.dimensions)).toEqual([
      { cc1: 'C1 North', cc2: 'P7 Rollout', bu: 'BU1 Region', costCentre: null },
      { cc1: null, cc2: null, bu: null, costCentre: 'OLD Legacy pick' },
    ]);
    expect((await getSupplierInvoiceById(f.company, f.bills.b2))!.items[0]!.dimensions?.cc1).toBe('unknown');
    expect(await getSupplierInvoiceById(f.other, f.bills.b1)).toBeNull();
  });
});
