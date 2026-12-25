/**
 * "A bill that does not add up is not approved" is exact to the cent. What that means for a cent of rounding:
 * VAT worked out line by line may differ by a cent from VAT on the total, and such a bill approves, because its
 * header is net plus the lines' VAT; a header whose own net and VAT miss its total by a cent is refused, naming all
 * three figures, with nothing written. Disposable DB only.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { computeSupplierInvoiceTotals } from '../../src/modules/accounting/services/ap/supplierInvoiceTotals';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { createUser, plantBill } from './r035-approval.helpers';
import { billState, cleanupPr2, postableCompany, routes } from './r035-pr2.helpers';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const companies: string[] = [];
const tokens: Record<string, string> = {};
const u = { owner: '' };
const r = routes(tokens);

beforeAll(async () => { u.owner = await createUser(pool, tokens); });
afterAll(() => cleanupPr2(pool, companies, Object.values(u)));

const company = () => postableCompany(pool, [[u.owner, 'owner']], companies);
const plain = (text: string) => text.replace(/\u00a0/g, ' ');

describe('a cent of rounding at approval', () => {
  it('VAT summed per line, a cent above VAT on the total: the bill approves and posts', async () => {
    const c = await company();
    const bill = await plantBill(pool, c, u.owner);
    const line = { description: 'Widget', quantity: 1, unitPrice: 10.1, taxRate: 15 };
    const t = computeSupplierInvoiceTotals([line, line, line], 15, false);
    // 15% of 30.30 on the total is 4.55; three lines of 1.52 are 4.56.
    expect([t.subtotal, t.totalTax, t.totalAmount.toFixed(2)]).toEqual([30.3, 4.56, '34.86']);
    await pool.query('UPDATE supplier_invoices SET subtotal = $2, tax_amount = $3, total_amount = $4 WHERE id = $1',
      [bill.id, t.subtotal, t.totalTax, t.totalAmount]);
    await pool.query('DELETE FROM supplier_invoice_items WHERE supplier_invoice_id = $1', [bill.id]);
    for (const item of t.items) {
      await pool.query(
        `INSERT INTO supplier_invoice_items(supplier_invoice_id,description,quantity,unit_price,tax_rate,tax_amount,line_total,gl_account_id)
         VALUES($1,$2,1,$3,15,$4,$5,$6)`, [bill.id, item.description, item.unitPrice, item.taxAmount, item.lineTotal, bill.accountA]);
    }

    const res = await r.approveBill(u.owner, c, bill.id);
    expect(res.state.statusCode, JSON.stringify(res.state.body)).toBe(200);
    expect(await billState(pool, bill.id)).toMatchObject({ status: 'approved', journals: 1 });
  }, 120_000);

  it('a header whose net and VAT miss its total by a cent is refused, naming the figures, with nothing written', async () => {
    const c = await company();
    const bill = await plantBill(pool, c, u.owner);
    await pool.query('UPDATE supplier_invoices SET total_amount = 1150.01 WHERE id = $1', [bill.id]);

    const res = await r.approveBill(u.owner, c, bill.id);
    expect(res.state.statusCode, JSON.stringify(res.state.body)).toBe(400);
    expect(plain(JSON.stringify(res.state.body)))
      .toMatch(/net R 1 000[.,]00 plus VAT R 150[.,]00 is R 1 150[.,]00, but its total is R 1 150[.,]01/);
    expect(await billState(pool, bill.id)).toEqual({ status: 'draft', gl_journal_entry_id: null, journals: 0 });
  }, 120_000);
});
