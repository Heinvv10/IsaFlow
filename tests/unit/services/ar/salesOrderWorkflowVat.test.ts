/**
 * convertSalesOrderToInvoice and per-line VAT (migration 1064): a TYPED order converts to a typed invoice priced at the
 * invoice date by the invoice's own pricing (quoteInvoiceVat.sourceInvoiceVat), each line keeping its type, unit price
 * and the order's mode; on the same rate that is the order's stored figures exactly, across a rate change the conversion
 * warns (SALES_ORDER_TOTAL_CHANGED). A LEGACY order is copied as before, untyped. A partly typed order, and a typed one
 * a company no longer registered for VAT cannot invoice, are refused before the claim: nothing is written.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/saDateParser', () => ({ todayInSast: () => '2026-12-14' }));
vi.mock('@/modules/accounting/services/core/paymentTermsResolver', () => ({ dueDateForContact: vi.fn(async () => '2027-01-13') }));
vi.mock('@/modules/accounting/services/core/documentNumberRetry', () => ({
  insertWithReservedNumber: vi.fn(async (_c: string, _t: string, _s: string, _k: unknown, fn: (n: string) => unknown) => fn('INV0000001')),
}));
vi.mock('@/modules/accounting/services/gl/dimensions/dimensionDerivation', () => ({ revenueLineDefaults: vi.fn(async () => ({ cc1Id: null })) }));
vi.mock('@/lib/neon', () => ({
  sql: Object.assign(vi.fn(), { transaction: vi.fn() }),
  withTransaction: vi.fn(),
  withSavepoint: vi.fn(async (_name: string, fn: () => unknown) => fn()),
}));

import { convertSalesOrderToInvoice } from '@/modules/accounting/services/ar/salesOrderWorkflowService';
import { InvoiceLineVatRefusal, InvoiceVatNotRegisteredRefusal } from '@/modules/accounting/services/ar/invoiceLineVatTypes';
import { SalesOrderNotInvoiceableError } from '@/modules/accounting/services/ar/salesOrderWorkflowService';
import { COMPANY_ID, ORDER_ID, OTHER_COMPANY, inRequestTx, inserted, item, resetWorld, world, wrote } from './helpers/salesOrderVatWorld';

beforeEach(() => {
  resetWorld();
  world.head = { status: 'confirmed' };
});

const convert = (company = COMPANY_ID) => inRequestTx(() => convertSalesOrderToInvoice(company, ORDER_ID, 'u1'));
const invoiceHead = () => { const h = inserted('customer_invoices')[0]!; return [h.subtotal, h.tax_amount, h.total_amount, h.tax_rate, h.amounts_are]; };
const invoiceItems = () => inserted('customer_invoice_items').map((r) => [r.vat_type, r.unit_price, r.amount, r.tax_amount, r.tax_rate, r.line_position]);

describe('a TYPED order converts to a typed invoice', () => {
  it('an inclusive mixed order: each line keeps its type, unit price, net and VAT; the header the order\'s totals and mode', async () => {
    world.head = { ...world.head, subtotal: '76.09', tax_amount: '3.91', total_amount: '80', amounts_are: 'inclusive' };
    world.stored = [
      item({ quantity: '3', unit_price: '10', line_total: '26.09', vat_type: 'standard', tax_amount: '3.91' }),
      item({ id: 'it-2', line_number: 2, description: 'Rent', unit_price: '50', line_total: '50', tax_rate: '0', vat_type: 'exempt', tax_amount: '0' }),
    ];
    const out = await convert();
    expect(invoiceHead()).toEqual([76.09, 3.91, 80, 15, 'inclusive']);
    expect(invoiceItems()).toEqual([['standard', 10, 26.09, 3.91, 15, 0], ['exempt', 50, 50, 0, 0, 1]]);
    expect(out).toEqual({ invoiceId: 'inv-1', warnings: [] });
  });

  it('1 x R10 including VAT invoices at R10.00', async () => {
    world.head = { ...world.head, subtotal: '8.7', tax_amount: '1.3', total_amount: '10', amounts_are: 'inclusive' };
    world.stored = [item({ unit_price: '10', line_total: '8.7', vat_type: 'standard', tax_amount: '1.3' })];
    await convert();
    expect(invoiceHead()).toEqual([8.7, 1.3, 10, 15, 'inclusive']);
  });

  it('across a rate change: the invoice charges the rate on its own date and warns, named for the order', async () => {
    world.head = { ...world.head, order_date: '2018-03-31', subtotal: '100', tax_amount: '14', total_amount: '114', amounts_are: 'exclusive' };
    world.stored = [item({ vat_type: 'standard', tax_amount: '14', tax_rate: '14' })];
    const out = await convert();
    expect(invoiceHead()).toEqual([100, 15, 115, 15, 'exclusive']);
    expect(out.warnings).toEqual([expect.objectContaining({
      code: 'SALES_ORDER_TOTAL_CHANGED', orderTotal: 114, invoiceTotal: 115, orderRatePct: 14, invoiceRatePct: 15,
      message: expect.stringMatching(/not the order's 114\.00/),
    })]);
  });
});

describe('a LEGACY order converts as before', () => {
  it('copies the stored figures, untyped: each line its own rate and amount, the header the order\'s totals', async () => {
    world.head = { ...world.head, subtotal: '100', tax_amount: '15', total_amount: '115' };
    world.stored = [item({})];
    const out = await convert();
    expect(invoiceHead()).toEqual([100, 15, 115, 15, null]);
    expect(invoiceItems()).toEqual([[null, 100, 100, null, 15, 0]]);
    expect(out.warnings).toEqual([]);
  });
});

describe('refused before the claim: nothing is written', () => {
  it('a partly typed order', async () => {
    world.stored = [item({ vat_type: 'standard', tax_amount: '15' }), item({ id: 'it-2', line_number: 2 })];
    await expect(convert()).rejects.toThrow(InvoiceLineVatRefusal);
    expect(wrote()).toBe(false);
  });

  it('a typed standard order of a company no longer registered for VAT', async () => {
    world.vatPeriod = 'none';
    world.head = { ...world.head, subtotal: '100', tax_amount: '15', total_amount: '115', amounts_are: 'exclusive' };
    world.stored = [item({ vat_type: 'standard', tax_amount: '15' })];
    await expect(convert()).rejects.toThrow(InvoiceVatNotRegisteredRefusal);
    expect(wrote()).toBe(false);
  });

  it('another company\'s order is not found', async () => {
    world.stored = [item({ vat_type: 'standard', tax_amount: '15' })];
    await expect(convert(OTHER_COMPANY)).rejects.toThrow('Sales order not found');
    expect(wrote()).toBe(false);
  });
});

describe('an order its status refuses answers 409 before any VAT refusal (review round 1)', () => {
  it('an INVOICED typed order of a company no longer registered for VAT: SalesOrderNotInvoiceableError with the invoice id, nothing written', async () => {
    world.vatPeriod = 'none';
    world.head = { status: 'invoiced', invoice_id: 'inv-9', subtotal: '100', tax_amount: '15', total_amount: '115', amounts_are: 'exclusive' };
    world.stored = [item({ vat_type: 'standard', tax_amount: '15' })];
    const err = await convert().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SalesOrderNotInvoiceableError);
    expect(err).toMatchObject({ orderStatus: 'invoiced', existingInvoiceId: 'inv-9' });
    expect(wrote()).toBe(false);
  });

  it('a DRAFT partly typed order: 409, not the VAT 400', async () => {
    world.head = { status: 'draft' };
    world.stored = [item({ vat_type: 'standard', tax_amount: '15' }), item({ id: 'it-2', line_number: 2 })];
    await expect(convert()).rejects.toBeInstanceOf(SalesOrderNotInvoiceableError);
    expect(wrote()).toBe(false);
  });
});
