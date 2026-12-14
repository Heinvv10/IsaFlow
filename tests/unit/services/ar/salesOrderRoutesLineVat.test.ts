/**
 * The sales-order routes and per-line VAT (migration 1063): create / edit answer a VAT refusal 400 with its code
 * (INVOICE_LINE_VAT_REFUSED / INVOICE_VAT_NOT_REGISTERED), as the quote routes do; the invoice action answers the
 * invoice's VAT refused as priced the same way and hands back the conversion's warnings. Every one is raised before the
 * first write (withAuth commits a 4xx).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';

vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
vi.mock('@/lib/auth', () => ({ withAuth: (fn: unknown) => fn, withWriteAccess: (fn: unknown) => fn }));
vi.mock('@/lib/auth/withCsrf', () => ({ withCsrf: (fn: unknown) => fn }));
vi.mock('@/lib/api-error-handler', () => ({ withErrorHandler: (fn: unknown) => fn }));
vi.mock('@/lib/neon', () => ({ sql: vi.fn(async () => []), withSavepoint: vi.fn(async (_n: string, fn: () => unknown) => fn()) }));
vi.mock('@/lib/apiResponse', () => ({
  apiResponse: {
    success: vi.fn((_r: unknown, data: unknown) => ({ kind: 'success', data })),
    created: vi.fn((_r: unknown, data: unknown) => ({ kind: 'created', data })),
    badRequest: vi.fn((_r: unknown, error: string, details?: unknown) => ({ kind: 'badRequest', error, details })),
    badRequestFromError: vi.fn(() => ({ kind: 'badRequest' })),
    conflict: vi.fn((_r: unknown, error: string, details?: unknown) => ({ kind: 'conflict', error, details })),
    notFound: vi.fn(() => ({ kind: 'notFound' })),
    methodNotAllowed: vi.fn(() => ({ kind: 'methodNotAllowed' })),
  },
}));
const m = vi.hoisted(() => ({ create: vi.fn(), update: vi.fn(), invoice: vi.fn() }));
vi.mock('@/modules/accounting/services/ar/salesOrderService', async (orig) => ({
  ...(await orig<typeof import('@/modules/accounting/services/ar/salesOrderService')>()),
  createSalesOrder: m.create, updateSalesOrder: m.update, convertSalesOrderToInvoice: m.invoice,
}));

import ordersHandler from '../../../../pages/api/accounting/customer-sales-orders';
import orderActionHandler from '../../../../pages/api/accounting/customer-sales-orders-action';
import { InvoiceLineVatRefusal, InvoiceVatNotRegisteredRefusal } from '@/modules/accounting/services/ar/invoiceLineVatTypes';

type Out = { kind: string; error?: string; details?: unknown };
const run = (h: unknown, method: string, body: unknown) =>
  (h as (r: NextApiRequest, s: NextApiResponse) => Promise<Out>)(
    { method, body, query: {}, companyId: 'company-1', user: { id: 'user-1' } } as unknown as NextApiRequest, {} as NextApiResponse);

const VAT = new InvoiceLineVatRefusal('items[0]: taxRate 14 is neither the VAT rate on 2026-11-11 (15%) nor 0');
const NOT_REG = new InvoiceVatNotRegisteredRefusal('items[0] is standard-rated, but this company is not registered for VAT, so its sales orders carry no VAT: leave vat_type out.');

beforeEach(() => vi.clearAllMocks());

describe('customer-sales-orders POST / PUT', () => {
  it.each([[VAT, 'INVOICE_LINE_VAT_REFUSED'], [NOT_REG, 'INVOICE_VAT_NOT_REGISTERED']])('answers %s 400 with its code', async (err, code) => {
    m.create.mockRejectedValueOnce(err);
    expect(await run(ordersHandler, 'POST', { items: [] })).toEqual({ kind: 'badRequest', error: err.message, details: { code } });
    m.update.mockRejectedValueOnce(err);
    expect(await run(ordersHandler, 'PUT', { id: 'so-1', items: [] })).toEqual({ kind: 'badRequest', error: err.message, details: { code } });
  });
});

describe('customer-sales-orders-action invoice', () => {
  it('answers the invoice\'s VAT refused as priced 400 with its code', async () => {
    m.invoice.mockRejectedValueOnce(NOT_REG);
    expect(await run(orderActionHandler, 'POST', { id: 'so-1', action: 'invoice' }))
      .toEqual({ kind: 'badRequest', error: NOT_REG.message, details: { code: 'INVOICE_VAT_NOT_REGISTERED' } });
  });

  it('hands back the conversion\'s warnings with the invoice id', async () => {
    const warnings = [{ code: 'SALES_ORDER_TOTAL_CHANGED', message: 'The invoice totals 115.00, not the order\'s 114.00', orderTotal: 114, invoiceTotal: 115, orderRatePct: 14, invoiceRatePct: 15 }];
    m.invoice.mockResolvedValueOnce({ invoiceId: 'inv-1', warnings });
    expect(await run(orderActionHandler, 'POST', { id: 'so-1', action: 'invoice' })).toEqual({ kind: 'success', data: { invoiceId: 'inv-1', warnings } });
  });
});
