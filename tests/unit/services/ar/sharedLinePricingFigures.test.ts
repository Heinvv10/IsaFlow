/**
 * The figures customer invoices, quotes and sales orders price to, pinned to the cent: a table of (quantity, price,
 * discount, mode, type) through the shared pricer (invoiceLineVatPricing.priceInvoiceVat), the pages' totals, the quote
 * and sales-order pricing and the "Amounts are" switch. These documents round the quantity and the unit price to their
 * 2-decimal columns BEFORE multiplying (1 000 x 1.005 = 1 010.00). A recurring template's line saved with more decimals is
 * billed at its own amount (recurringLineKey.billedLine), which must never move one of these.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/neon', () => ({
  sql: vi.fn(async (strings: TemplateStringsArray) => (strings.join('?').includes('FROM companies co')
    ? [{ vat_period: 'bi-monthly', vat_system_type: 'invoice', customer_vat: null }] : [])),
}));
vi.mock('@/modules/accounting/services/ar/invoiceLineCodingGuard', () => ({ assertLineAccountIds: vi.fn() }));

import { formTotals } from '@/components/accounting/customer-invoices/formVat';
import { switchTaxMode } from '@/components/accounting/customer-invoices/taxModeSwitch';
import { heldVatLines } from '@/components/accounting/vat-lines/vatLinesForm';
import { priceInvoiceVat } from '@/modules/accounting/services/ar/invoiceLineVatPricing';
import type { DocumentLineVatType } from '@/modules/accounting/services/ar/invoiceLineVatTypes';
import { priceQuoteLines } from '@/modules/accounting/services/ar/quoteLineTax';
import { priceSalesOrderItems } from '@/modules/accounting/services/ar/salesOrderLineVat';

const DATE = '2026-12-01';
type Mode = 'exclusive' | 'inclusive';
type Case = [qty: number, price: number, discount: number, type: DocumentLineVatType, mode: Mode, stored: [number, number], figures: [number, number, number]];

// [quantity, unit price, discount %, type, mode, [quantity, price as stored], [net, VAT, total]]
const CASES: Case[] = [
  [1000, 1.005, 0, 'standard', 'exclusive', [1000, 1.01], [1010, 151.5, 1161.5]],
  [1000, 1.004, 0, 'standard', 'exclusive', [1000, 1], [1000, 150, 1150]],
  [1000, 0.005, 0, 'standard', 'exclusive', [1000, 0.01], [10, 1.5, 11.5]],
  [1000, 1.005, 0, 'standard', 'inclusive', [1000, 1.01], [878.26, 131.74, 1010]],
  [1000, 1.1546, 0, 'standard', 'inclusive', [1000, 1.15], [1000, 150, 1150]],
  [1.255, 1000, 0, 'standard', 'exclusive', [1.26, 1000], [1260, 189, 1449]],
  [0.125, 80.3333, 0, 'standard', 'inclusive', [0.13, 80.33], [9.08, 1.36, 10.44]],
  [3, 33.333, 0, 'zero_rated', 'exclusive', [3, 33.33], [99.99, 0, 99.99]],
  [3, 33.335, 0, 'exempt', 'inclusive', [3, 33.34], [100.02, 0, 100.02]],
  [1, 14.29, 0, 'standard', 'exclusive', [1, 14.29], [14.29, 2.14, 16.43]],
  [3, 10, 0, 'standard', 'inclusive', [3, 10], [26.09, 3.91, 30]],
  [7, 33.33, 5, 'standard', 'exclusive', [7, 33.33], [221.64, 33.25, 254.89]],
  [1000, 1.005, 12.5, 'standard', 'exclusive', [1000, 1.01], [883.75, 132.56, 1016.31]],
  [2.345, 9.995, 7.25, 'standard', 'inclusive', [2.35, 10], [18.96, 2.84, 21.8]],
];

describe('the shared per-line pricing', () => {
  it.each(CASES)('%d x %d less %d%%, %s, %s', (quantity, unitPrice, discount, type, mode, stored, figures) => {
    const p = priceInvoiceVat([{ quantity, unitPrice, discount }], { typed: true, types: [type] }, DATE, mode);
    expect([[p.lines[0]!.qty, p.lines[0]!.price], [p.header.subtotal, p.header.tax, p.header.total]]).toEqual([stored, figures]);
    const t = formTotals([{ quantity, unitPrice, discount }], [type], mode, DATE);
    expect([t.subtotal, t.tax, t.total]).toEqual(figures);
  });

  it.each(CASES.filter((c) => c[2] === 0))('a quote and a sales order: %d x %d (%d), %s, %s', async (quantity, unitPrice, _d, vatType, amountsAre, stored, figures) => {
    const quote = await priceQuoteLines('co', { clientId: 'c1', quoteDate: DATE, amountsAre, lines: [{ description: 'Line', quantity, unitPrice, vatType }] });
    const order = await priceSalesOrderItems('co', { customerId: 'c1', orderDate: DATE, amountsAre,
      items: [{ description: 'Line', quantity, unit_price: unitPrice, vat_type: vatType }] as Parameters<typeof priceSalesOrderItems>[1]['items'] });
    for (const p of [quote, order]) {
      expect([[p.lines[0]!.qty, p.lines[0]!.price], [p.header.subtotal, p.header.tax, p.header.total]]).toEqual([stored, figures]);
    }
  });
});

describe('the shared form rules', () => {
  const to = (quantity: number, unitPrice: number, from: Mode, target: Mode) =>
    switchTaxMode([{ description: 'L', quantity, unitPrice }], { from, to: target, date: DATE, registered: true, types: ['standard'] });
  it('the "Amounts are" switch converts the unit price to the cent, and refuses where that would move the line', () => {
    expect(to(3, 10, 'exclusive', 'inclusive')).toEqual({ mode: 'inclusive', lines: [{ description: 'L', quantity: 3, unitPrice: 11.5 }] });
    expect(to(1, 14.29, 'exclusive', 'inclusive')).toEqual({ mode: 'inclusive', lines: [{ description: 'L', quantity: 1, unitPrice: 16.43 }] });
    expect(to(1000, 0.03, 'exclusive', 'inclusive')).toHaveProperty('problem');
  });
  it('a line priced under a cent holds a quote or an order, whatever its quantity', () => {
    const line = { key: 'a', description: 'L', quantity: 1000, unitPrice: 0.004 };
    expect(heldVatLines([line], 'exclusive', ['standard'], DATE, 'quote')).toEqual({ problem: '"L" comes to under a cent - enter a higher price' });
  });
});
