/**
 * Per-line VAT on recurring invoice TEMPLATES (migration 1068): what create and the edit store, priced by the quote's
 * contract (quoteLineTax.priceQuoteLines, the invoice's own pricing), so the invoice each run mints is the figure the
 * form showed. Each mode as quotes and sales orders: Excluding = net price + per-line type; Including = gross price
 * unchanged, VAT backed out per line; No VAT (not registered) = untyped lines at rate 0. An edit that leaves the lines as
 * stored keeps the stored figures (typed: across a rate change; legacy: as stored, still legacy).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ registered: true, customerVat: null as string | null }));
vi.mock('@/lib/neon', () => ({
  sql: vi.fn(async (strings: TemplateStringsArray) => {
    const text = strings.join('?');
    if (text.includes('FROM companies co')) {
      return [{ vat_period: db.registered ? 'bi-monthly' : 'none', vat_system_type: db.registered ? 'invoice' : 'none', customer_vat: db.customerVat }];
    }
    return [];
  }),
}));
vi.mock('@/modules/accounting/services/ar/invoiceLineCodingGuard', () => ({ assertLineAccountIds: vi.fn() }));

import { priceRecurringLines } from '@/modules/accounting/services/ar/recurringInvoiceLineVat';
import { InvoiceLineVatRefusal, InvoiceVatNotRegisteredRefusal } from '@/modules/accounting/services/ar/invoiceLineVatTypes';
import { LineValidationError } from '@/modules/accounting/services/ar/quoteLineChecks';
import { RecurringInvoiceEditError } from '@/modules/accounting/services/ar/recurringInvoiceEdit';

const DATE = '2026-12-01';
const price = (lines: unknown, extra: Record<string, unknown> = {}) =>
  priceRecurringLines('co', { clientId: 'c1', date: DATE, lines, amountsAre: undefined, ...extra });
const figures = (p: Awaited<ReturnType<typeof price>>) => ({ subtotal: p.subtotal, tax: p.tax, total: p.total, taxRate: p.taxRate, amountsAre: p.amountsAre });

beforeEach(() => { db.registered = true; db.customerVat = null; });

describe('create: each mode', () => {
  it('Excluding: typed net prices, a type per line, header = the lines, rate = the highest line rate', async () => {
    const p = await price([
      { description: 'Shoot', quantity: 2, unitPrice: 100, vatType: 'standard' },
      { description: 'Export', quantity: 1, unitPrice: 50, vatType: 'zero_rated' },
      { description: 'Rent', quantity: 1, unitPrice: 30, vatType: 'exempt' },
    ], { amountsAre: 'exclusive' });
    expect(p.kept).toBe(false);
    expect(figures(p)).toEqual({ subtotal: 280, tax: 30, total: 310, taxRate: 15, amountsAre: 'exclusive' });
    expect(p.lineItems).toEqual([
      { description: 'Shoot', quantity: 2, unitPrice: 100, vatType: 'standard', amount: 200, taxAmount: 30, taxRate: 15 },
      { description: 'Export', quantity: 1, unitPrice: 50, vatType: 'zero_rated', amount: 50, taxAmount: 0, taxRate: 0 },
      { description: 'Rent', quantity: 1, unitPrice: 30, vatType: 'exempt', amount: 30, taxAmount: 0, taxRate: 0 },
    ]);
  });

  it('Including: the gross price is stored unchanged and the VAT backed out per line (1 x R10 = R10.00, 3 x R10 = R30.00)', async () => {
    const one = await price([{ description: 'Day', quantity: 1, unitPrice: 10, vatType: 'standard' }], { amountsAre: 'inclusive' });
    expect(figures(one)).toEqual({ subtotal: 8.7, tax: 1.3, total: 10, taxRate: 15, amountsAre: 'inclusive' });
    const three = await price([{ description: 'Day', quantity: 3, unitPrice: 10, vatType: 'standard' }], { amountsAre: 'inclusive' });
    expect(figures(three)).toEqual({ subtotal: 26.09, tax: 3.91, total: 30, taxRate: 15, amountsAre: 'inclusive' });
    expect(three.lineItems).toEqual([{ description: 'Day', quantity: 3, unitPrice: 10, vatType: 'standard', amount: 26.09, taxAmount: 3.91, taxRate: 15 }]);
  });

  it('No VAT (company not registered): untyped lines, rate 0, exclusive; a standard line is refused', async () => {
    db.registered = false;
    const p = await price([{ description: 'Fee', quantity: 3, unitPrice: 10 }], { taxRate: 0 });
    expect(figures(p)).toEqual({ subtotal: 30, tax: 0, total: 30, taxRate: 0, amountsAre: 'exclusive' });
    expect(p.lineItems).toEqual([{ description: 'Fee', quantity: 3, unitPrice: 10 }]);
    await expect(price([{ description: 'Fee', quantity: 1, unitPrice: 10, vatType: 'standard' }])).rejects.toBeInstanceOf(InvoiceVatNotRegisteredRefusal);
    await expect(price([{ description: 'Fee', quantity: 1, unitPrice: 10 }], { taxRate: 15 })).rejects.toBeInstanceOf(InvoiceVatNotRegisteredRefusal);
  });

  it('the legacy header taxRate (the old shape) types the lines: the standard rate -> standard, 0 -> zero_rated', async () => {
    const std = await price([{ description: 'Fee', quantity: 1, unitPrice: 1000 }], { taxRate: 15 });
    expect(figures(std)).toEqual({ subtotal: 1000, tax: 150, total: 1150, taxRate: 15, amountsAre: 'exclusive' });
    expect(std.lineItems[0]).toMatchObject({ vatType: 'standard' });
    const zero = await price([{ description: 'Fee', quantity: 1, unitPrice: 1000 }], { taxRate: 0 });
    expect(zero.lineItems[0]).toMatchObject({ vatType: 'zero_rated', taxAmount: 0 });
  });

  it.each([[14], [7.55]])('refuses a legacy taxRate %j that is neither the standard rate nor 0 (INVOICE_LINE_VAT_REFUSED)', async (taxRate) => {
    await expect(price([{ description: 'Fee', quantity: 1, unitPrice: 1000 }], { taxRate })).rejects.toBeInstanceOf(InvoiceLineVatRefusal);
  });

  it('refuses a taxRate with more than 2 decimals or out of range, and a taxRate beside a vatType', async () => {
    await expect(price([{ description: 'Fee', quantity: 1, unitPrice: 1 }], { taxRate: 7.555 })).rejects.toBeInstanceOf(RecurringInvoiceEditError);
    await expect(price([{ description: 'Fee', quantity: 1, unitPrice: 1 }], { taxRate: 150 })).rejects.toBeInstanceOf(RecurringInvoiceEditError);
    await expect(price([{ description: 'Fee', quantity: 1, unitPrice: 1, vatType: 'standard' }], { taxRate: 15 })).rejects.toBeInstanceOf(InvoiceLineVatRefusal);
  });

  it('a line with no type takes the customer default (an exempt customer bills exempt), else standard', async () => {
    db.customerVat = 'exempt';
    expect((await price([{ description: 'Fee', quantity: 1, unitPrice: 100 }])).lineItems[0]).toMatchObject({ vatType: 'exempt', taxAmount: 0 });
    db.customerVat = null;
    expect((await price([{ description: 'Fee', quantity: 1, unitPrice: 100 }])).lineItems[0]).toMatchObject({ vatType: 'standard', taxAmount: 15 });
  });

  it('refuses no lines, a bad line (named by its number) and a bad mode, before anything is priced', async () => {
    await expect(price([])).rejects.toBeInstanceOf(LineValidationError);
    await expect(price(undefined)).rejects.toBeInstanceOf(LineValidationError);
    await expect(price([{ description: 'a', quantity: 1, unitPrice: 1 }, { description: 'b', quantity: 0, unitPrice: 1 }])).rejects.toThrow('Line 2: quantity must be positive');
    await expect(price([{ description: '', quantity: 1, unitPrice: 1 }])).rejects.toThrow('Line 1: description is required');
    await expect(price([{ description: 'a', quantity: 1, unitPrice: 1 }], { amountsAre: 'gross' })).rejects.toBeInstanceOf(LineValidationError);
    await expect(price([{ description: 'a', quantity: 1, unitPrice: 1, vatType: 'reverse_charge' }])).rejects.toBeInstanceOf(InvoiceLineVatRefusal);
  });

  it('a PRICED line takes the glAccountId string sent (the old shape carried it), and nothing else of the request', async () => {
    const p = await price([{ description: 'Fee', quantity: 1, unitPrice: 10, vatType: 'standard', glAccountId: 'acc-1', junk: 'x' }]);
    expect(p.lineItems[0]).toEqual({ description: 'Fee', quantity: 1, unitPrice: 10, vatType: 'standard', amount: 10, taxAmount: 1.5, taxRate: 15, glAccountId: 'acc-1' });
  });
});

describe('noVat: the form priced with no VAT (it read the company as not registered)', () => {
  it('a company registered now is refused, never typed from the stale read', async () => {
    const err = await price([{ description: 'Fee', quantity: 1, unitPrice: 10 }], { noVat: true }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(InvoiceLineVatRefusal);
    expect((err as Error).message).toMatch(/now registered for VAT: reload the page and pick each line's VAT type/);
  });
  it.each([['true'], [1], [{}]])('a noVat that is not true or false (%j) is refused', async (noVat) => {
    await expect(price([{ description: 'Fee', quantity: 1, unitPrice: 10 }], { noVat })).rejects.toBeInstanceOf(RecurringInvoiceEditError);
  });
  it('noVat with taxRate 0 (what the page sends) is judged as noVat: no VAT, or refused once registered; another rate or a vatType is refused', async () => {
    await expect(price([{ description: 'Fee', quantity: 1, unitPrice: 10 }], { noVat: true, taxRate: 0 })).rejects.toBeInstanceOf(InvoiceLineVatRefusal);
    db.registered = false; // still not registered: untyped, no VAT, with taxRate 0 or without it
    for (const extra of [{}, { taxRate: 0 }]) {
      expect(await price([{ description: 'Fee', quantity: 3, unitPrice: 10 }], { noVat: true, ...extra })).toMatchObject({ kept: false, tax: 0, total: 30, taxRate: 0, amountsAre: 'exclusive', lineItems: [{ description: 'Fee', quantity: 3, unitPrice: 10 }] });
    }
    await expect(price([{ description: 'Fee', quantity: 1, unitPrice: 10 }], { noVat: true, taxRate: 15 })).rejects.toThrow(/cannot be sent with a taxRate other than 0/);
    await expect(price([{ description: 'Fee', quantity: 1, unitPrice: 10, vatType: 'exempt' }], { noVat: true })).rejects.toBeInstanceOf(RecurringInvoiceEditError);
    expect((await price([{ description: 'Fee', quantity: 1, unitPrice: 10 }], { noVat: false })).tax).toBe(0);
  });
  it('the API shape with a header taxRate and no noVat is unchanged (0 types the lines zero-rated)', async () => {
    expect((await price([{ description: 'Fee', quantity: 1, unitPrice: 10 }], { taxRate: 0 })).lineItems[0]).toMatchObject({ vatType: 'zero_rated' });
  });
});

describe('edit: an unchanged edit keeps the stored figures', () => {
  // Priced at 14% (2018) and stored; the edit is dated in 15%.
  const typed = {
    amounts_are: 'exclusive', subtotal: 100, tax_amount: 14, total_amount: 114, tax_rate: 14,
    line_items: [{ description: 'Old rate', quantity: 1, unitPrice: 100, vatType: 'standard', amount: 100, taxAmount: 14, taxRate: 14 }],
  };
  const legacy = {
    amounts_are: null, subtotal: 1000, tax_amount: 140, total_amount: 1140, tax_rate: 14,
    line_items: [{ description: 'Retainer', quantity: 1, unitPrice: 1000 }],
  };

  it('a TYPED template resent unchanged keeps its 14% figures at a 15% date', async () => {
    const p = await price([{ description: 'Old rate', quantity: 1, unitPrice: 100, vatType: 'standard' }], { stored: typed, amountsAre: 'exclusive' });
    expect(p.kept).toBe(true);
    expect(figures(p)).toEqual({ subtotal: 100, tax: 14, total: 114, taxRate: 14, amountsAre: 'exclusive' });
    expect(p.lineItems).toEqual(typed.line_items);
  });

  it('a TYPED template whose type or mode changed is re-priced at the date', async () => {
    const exempt = await price([{ description: 'Old rate', quantity: 1, unitPrice: 100, vatType: 'exempt' }], { stored: typed, amountsAre: 'exclusive' });
    expect(exempt.kept).toBe(false);
    expect(figures(exempt)).toEqual({ subtotal: 100, tax: 0, total: 100, taxRate: 0, amountsAre: 'exclusive' });
    const incl = await price([{ description: 'Old rate', quantity: 1, unitPrice: 100, vatType: 'standard' }], { stored: typed, amountsAre: 'inclusive' });
    expect(incl.kept).toBe(false);
    expect(figures(incl)).toEqual({ subtotal: 86.96, tax: 13.04, total: 100, taxRate: 15, amountsAre: 'inclusive' });
  });

  it('a LEGACY template resent with no type keeps its lines, header and rate as stored, and stays legacy', async () => {
    const p = await price([{ description: 'Retainer', quantity: 1, unitPrice: 1000 }], { stored: legacy });
    expect(p.kept).toBe(true);
    expect(figures(p)).toEqual({ subtotal: 1000, tax: 140, total: 1140, taxRate: 14, amountsAre: null });
    expect(p.lineItems).toEqual(legacy.line_items);
    expect(p.keptPlan).toBeNull(); // nothing at all changed: no write is planned
  });

  it('a LEGACY template with a stray vatType in its line JSON, renamed only: kept at its 14%, the stored line untouched', async () => {
    const stray = { ...legacy, subtotal: 100, tax_amount: 14, total_amount: 114, line_items: [{ description: 'Fee', quantity: 1, unitPrice: 100, vatType: 'exempt' }] };
    expect(await price([{ description: 'Fee', quantity: 1, unitPrice: 100 }], { stored: stray }))
      .toEqual({ kept: true, keptPlan: null, reworded: false, lineItems: stray.line_items, subtotal: 100, tax: 14, total: 114, taxRate: 14, amountsAre: null });
  });

  it('a LEGACY template whose lines changed is typed (a 14% line becomes standard at the date\'s 15%)', async () => {
    const p = await price([{ description: 'Retainer', quantity: 2, unitPrice: 500 }], { stored: legacy });
    expect(p.kept).toBe(false);
    expect(figures(p)).toEqual({ subtotal: 1000, tax: 150, total: 1150, taxRate: 15, amountsAre: 'exclusive' });
    expect(p.lineItems[0]).toMatchObject({ vatType: 'standard' });
  });

  it('a LEGACY 0% line changed in place keeps its zero rating (never guessed standard)', async () => {
    const zero = { ...legacy, tax_rate: 0, tax_amount: 0, total_amount: 1000 };
    const p = await price([{ description: 'Retainer', quantity: 2, unitPrice: 600 }], { stored: zero });
    expect(figures(p)).toEqual({ subtotal: 1200, tax: 0, total: 1200, taxRate: 0, amountsAre: 'exclusive' });
    expect(p.lineItems[0]).toMatchObject({ vatType: 'zero_rated' });
  });

  it('a LEGACY template resent Including is re-priced, never kept', async () => {
    const p = await price([{ description: 'Retainer', quantity: 1, unitPrice: 1000, vatType: 'standard' }], { stored: legacy, amountsAre: 'inclusive' });
    expect(p.kept).toBe(false);
    expect(figures(p)).toMatchObject({ total: 1000, amountsAre: 'inclusive' });
  });

  it('a kept edit still writes the descriptions as sent (case, spaces), with the stored figures', async () => {
    const p = await price([{ description: '  RETAINER fee ', quantity: 1, unitPrice: 1000 }],
      { stored: { ...legacy, line_items: [{ description: 'Retainer fee', quantity: 1, unitPrice: 1000, glAccountId: 'g1' }] } });
    expect(p.kept).toBe(true);
    expect(figures(p)).toEqual({ subtotal: 1000, tax: 140, total: 1140, taxRate: 14, amountsAre: null });
    expect(p.lineItems).toEqual([{ description: '  RETAINER fee ', quantity: 1, unitPrice: 1000, glAccountId: 'g1' }]);
    expect(p.keptPlan).toEqual([{ index: 0, description: '  RETAINER fee ' }]);
  });

  it('a KEPT edit (case-only description) keeps the stored glAccountId and every other stored field, ignoring the glAccountId sent', async () => {
    const stored = { ...legacy, line_items: [{ description: 'Retainer', quantity: 1, unitPrice: 1000, glAccountId: 'g1', note: 'x' }] };
    expect((await price([{ description: 'retainer', quantity: 1, unitPrice: 1000, glAccountId: 'g2' }], { stored })).lineItems).toEqual([{ description: 'retainer', quantity: 1, unitPrice: 1000, glAccountId: 'g1', note: 'x' }]);
  });

  it('a kept edit writes the lines in the order sent, each with its own stored figures', async () => {
    const two = {
      amounts_are: 'exclusive', subtotal: 300, tax_amount: 42, total_amount: 342, tax_rate: 14,
      line_items: [
        { description: 'A', quantity: 1, unitPrice: 100, vatType: 'standard', amount: 100, taxAmount: 14, taxRate: 14 },
        { description: 'B', quantity: 1, unitPrice: 200, vatType: 'standard', amount: 200, taxAmount: 28, taxRate: 14 },
      ],
    };
    const p = await price([{ description: 'b', quantity: 1, unitPrice: 200, vatType: 'standard' }, { description: 'A', quantity: 1, unitPrice: 100, vatType: 'standard' }],
      { stored: two, amountsAre: 'exclusive' });
    expect(p.kept).toBe(true);
    expect(p.lineItems).toEqual([{ ...two.line_items[1], description: 'b' }, two.line_items[0]]);
    expect(p.keptPlan).toEqual([{ index: 1, description: 'b' }, { index: 0, description: 'A' }]);
    expect(figures(p)).toEqual({ subtotal: 300, tax: 42, total: 342, taxRate: 14, amountsAre: 'exclusive' });
  });

  it.each([[true], [false]])('a NO-VAT template (amounts_are set, untyped lines) resent unchanged is kept, whatever the registration (registered: %s)', async (registered) => {
    db.registered = registered;
    const noVat = { amounts_are: 'exclusive', subtotal: 30, tax_amount: 0, total_amount: 30, tax_rate: 0, line_items: [{ description: 'Fee', quantity: 3, unitPrice: 10 }] };
    const p = await price([{ description: 'Fee', quantity: 3, unitPrice: 10 }], { stored: noVat, amountsAre: 'exclusive' });
    expect(p.kept).toBe(true);
    expect(p.keptPlan).toBeNull();
    expect(figures(p)).toEqual({ subtotal: 30, tax: 0, total: 30, taxRate: 0, amountsAre: 'exclusive' });
    expect(p.lineItems).toEqual(noVat.line_items);
  });

  it('a NO-VAT template of a company now registered: a changed line with no type is refused, never given one silently', async () => {
    const noVat = { amounts_are: 'exclusive', subtotal: 100, tax_amount: 0, total_amount: 100, tax_rate: 0, line_items: [{ description: 'Fee', quantity: 1, unitPrice: 100 }] };
    const err = await price([{ description: 'Fee', quantity: 2, unitPrice: 100 }], { stored: noVat, amountsAre: 'exclusive' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(InvoiceLineVatRefusal);
    expect((err as Error).message).toMatch(/saved without VAT.*pick each line's VAT type/);
    // Each line typed: accepted and typed as asked.
    const typedNow = await price([{ description: 'Fee', quantity: 2, unitPrice: 100, vatType: 'standard' }], { stored: noVat, amountsAre: 'exclusive' });
    expect(typedNow).toMatchObject({ kept: false, tax: 30, total: 230 });
    // A header taxRate (0 from a page that read the company as not registered, or any other) does not type them either.
    for (const taxRate of [0, 15]) {
      await expect(price([{ description: 'Fee', quantity: 2, unitPrice: 100 }], { stored: noVat, taxRate })).rejects.toBeInstanceOf(InvoiceLineVatRefusal);
    }
    // Still not registered: untyped, no VAT.
    db.registered = false;
    expect(await price([{ description: 'Fee', quantity: 2, unitPrice: 100 }], { stored: noVat, amountsAre: 'exclusive' })).toMatchObject({ tax: 0, total: 200 });
  });

  it('an exact decimal price change is a change: 1 000 x R1.00 -> R1.005 is re-priced at R1 005.00 (not kept)', async () => {
    const thousand = { amounts_are: 'exclusive', subtotal: 1000, tax_amount: 150, total_amount: 1150, tax_rate: 15,
      line_items: [{ description: 'Units', quantity: 1000, unitPrice: 1, vatType: 'standard', amount: 1000, taxAmount: 150, taxRate: 15 }] };
    const p = await price([{ description: 'Units', quantity: 1000, unitPrice: 1.005, vatType: 'standard' }], { stored: thousand, amountsAre: 'exclusive' });
    expect(p.kept).toBe(false);
    expect(figures(p)).toMatchObject({ subtotal: 1005, tax: 150.75, total: 1155.75 });
    // No rounding before the compare or the multiplication: R1.004 is another price than R1.00.
    expect(await price([{ description: 'Units', quantity: 1000, unitPrice: 1.004, vatType: 'standard' }], { stored: thousand, amountsAre: 'exclusive' }))
      .toMatchObject({ kept: false, subtotal: 1004, tax: 150.6, total: 1154.6 });
  });

  it('a LEGACY 1 000 x R1.005 template changed to R1.01 is a change, re-priced at R1 161.50 (API shape, no type)', async () => {
    const old = { amounts_are: null, subtotal: 1005, tax_amount: 150.75, total_amount: 1155.75, tax_rate: 15, line_items: [{ description: 'Units', quantity: 1000, unitPrice: 1.005 }] };
    const p = await price([{ description: 'Units', quantity: 1000, unitPrice: 1.01 }], { stored: old });
    expect(p.kept).toBe(false);
    expect(figures(p)).toEqual({ subtotal: 1010, tax: 151.5, total: 1161.5, taxRate: 15, amountsAre: 'exclusive' });
    expect(p.lineItems[0]).toMatchObject({ unitPrice: 1.01, vatType: 'standard' });
  });

  it('a LEGACY zero-rated R100 template of a registered company plus an R50 line at the header taxRate 0 saves R150, both zero-rated', async () => {
    const zero = { amounts_are: null, subtotal: 100, tax_amount: 0, total_amount: 100, tax_rate: 0, line_items: [{ description: 'Fee', quantity: 1, unitPrice: 100 }] };
    const p = await price([{ description: 'Fee', quantity: 1, unitPrice: 100 }, { description: 'Extra', quantity: 1, unitPrice: 50 }], { stored: zero, taxRate: 0 });
    expect(figures(p)).toEqual({ subtotal: 150, tax: 0, total: 150, taxRate: 0, amountsAre: 'exclusive' });
    expect(p.lineItems.map((l) => l.vatType)).toEqual(['zero_rated', 'zero_rated']);
  });

  it('noVat prices with no VAT, never keeps: a legacy 15% template of a company no longer registered', async () => {
    db.registered = false;
    const legacy15 = { amounts_are: null, subtotal: 100, tax_amount: 15, total_amount: 115, tax_rate: 15, line_items: [{ description: 'Fee', quantity: 1, unitPrice: 100 }] };
    // A name-only save sends the lines as stored, without noVat: kept at its 15%.
    const kept = await price([{ description: 'Fee', quantity: 1, unitPrice: 100 }], { stored: legacy15 });
    expect(kept.kept).toBe(true);
    expect(figures(kept)).toEqual({ subtotal: 100, tax: 15, total: 115, taxRate: 15, amountsAre: null });
    // The line replaced by an identical new one, priced with no VAT on the page (noVat): re-priced with no VAT.
    const repriced = await price([{ description: 'Fee', quantity: 1, unitPrice: 100 }], { stored: legacy15, noVat: true });
    expect(repriced.kept).toBe(false);
    expect(figures(repriced)).toEqual({ subtotal: 100, tax: 0, total: 100, taxRate: 0, amountsAre: 'exclusive' });
  });
});

describe('a price or quantity that is not a number is refused, never read as 0', () => {
  it.each([[null], [''], ['  '], [true], [undefined]])('unit price %j', async (unitPrice) => {
    await expect(price([{ description: 'A', quantity: 1, unitPrice: 100 }, { description: 'B', quantity: 1, unitPrice }]))
      .rejects.toThrow(/^Line 2: unit price (is required|must be a number|is not a valid number)/);
  });
  it.each([[null], [''], [true]])('quantity %j', async (quantity) => {
    await expect(price([{ description: 'A', quantity, unitPrice: 100 }])).rejects.toThrow(/^Line 1: quantity/);
  });
  it('a numeric string is a number', async () => {
    expect((await price([{ description: 'A', quantity: '2', unitPrice: '10.50', vatType: 'standard' }])).subtotal).toBe(21);
  });
});
