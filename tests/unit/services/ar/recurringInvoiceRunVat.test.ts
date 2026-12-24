/**
 * What the run mints from a template (recurringInvoiceRunVat, migration 1068):
 *   - LEGACY (amounts_are NULL): the legacy arm, nothing read here;
 *   - TYPED: each line's stored type, price and mode priced at the INVOICE date by the invoice's own pricing; the stored
 *     figures must foot and agree with the lines (a rate that moved since the template was saved is charged at the
 *     invoice date's rate, logged), a partly typed template is refused;
 *   - NO VAT (untyped, amounts_are set: written for a company not registered for VAT): rate 0; refused once the company
 *     is registered (it would mint a VAT-less invoice for a VAT vendor);
 *   - a typed template of a company no longer registered: a standard line is refused, zero-rated / exempt mint untyped.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ registered: true, calls: 0 }));
const warn = vi.hoisted(() => vi.fn());
vi.mock('@/lib/neon', () => ({
  sql: vi.fn(async (strings: TemplateStringsArray) => {
    db.calls += 1;
    if (strings.join('?').includes('FROM companies co')) {
      return [{ vat_period: db.registered ? 'bi-monthly' : 'none', vat_system_type: db.registered ? 'invoice' : 'none', customer_vat: null }];
    }
    return [];
  }),
}));
vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), warn, error: vi.fn() } }));

import { recurringRunVat } from '@/modules/accounting/services/ar/recurringInvoiceRunVat';
import { RecurringInvoiceTemplateError } from '@/modules/accounting/services/ar/recurringInvoiceTemplate';
import { InvoiceLineVatRefusal, InvoiceVatNotRegisteredRefusal } from '@/modules/accounting/services/ar/invoiceLineVatTypes';

const DAY = '2026-12-22';
type L = Record<string, unknown>;
const t = (line: L) => ({ ...line, quantity: line.quantity ?? 1 });
const std = (unitPrice: number, amount: number, taxAmount: number, extra: L = {}) =>
  t({ description: 'Std', unitPrice, vatType: 'standard', amount, taxAmount, taxRate: 15, ...extra });
const template = (lines: L[], head: { subtotal: number; tax: number; total: number; mode?: string | null; rate?: number }) => ({
  id: 'ri-1', client_id: 'c1', amounts_are: head.mode === undefined ? 'exclusive' : head.mode, line_items: lines,
  subtotal: head.subtotal, tax_amount: head.tax, total_amount: head.total, tax_rate: head.rate ?? 15,
});
const run = (ri: Record<string, unknown>) => recurringRunVat('co', 'ri-1', ri, DAY);
const priced = async (ri: Record<string, unknown>) => {
  const v = await run(ri);
  if (v.kind !== 'priced') throw new Error('expected a priced template');
  return v;
};

beforeEach(() => { db.registered = true; db.calls = 0; warn.mockClear(); });

describe('recurringRunVat', () => {
  it('a LEGACY template (amounts_are NULL) is the legacy arm, nothing read', async () => {
    expect(await run(template([{ description: 'Fee', quantity: 1, unitPrice: 1000, vatType: 'exempt', taxAmount: 0 }],
      { subtotal: 1000, tax: 150, total: 1150, mode: null }))).toEqual({ kind: 'legacy' });
    expect(db.calls).toBe(0);
  });

  it('a TYPED exclusive template mints each line at its type: standard / zero-rated / exempt', async () => {
    const v = await priced(template([
      std(100, 200, 30, { quantity: 2 }),
      t({ description: 'Export', unitPrice: 50, vatType: 'zero_rated', amount: 50, taxAmount: 0, taxRate: 0 }),
      t({ description: 'Rent', unitPrice: 30, vatType: 'exempt', amount: 30, taxAmount: 0, taxRate: 0 }),
    ], { subtotal: 280, tax: 30, total: 310 }));
    expect(v.header).toEqual({ subtotal: 280, tax: 30, total: 310, taxRate: 15, amountsAre: 'exclusive' });
    expect(v.lines.map((l) => [l.vatType, l.qty, l.price, l.amount, l.taxAmount, l.taxRate])).toEqual([
      ['standard', 2, 100, 200, 30, 15], ['zero_rated', 1, 50, 50, 0, 0], ['exempt', 1, 30, 30, 0, 0],
    ]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('a TYPED inclusive template backs the VAT out per line (3 x R10 = R30.00)', async () => {
    const v = await priced(template([std(10, 26.09, 3.91, { quantity: 3 })], { subtotal: 26.09, tax: 3.91, total: 30, mode: 'inclusive' }));
    expect(v.header).toEqual({ subtotal: 26.09, tax: 3.91, total: 30, taxRate: 15, amountsAre: 'inclusive' });
    expect(v.lines[0]).toMatchObject({ price: 10, amount: 26.09, taxAmount: 3.91 });
  });

  it('refuses a partly typed template', async () => {
    await expect(run(template([std(100, 100, 15), { description: 'Old', quantity: 1, unitPrice: 10 }], { subtotal: 110, tax: 15, total: 125 })))
      .rejects.toBeInstanceOf(RecurringInvoiceTemplateError);
  });

  it.each([
    ['the header subtotal (its tax and total right)', { subtotal: 101, tax: 15, total: 115 }, [std(100, 100, 15)]],
    ['the header tax', { subtotal: 100, tax: 16, total: 116 }, [std(100, 100, 15)]],
    ['the header total', { subtotal: 100, tax: 15, total: 116 }, [std(100, 100, 15)]],
    ['a line price edited without its figures', { subtotal: 100, tax: 15, total: 115 }, [std(120, 100, 15)]],
    ['an exempt line price edited without its figures (no VAT to tell)', { subtotal: 30, tax: 0, total: 30, rate: 0 },
      [t({ description: 'Rent', unitPrice: 50, vatType: 'exempt', amount: 30, taxAmount: 0, taxRate: 0 })]],
    ['a line price edited after a rate change', { subtotal: 100, tax: 14, total: 114, rate: 14 }, [std(120, 100, 14, { taxRate: 14 })]],
    ['a line VAT edited at the same rate', { subtotal: 100, tax: 16, total: 116 }, [std(100, 100, 16)]],
    ['an inclusive line gross edited', { subtotal: 86.96, tax: 13.04, total: 100, mode: 'inclusive' }, [std(90, 86.96, 13.04)]],
  ])('refuses a typed template whose stored figures disagree: %s', async (_name, head, lines) => {
    await expect(run(template(lines, head))).rejects.toBeInstanceOf(RecurringInvoiceTemplateError);
  });

  it.each([
    ['a vatType that is not a line type', { vatType: 'reverse_charge' }],
    ['a vatType that is not text', { vatType: 7 }],
    ['a typed line with no taxAmount', { taxAmount: undefined }],
    ['a typed line with no amount', { amount: 'x' }],
  ])('refuses a typed line with %s', async (_name, over) => {
    await expect(run(template([std(100, 100, 15, over)], { subtotal: 100, tax: 15, total: 115 }))).rejects.toBeInstanceOf(RecurringInvoiceTemplateError);
  });

  it('a standard line saved at 14% mints at the invoice date\'s 15% (exclusive keeps its net), logged', async () => {
    const v = await priced(template([std(100, 100, 14, { taxRate: 14 })], { subtotal: 100, tax: 14, total: 114, rate: 14 }));
    expect(v.header).toEqual({ subtotal: 100, tax: 15, total: 115, taxRate: 15, amountsAre: 'exclusive' });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('a company no longer registered: a standard line is refused (worded for the template), exempt-only mints untyped', async () => {
    db.registered = false;
    const err = await run(template([std(100, 100, 15)], { subtotal: 100, tax: 15, total: 115 })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(InvoiceVatNotRegisteredRefusal);
    expect((err as Error).message).toMatch(/Recurring invoice ri-1 charges VAT, but this company is no longer registered/);
    const v = await priced(template([t({ description: 'Rent', unitPrice: 30, vatType: 'exempt', amount: 30, taxAmount: 0, taxRate: 0 })],
      { subtotal: 30, tax: 0, total: 30, rate: 0 }));
    expect(v.header).toEqual({ subtotal: 30, tax: 0, total: 30, taxRate: 0, amountsAre: 'exclusive' });
    expect(v.lines[0]).toMatchObject({ vatType: null, taxAmount: null, amount: 30 });
  });

  it('a NO-VAT template mints untyped at rate 0 while the company is not registered', async () => {
    db.registered = false;
    const v = await priced(template([{ description: 'Fee', quantity: 3, unitPrice: 10 }], { subtotal: 30, tax: 0, total: 30, rate: 0 }));
    expect(v.header).toEqual({ subtotal: 30, tax: 0, total: 30, taxRate: 0, amountsAre: 'exclusive' });
    expect(v.lines[0]).toMatchObject({ vatType: null, taxAmount: null, amount: 30, taxRate: 0 });
  });

  it('a NO-VAT template is refused once the company is registered for VAT', async () => {
    const err = await run(template([{ description: 'Fee', quantity: 3, unitPrice: 10 }], { subtotal: 30, tax: 0, total: 30, rate: 0 })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(InvoiceLineVatRefusal);
    expect((err as Error).message).toMatch(/now registered for VAT/);
  });

  it('a NO-VAT template whose stored figures carry VAT (an old-code edit) is refused, not minted at 0', async () => {
    db.registered = false;
    await expect(run(template([{ description: 'Fee', quantity: 1, unitPrice: 100 }], { subtotal: 100, tax: 15, total: 115 })))
      .rejects.toBeInstanceOf(RecurringInvoiceTemplateError);
  });
});
