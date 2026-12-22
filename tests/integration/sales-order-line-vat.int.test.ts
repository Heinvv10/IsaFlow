/**
 * Per-line VAT on sales orders (migration 1064) against real PostgreSQL:
 * - the migration: a legacy-shaped INSERT (no tax_amount, no vat_type) stores NULL, and a half-typed line is refused;
 * - an INCLUSIVE quote and a quote with an EXEMPT line convert to an order with the quote's types, unit prices, mode
 *   and totals unchanged, and the order converts to an invoice of the same figures that posts one leg per type;
 * - createSalesOrder types lines from the legacy tax_rate; 14 is a 400 with INVOICE_LINE_VAT_REFUSED, nothing written;
 * - a company not registered for VAT writes untyped lines with no VAT;
 * - an edit that leaves the lines as stored keeps the stored figures (a 14% order stays 14% when its date moves into 15%);
 *   one that only moves a VAT type stamps the editor;
 * - a LEGACY order (planted with NULL types, a 14% line) converts as stored, untyped;
 * - another company's order is not read.
 *
 * Disposable databases only.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { sql } from '@/lib/neon';
import { createQuote } from '@/modules/accounting/services/ar/quoteService';
import { convertToSalesOrder } from '@/modules/accounting/services/ar/quoteConvertService';
import { confirmSalesOrder, convertSalesOrderToInvoice, createSalesOrder, getSalesOrder, updateSalesOrder } from '@/modules/accounting/services/ar/salesOrderService';
import { approveCustomerInvoice } from '@/modules/accounting/services/ar/customerInvoiceApprovalService';
import customerSalesOrders from '../../pages/api/accounting/customer-sales-orders';
import { isDisposableDb } from '../helpers/assertDisposableDb';
import { inTx } from './helpers/l1FifoFixture';
import { dropLineRevenue, seedLineRevenue, type LineRevenueFixture } from './helpers/lineRevenueFixture';
import { journalLegs, L } from './helpers/lineVatFixture';
import { callRoute, createUser } from './r035-approval.helpers';

vi.mock('@/modules/accounting/services/ar/invoicePdfSnapshotService', () => ({
  snapshotInvoicePdf: vi.fn(async () => ({ documentId: null, wasExisting: false })),
}));

const describeIfDisposable = isDisposableDb() ? describe : describe.skip;
let f: LineRevenueFixture;
let pool: Pool;
const tokens: Record<string, string> = {};
let user = '';

type Fx = LineRevenueFixture['fx'];
const fig = 'unit_price::FLOAT8 AS price, tax_amount::FLOAT8 AS tax, tax_rate::FLOAT8 AS rate, vat_type';
const orderLines = async (id: string) => (await sql.query(
  `SELECT ${fig}, line_total::FLOAT8 AS amount FROM customer_sales_order_items WHERE sales_order_id = $1::UUID ORDER BY line_number`, [id])) as Record<string, unknown>[];
const orderHead = async (id: string) => ((await sql`
  SELECT subtotal::FLOAT8 AS subtotal, tax_amount::FLOAT8 AS tax, total_amount::FLOAT8 AS total, amounts_are, content_authors::TEXT[] AS authors
  FROM customer_sales_orders WHERE id = ${id}::UUID`) as Record<string, unknown>[])[0]!;
const quoteLines = async (id: string) => (await sql.query(
  `SELECT ${fig}, amount::FLOAT8 AS amount FROM customer_quote_lines WHERE quote_id = $1::UUID ORDER BY sort_order`, [id])) as Record<string, unknown>[];
const invLines = async (id: string) => (await sql.query(
  `SELECT ${fig}, amount::FLOAT8 AS amount FROM customer_invoice_items WHERE invoice_id = $1::UUID ORDER BY line_position`, [id])) as Record<string, unknown>[];
const invHead = async (id: string) => ((await sql`
  SELECT subtotal::FLOAT8 AS subtotal, tax_amount::FLOAT8 AS tax, total_amount::FLOAT8 AS total, amounts_are, gl_journal_entry_id
  FROM customer_invoices WHERE id = ${id}::UUID`) as Record<string, unknown>[])[0]!;
const pick = (rows: Record<string, unknown>[]) => rows.map((r) => [r.vat_type, r.price, r.amount, r.tax, r.rate]);

type Line = { description: string; quantity: number; unitPrice: number; vatType?: string };
async function quoteToOrder(fx: Fx, customer: string, lines: Line[], extra: Record<string, unknown> = {}): Promise<{ quoteId: string; orderId: string }> {
  const q = await inTx(fx, () => createQuote(fx.companyId, { customerName: 'Order client', clientId: customer, quoteDate: '2026-11-11', lines, ...extra } as never, fx.userId));
  await sql`UPDATE customer_quotes SET status = 'accepted' WHERE id = ${q.id}::UUID`;
  const r = await inTx(fx, () => convertToSalesOrder(fx.companyId, q.id, fx.userId));
  return { quoteId: q.id, orderId: r!.salesOrderId };
}
async function invoiceOrder(fx: Fx, orderId: string): Promise<string> {
  await inTx(fx, () => confirmSalesOrder(fx.companyId, orderId, fx.userId));
  return (await inTx(fx, () => convertSalesOrderToInvoice(fx.companyId, orderId, fx.userId))).invoiceId;
}
const orderCount = async (c: string) => Number(((await sql`SELECT COUNT(*) AS n FROM customer_sales_orders WHERE company_id = ${c}::UUID`) as { n: string }[])[0]!.n);

describeIfDisposable('per-line VAT on sales orders', () => {
  beforeAll(async () => {
    f = await seedLineRevenue(process.env.DATABASE_URL!);
    pool = new Pool({ connectionString: process.env.DATABASE_URL });
    user = await createUser(pool, tokens);
    await pool.query('INSERT INTO company_users(company_id, user_id, role) VALUES($1, $2, $3)', [f.fx.companyId, user, 'owner']);
    await pool.query("UPDATE companies SET vat_system_type = 'none', vat_period = 'none' WHERE id = $1", [f.other.companyId]);
  }, 60_000);
  afterAll(async () => {
    if (!f) return;
    for (const c of [f.fx.companyId, f.other.companyId]) {
      await sql`UPDATE customer_quotes SET converted_order_id = NULL, converted_invoice_id = NULL WHERE company_id = ${c}::UUID`;
      await sql`DELETE FROM customer_sales_order_items WHERE sales_order_id IN (SELECT id FROM customer_sales_orders WHERE company_id = ${c}::UUID)`;
      await sql`DELETE FROM customer_sales_orders WHERE company_id = ${c}::UUID`;
      await sql`DELETE FROM customer_quote_lines WHERE quote_id IN (SELECT id FROM customer_quotes WHERE company_id = ${c}::UUID)`;
      await sql`DELETE FROM customer_quotes WHERE company_id = ${c}::UUID`;
    }
    await pool?.query('DELETE FROM company_users WHERE user_id = $1', [user]);
    await pool?.end();
    await dropLineRevenue(f);
  });

  it('migration 1064: a legacy-shaped line stores NULL tax_amount; a half-typed line is refused', async () => {
    const order = await inTx(f.fx, () => createSalesOrder(f.fx.companyId, { customer_id: f.fx.customerId, order_date: '2026-11-11', items: [] }, f.fx.userId));
    await pool.query('INSERT INTO customer_sales_order_items(sales_order_id, description, quantity, unit_price, tax_rate, line_total) VALUES($1, $2, 1, 10, 15, 10)', [order.id, 'old code']);
    expect(pick(await orderLines(order.id))).toEqual([[null, 10, 10, null, 15]]);
    await expect(pool.query("INSERT INTO customer_sales_order_items(sales_order_id, description, quantity, unit_price, line_total, vat_type) VALUES($1, 'half', 1, 10, 10, 'standard')", [order.id]))
      .rejects.toMatchObject({ code: '23514' });
  });

  it('an INCLUSIVE quote converts to an order unchanged; the order invoices at the same gross (3 x R10 = R30.00)', async () => {
    const { quoteId, orderId } = await quoteToOrder(f.fx, f.fx.customerId, [{ description: 'Day rate', quantity: 3, unitPrice: 10, vatType: 'standard' }], { amountsAre: 'inclusive' });
    expect(pick(await orderLines(orderId))).toEqual(pick(await quoteLines(quoteId)));
    expect(pick(await orderLines(orderId))).toEqual([['standard', 10, 26.09, 3.91, 15]]);
    expect(await orderHead(orderId)).toMatchObject({ subtotal: 26.09, tax: 3.91, total: 30, amounts_are: 'inclusive' });
    const inv = await invoiceOrder(f.fx, orderId);
    expect(pick(await invLines(inv))).toEqual([['standard', 10, 26.09, 3.91, 15]]);
    expect(await invHead(inv)).toMatchObject({ subtotal: 26.09, tax: 3.91, total: 30, amounts_are: 'inclusive' });
  });

  it('a quote with an EXEMPT line converts to an order unchanged; its invoice posts one leg per type', async () => {
    const { quoteId, orderId } = await quoteToOrder(f.fx, f.fx.customerId, [
      { description: 'Shoot', quantity: 2, unitPrice: 100, vatType: 'standard' },
      { description: 'Export', quantity: 1, unitPrice: 50, vatType: 'zero_rated' },
      { description: 'Rent', quantity: 1, unitPrice: 30, vatType: 'exempt' },
    ]);
    expect(pick(await orderLines(orderId))).toEqual(pick(await quoteLines(quoteId)));
    expect(await orderHead(orderId)).toMatchObject({ subtotal: 280, tax: 30, total: 310, amounts_are: 'exclusive' });
    const inv = await invoiceOrder(f.fx, orderId);
    expect(pick(await invLines(inv))).toEqual([['standard', 100, 200, 30, 15], ['zero_rated', 50, 50, 0, 0], ['exempt', 30, 30, 0, 0]]);
    await inTx(f.fx, () => approveCustomerInvoice(f.fx.companyId, inv, f.fx.userId));
    expect(await journalLegs(f, String((await invHead(inv)).gl_journal_entry_id))).toEqual([
      L('1100', 310, 0), L('2120', 0, 30, { vat: 'standard' }),
      L('4000', 0, 30, { vat: 'exempt' }), L('4000', 0, 50, { vat: 'zero_rated' }), L('4000', 0, 200, { vat: 'standard' }),
    ]);
  });

  it('createSalesOrder types lines from the legacy tax_rate; 14 is a 400 with its code through the route, nothing written', async () => {
    const o = await inTx(f.fx, () => createSalesOrder(f.fx.companyId, { customer_id: f.fx.customerId, order_date: '2026-11-11', items: [
      { description: 'A', quantity: 1, unit_price: 100, tax_rate: 15 }, { description: 'B', quantity: 1, unit_price: 100, tax_rate: 0 },
    ] }, f.fx.userId));
    expect((await orderLines(o.id)).map((l) => l.vat_type)).toEqual(['standard', 'zero_rated']);
    const before = await orderCount(f.fx.companyId);
    const r = await callRoute(customerSalesOrders, tokens[user]!, f.fx.companyId, 'POST',
      { customer_id: f.fx.customerId, items: [{ description: 'A', quantity: 1, unit_price: 1, tax_rate: 14 }] }, '/api/accounting/customer-sales-orders');
    expect(r.state.statusCode).toBe(400);
    expect((r.state.body as { error?: { details?: { code?: string } } }).error?.details?.code).toBe('INVOICE_LINE_VAT_REFUSED');
    expect(await orderCount(f.fx.companyId)).toBe(before);
  });

  it('a company not registered for VAT writes untyped lines with no VAT', async () => {
    const o = await inTx(f.other, () => createSalesOrder(f.other.companyId, { customer_id: f.other.customerId, order_date: '2026-11-11', items: [
      { description: 'A', quantity: 3, unit_price: 10 },
    ] }, f.other.userId));
    expect(pick(await orderLines(o.id))).toEqual([[null, 10, 30, null, 0]]);
    expect(await orderHead(o.id)).toMatchObject({ subtotal: 30, tax: 0, total: 30, amounts_are: 'exclusive' });
  });

  it('an edit that leaves the lines as stored keeps the stored figures, not a re-price (14% stays 14% at a 15% date)', async () => {
    const items = [{ description: 'Old rate', quantity: 1, unit_price: 100, vat_type: 'standard' }];
    const o = await inTx(f.fx, () => createSalesOrder(f.fx.companyId, { customer_id: f.fx.customerId, order_date: '2018-03-31', items }, f.fx.userId));
    expect(pick(await orderLines(o.id))).toEqual([['standard', 100, 100, 14, 14]]);
    // Only the date moves (into 15%) and the line is resent without its type, as stored: a re-price would charge 15.
    await inTx(f.fx, () => updateSalesOrder(f.fx.companyId, o.id,
      { customer_id: f.fx.customerId, order_date: '2026-11-11', items: [{ description: 'Old rate', quantity: 1, unit_price: 100 }] }, f.fx.userId));
    expect(pick(await orderLines(o.id))).toEqual([['standard', 100, 100, 14, 14]]);
    expect(await orderHead(o.id)).toMatchObject({ subtotal: 100, tax: 14, total: 114, amounts_are: 'exclusive' });
  });

  it('an unchanged edit keeps the stored figures; one that only moves a VAT type makes the editor an author', async () => {
    const items = [{ description: 'Rent', quantity: 1, unit_price: 30, vat_type: 'exempt' }];
    const o = await inTx(f.fx, () => createSalesOrder(f.fx.companyId, { customer_id: f.fx.customerId, order_date: '2026-11-11', items }, f.fx.userId));
    const edit = (vatType: string | undefined, extra: Record<string, unknown> = {}) => inTx(f.fx, () => updateSalesOrder(f.fx.companyId, o.id,
      { customer_id: f.fx.customerId, order_date: '2026-11-11', items: [{ ...items[0]!, vat_type: vatType }], ...extra }, f.fx.userId));
    await edit(undefined, { notes: 'notes only' });
    expect(pick(await orderLines(o.id))).toEqual([['exempt', 30, 30, 0, 0]]);
    expect((await orderHead(o.id)).authors).toEqual([]);
    await edit('zero_rated');
    expect(pick(await orderLines(o.id))).toEqual([['zero_rated', 30, 30, 0, 0]]);
    expect((await orderHead(o.id)).authors).toEqual([f.fx.userId]);
  });

  it('a LEGACY order (NULL types, a 14% line) converts as stored, untyped, never re-priced', async () => {
    const o = await inTx(f.fx, () => createSalesOrder(f.fx.companyId, { customer_id: f.fx.customerId, order_date: '2026-11-11', items: [
      { description: 'Old', quantity: 1, unit_price: 100, vat_type: 'standard' },
    ] }, f.fx.userId));
    await sql`UPDATE customer_sales_order_items SET vat_type = NULL, tax_amount = NULL, tax_rate = 14 WHERE sales_order_id = ${o.id}::UUID`;
    await sql`UPDATE customer_sales_orders SET amounts_are = NULL, tax_amount = 14, total_amount = 114 WHERE id = ${o.id}::UUID`;
    const inv = await invoiceOrder(f.fx, o.id);
    expect(pick(await invLines(inv))).toEqual([[null, 100, 100, null, 14]]);
    expect(await invHead(inv)).toMatchObject({ subtotal: 100, tax: 14, total: 114, amounts_are: null });
  });

  it('a line stored at four places (0.3333, before 1064) edited to 0.33 is a change: written, not kept as stored', async () => {
    const o = await inTx(f.fx, () => createSalesOrder(f.fx.companyId, { customer_id: f.fx.customerId, order_date: '2026-11-11', items: [
      { description: 'Hours', quantity: 1, unit_price: 300, vat_type: 'standard' },
    ] }, f.fx.userId));
    await sql`UPDATE customer_sales_order_items SET quantity = 0.3333, line_total = 99.99, tax_amount = 15 WHERE sales_order_id = ${o.id}::UUID`;
    await sql`UPDATE customer_sales_orders SET subtotal = 99.99, tax_amount = 15, total_amount = 114.99 WHERE id = ${o.id}::UUID`;
    await inTx(f.fx, () => updateSalesOrder(f.fx.companyId, o.id,
      { customer_id: f.fx.customerId, order_date: '2026-11-11', items: [{ description: 'Hours', quantity: 0.33, unit_price: 300, vat_type: 'standard' }] }, f.fx.userId));
    const [line] = (await sql`SELECT quantity::FLOAT8 AS q, line_total::FLOAT8 AS net FROM customer_sales_order_items WHERE sales_order_id = ${o.id}::UUID`) as { q: number; net: number }[];
    expect(line).toEqual({ q: 0.33, net: 99 });
    // The same on a LEGACY (untyped) line: an edit to 0.33 is a change, not the stored line kept.
    await sql`UPDATE customer_sales_order_items SET quantity = 0.3333, line_total = 99.99, vat_type = NULL, tax_amount = NULL, tax_rate = 15 WHERE sales_order_id = ${o.id}::UUID`;
    await sql`UPDATE customer_sales_orders SET amounts_are = NULL, subtotal = 99.99, tax_amount = 15, total_amount = 114.99 WHERE id = ${o.id}::UUID`;
    await inTx(f.fx, () => updateSalesOrder(f.fx.companyId, o.id,
      { customer_id: f.fx.customerId, order_date: '2026-11-11', items: [{ description: 'Hours', quantity: 0.33, unit_price: 300 }] }, f.fx.userId));
    const [legacy] = (await sql`SELECT quantity::FLOAT8 AS q FROM customer_sales_order_items WHERE sales_order_id = ${o.id}::UUID`) as { q: number }[];
    expect(legacy).toEqual({ q: 0.33 });
  });

  it('another company\'s order is not read', async () => {
    const o = await inTx(f.fx, () => createSalesOrder(f.fx.companyId, { customer_id: f.fx.customerId, order_date: '2026-11-11', items: [
      { description: 'Mine', quantity: 1, unit_price: 10, vat_type: 'standard' },
    ] }, f.fx.userId));
    expect(await inTx(f.other, () => getSalesOrder(f.other.companyId, o.id))).toBeNull();
  });
});
