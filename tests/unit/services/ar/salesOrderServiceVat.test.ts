/**
 * Per-line VAT on sales orders (migration 1063): createSalesOrder / updateSalesOrder write each line to the quote's
 * contract (quoteLineTax): a line `vat_type`, else the legacy per-line `tax_rate` (the standard rate -> standard, 0 ->
 * zero_rated, anything else refused), else the default chain; priced by priceInvoiceVat in the order's `amounts_are`. A
 * company not registered for VAT writes untyped lines with no VAT. Every refusal lands before the first write (the
 * order-number counter included). An edit whose lines are unchanged keeps the stored figures (typed or legacy): a
 * stored line is never re-priced from its rounded price.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/modules/accounting/services/ar/invoiceLineCodingGuard', () => ({ assertLineAccountIds: vi.fn(async () => undefined) }));
vi.mock('@/modules/accounting/services/core/contactDirectoryService', () => ({ assertCustomerInCompany: vi.fn(async () => undefined) }));
vi.mock('@/modules/accounting/services/ar/sourceContentEditor', () => ({
  withSourceEditorStamp: (_c: string, _s: unknown, _e: string, edit: () => Promise<unknown>) => edit(),
}));
vi.mock('@/lib/neon', () => ({
  sql: Object.assign(vi.fn(), { transaction: vi.fn() }),
  withTransaction: vi.fn(),
  withSavepoint: vi.fn(async (_name: string, fn: () => unknown) => fn()),
}));

import { createSalesOrder, getSalesOrder, updateSalesOrder, type SalesOrderInput } from '@/modules/accounting/services/ar/salesOrderService';
import { InvoiceLineVatRefusal, InvoiceVatNotRegisteredRefusal } from '@/modules/accounting/services/ar/invoiceLineVatTypes';
import { LineValidationError } from '@/modules/accounting/services/ar/quoteLineChecks';
import {
  COMPANY_ID, CUSTOMER_ID, ORDER_ID, OTHER_COMPANY, inserted, item, itemVat, resetWorld, updatedHeader, world, wrote,
} from './helpers/salesOrderVatWorld';

beforeEach(resetWorld);

type Items = SalesOrderInput['items'];
const create = (items: Items, extra: Partial<SalesOrderInput> = {}) =>
  createSalesOrder(COMPANY_ID, { customer_id: CUSTOMER_ID, order_date: '2026-11-11', items, ...extra }, 'u1');
const update = (items: Items, extra: Partial<SalesOrderInput> = {}) =>
  updateSalesOrder(COMPANY_ID, ORDER_ID, { customer_id: CUSTOMER_ID, order_date: '2026-11-11', items, ...extra }, 'u1');
const head = () => { const h = inserted('customer_sales_orders')[0]!; return [h.subtotal, h.tax_amount, h.total_amount, h.tax_rate, h.amounts_are]; };
const editedHead = () => { const h = updatedHeader(); return [h.subtotal, h.tax_amount, h.total_amount, h.tax_rate, h.amounts_are]; };

describe('createSalesOrder: the three pricing modes', () => {
  it('excluding VAT: 1 x R10 standard is net 10.00 + VAT 1.50 = 11.50', async () => {
    await create([{ description: 'A', quantity: 1, unit_price: 10, vat_type: 'standard' }]);
    expect(itemVat(inserted('customer_sales_order_items'))).toEqual([['standard', 10, 10, 1.5, 15]]);
    expect(head()).toEqual([10, 1.5, 11.5, 15, 'exclusive']);
  });

  it('including VAT: 1 x R10 totals R10.00 (net 8.70, VAT 1.30); the unit price is stored as entered', async () => {
    await create([{ description: 'A', quantity: 1, unit_price: 10, vat_type: 'standard' }], { amounts_are: 'inclusive' });
    expect(itemVat(inserted('customer_sales_order_items'))).toEqual([['standard', 10, 8.7, 1.3, 15]]);
    expect(head()).toEqual([8.7, 1.3, 10, 15, 'inclusive']);
  });

  it('including VAT: 3 x R10 totals R30.00 (net 26.09, VAT 3.91)', async () => {
    await create([{ description: 'A', quantity: 3, unit_price: 10, vat_type: 'standard' }], { amounts_are: 'inclusive' });
    expect(itemVat(inserted('customer_sales_order_items'))).toEqual([['standard', 10, 26.09, 3.91, 15]]);
    expect(head()).toEqual([26.09, 3.91, 30, 15, 'inclusive']);
  });

  it('no VAT (a company not registered for VAT): untyped lines at rate 0, 3 x R10 = R30.00, exclusive', async () => {
    world.vatPeriod = 'none';
    await create([{ description: 'A', quantity: 3, unit_price: 10 }]);
    expect(itemVat(inserted('customer_sales_order_items'))).toEqual([[null, 10, 30, null, 0]]);
    expect(head()).toEqual([30, 0, 30, 0, 'exclusive']);
  });
});

describe('createSalesOrder: line types', () => {
  it('a mixed order stores each line\'s net, VAT, type and rate; the header sums them, rate = the highest', async () => {
    await create([
      { description: 'A', quantity: 1, unit_price: 100, vat_type: 'standard' },
      { description: 'B', quantity: 1, unit_price: 50, vat_type: 'zero_rated' },
      { description: 'C', quantity: 1, unit_price: 30, vat_type: 'exempt' },
    ]);
    expect(itemVat(inserted('customer_sales_order_items'))).toEqual([
      ['standard', 100, 100, 15, 15], ['zero_rated', 50, 50, 0, 0], ['exempt', 30, 30, 0, 0],
    ]);
    expect(head()).toEqual([180, 15, 195, 15, 'exclusive']);
  });

  it('the legacy per-line tax_rate types the line: 15 -> standard, 0 -> zero_rated (what the order page sends today)', async () => {
    await create([{ description: 'A', quantity: 1, unit_price: 100, tax_rate: 15 }, { description: 'B', quantity: 1, unit_price: 50, tax_rate: 0 }]);
    expect(inserted('customer_sales_order_items').map((r) => r.vat_type)).toEqual(['standard', 'zero_rated']);
  });

  it('a line with neither takes the default chain: the customer\'s exempt default', async () => {
    world.customerVat = 'exempt';
    await create([{ description: 'A', quantity: 1, unit_price: 100 }]);
    expect(inserted('customer_sales_order_items').map((r) => r.vat_type)).toEqual(['exempt']);
  });

  it.each([
    ['a legacy rate that is neither the standard rate nor 0', [{ description: 'A', quantity: 1, unit_price: 100, tax_rate: 14 }], {}, InvoiceLineVatRefusal],
    ['a vat_type and a tax_rate on one order', [{ description: 'A', quantity: 1, unit_price: 100, vat_type: 'standard' }, { description: 'B', quantity: 1, unit_price: 1, tax_rate: 15 }], {}, InvoiceLineVatRefusal],
    ['an unknown amounts_are', [{ description: 'A', quantity: 1, unit_price: 100 }], { amounts_are: 'gross' }, LineValidationError],
    ['a zero quantity', [{ description: 'A', quantity: 0, unit_price: 100 }], {}, LineValidationError],
  ])('refuses %s before any write (the counter included)', async (_n, items, extra, err) => {
    await expect(create(items as Items, extra)).rejects.toThrow(err);
    expect(wrote()).toBe(false);
  });

  it('a company not registered for VAT: a standard rate is refused before any write', async () => {
    world.vatPeriod = 'none';
    await expect(create([{ description: 'A', quantity: 1, unit_price: 100, tax_rate: 15 }])).rejects.toThrow(InvoiceVatNotRegisteredRefusal);
    expect(wrote()).toBe(false);
  });

  it('a refusal names the order, not a quote', async () => {
    await expect(create([{ description: 'A', quantity: 1, unit_price: 100, vat_type: 'export' }])).rejects.toThrow(/a sales order line/);
  });
});

describe('updateSalesOrder: a TYPED order', () => {
  const typedOrder = () => {
    world.head = { order_date: '2018-03-31', subtotal: '100', tax_amount: '14', total_amount: '114', tax_rate: '14', amounts_are: 'exclusive' };
    world.stored = [item({ vat_type: 'standard', tax_amount: '14', tax_rate: '14' })];
  };

  it('lines unchanged: keeps the stored figures (priced at 14%), though the order date now reads 15%', async () => {
    typedOrder();
    await update([{ description: 'Widget', quantity: 1, unit_price: 100 }]);
    expect(itemVat(inserted('customer_sales_order_items'))).toEqual([['standard', 100, 100, 14, 14]]);
    expect(editedHead()).toEqual([100, 14, 114, 14, 'exclusive']);
  });

  it('an INCLUSIVE order edited without amounts_are keeps its mode and figures', async () => {
    world.head = { subtotal: '8.7', tax_amount: '1.3', total_amount: '10', tax_rate: '15', amounts_are: 'inclusive' };
    world.stored = [item({ unit_price: '10', line_total: '8.7', vat_type: 'standard', tax_amount: '1.3' })];
    await update([{ description: 'Widget', quantity: 1, unit_price: 10 }]);
    expect(editedHead()).toEqual([8.7, 1.3, 10, 15, 'inclusive']);
  });

  it('a changed price re-prices; the exempt line resent in its place keeps its type', async () => {
    world.head = { subtotal: '130', tax_amount: '15', total_amount: '145', tax_rate: '15', amounts_are: 'exclusive' };
    world.stored = [item({ vat_type: 'standard', tax_amount: '15' }),
      item({ id: 'it-2', line_number: 2, description: 'Rent', unit_price: '30', line_total: '30', tax_rate: '0', vat_type: 'exempt', tax_amount: '0' })];
    await update([{ description: 'Widget', quantity: 1, unit_price: 200 }, { description: 'Rent', quantity: 1, unit_price: 30 }]);
    expect(itemVat(inserted('customer_sales_order_items'))).toEqual([['standard', 200, 200, 30, 15], ['exempt', 30, 30, 0, 0]]);
    expect(editedHead()).toEqual([230, 30, 260, 15, 'exclusive']);
  });

  it('turning the order inclusive re-prices it inclusive', async () => {
    world.head = { subtotal: '100', tax_amount: '15', total_amount: '115', tax_rate: '15', amounts_are: 'exclusive' };
    world.stored = [item({ vat_type: 'standard', tax_amount: '15' })];
    await update([{ description: 'Widget', quantity: 1, unit_price: 115 }], { amounts_are: 'inclusive' });
    expect(editedHead()).toEqual([100, 15, 115, 15, 'inclusive']);
  });

  it('a vat_type that is not the stored line\'s re-types it', async () => {
    typedOrder();
    world.head = { ...world.head, order_date: '2026-11-11' };
    await update([{ description: 'Widget', quantity: 1, unit_price: 100, vat_type: 'zero_rated' }]);
    expect(itemVat(inserted('customer_sales_order_items'))).toEqual([['zero_rated', 100, 100, 0, 0]]);
  });
});

describe('updateSalesOrder: a LEGACY order (untyped lines)', () => {
  beforeEach(() => {
    world.head = { subtotal: '100', tax_amount: '14', total_amount: '114', tax_rate: '15' };
    world.stored = [item({ tax_rate: '14' })];
  });

  it('lines unchanged (notes only): keeps the stored untyped lines and figures, 14% and all', async () => {
    await update([{ description: 'Widget', quantity: 1, unit_price: 100, tax_rate: 14 }], { notes: 'Deliver Monday' });
    expect(itemVat(inserted('customer_sales_order_items'))).toEqual([[null, 100, 100, null, 14]]);
    expect(editedHead()).toEqual([100, 14, 114, 15, null]);
  });

  it('a changed line types the whole order (the quote rule)', async () => {
    await update([{ description: 'Widget', quantity: 2, unit_price: 100, tax_rate: 15 }]);
    expect(itemVat(inserted('customer_sales_order_items'))).toEqual([['standard', 100, 200, 30, 15]]);
    expect(editedHead()).toEqual([200, 30, 230, 15, 'exclusive']);
  });
});

describe('tenancy and reads', () => {
  it('another company\'s order is not read and not edited: nothing is written', async () => {
    expect(await getSalesOrder(OTHER_COMPANY, ORDER_ID)).toBeNull();
    expect(await updateSalesOrder(OTHER_COMPANY, ORDER_ID, { items: [{ description: 'A', quantity: 1, unit_price: 1 }] }, 'u1')).toBeNull();
    expect(wrote()).toBe(false);
  });

  it('getSalesOrder returns each line\'s vatType and taxAmount and the order\'s amountsAre (null on a legacy line)', async () => {
    world.head = { amounts_are: 'inclusive' };
    world.stored = [item({ vat_type: 'exempt', tax_amount: '0', tax_rate: '0' }), item({ id: 'it-2', line_number: 2 })];
    const order = (await getSalesOrder(COMPANY_ID, ORDER_ID))!;
    expect(order.amountsAre).toBe('inclusive');
    expect(order.items!.map((i) => [i.vatType, i.taxAmount])).toEqual([['exempt', 0], [null, null]]);
  });
});

describe('updateSalesOrder: a header field the body leaves out is kept (review round 2, M1)', () => {
  beforeEach(() => {
    world.head = { delivery_date: '2026-12-01', reference: 'PO-7', notes: 'Deliver Monday', internal_notes: 'Call first', subtotal: '100', tax_amount: '15', total_amount: '115', amounts_are: 'exclusive' };
    world.stored = [item({ vat_type: 'standard', tax_amount: '15' })];
  });
  const items = [{ description: 'Widget', quantity: 1, unit_price: 100 }];

  it('omitted (undefined) keeps the stored delivery date, reference, notes and internal notes', async () => {
    await updateSalesOrder(COMPANY_ID, ORDER_ID, { items }, 'u1');
    const h = updatedHeader();
    expect([h.delivery_date, h.reference, h.notes, h.internal_notes, h.customer_id, h.order_date])
      .toEqual(['2026-12-01', 'PO-7', 'Deliver Monday', 'Call first', CUSTOMER_ID, '2026-11-11']);
  });

  it('an explicit null or empty string clears it', async () => {
    await updateSalesOrder(COMPANY_ID, ORDER_ID, { items, delivery_date: '', reference: null as never, notes: '', internal_notes: null as never }, 'u1');
    const h = updatedHeader();
    expect([h.delivery_date, h.reference, h.notes, h.internal_notes]).toEqual([null, null, null, null]);
  });

  it('a value sent replaces it', async () => {
    await updateSalesOrder(COMPANY_ID, ORDER_ID, { items, internal_notes: 'Call after 10' }, 'u1');
    expect(updatedHeader().internal_notes).toBe('Call after 10');
  });
});

describe('updateSalesOrder: a typeless new line beside a stored exempt line (review round 3, M1)', () => {
  it('is refused (unmatchedVatProblem, 400) before any write: the case the order modal holds when the customer default is unknown', async () => {
    world.head = { subtotal: '130', tax_amount: '15', total_amount: '145', amounts_are: 'exclusive' };
    world.stored = [item({ vat_type: 'standard', tax_amount: '15' }),
      item({ id: 'it-2', line_number: 2, description: 'Rent', unit_price: '30', line_total: '30', tax_rate: '0', vat_type: 'exempt', tax_amount: '0' })];
    await expect(update([
      { id: 'it-1', description: 'Widget', quantity: 1, unit_price: 100, vat_type: 'standard' },
      { id: 'it-2', description: 'Rent', quantity: 1, unit_price: 30, vat_type: 'exempt' },
      { description: 'Extra', quantity: 1, unit_price: 5 },
    ])).rejects.toThrow(/items\[2\]: this sales order has zero-rated or exempt lines/);
    expect(wrote()).toBe(false);
  });
});
