/**
 * The recurring invoice pages' per-line VAT body (recurringFormVat, migration 1068), per mode, and SHOWN = MINTED: the
 * totals the grid shows (formVat.formTotals) are the figures the run mints at that date (invoiceLineVatPricing.
 * priceInvoiceVat, the server's own pricing) for the same lines, types and mode.
 */
import { describe, expect, it } from 'vitest';
import { formTotals, lineVatTypes, type LineVatTypeOrNone } from '@/components/accounting/customer-invoices/formVat';
import { priceInvoiceVat } from '@/modules/accounting/services/ar/invoiceLineVatPricing';
import type { TaxMode } from '@/components/accounting/customer-invoices/taxMode';
import type { DocumentLineVatType } from '@/modules/accounting/services/ar/invoiceLineVatTypes';
import {
  blankTemplateLine, followsUnknownDefault, keptFiguresNotice, templateFormLines, templateLinesBody, type TemplateFormLine,
} from '@/components/accounting/recurringInvoices/recurringFormVat';

const DATE = '2026-12-01';
const line = (description: string, quantity: number, unitPrice: number, vatType?: string): TemplateFormLine =>
  ({ ...blankTemplateLine(), description, quantity, unitPrice, ...(vatType ? { vatType } : {}) });
const body = (lines: TemplateFormLine[], mode: TaxMode, opts: Parameters<typeof templateLinesBody>[4] = {}) => {
  const out = templateLinesBody(lines, mode, lineVatTypes(lines, null), DATE, opts);
  if ('problem' in out) throw new Error(out.problem);
  return out.body;
};

describe('the body per mode', () => {
  it('Excluding: amountsAre exclusive, each line\'s vatType, the typed price, never a taxRate', () => {
    const b = body([line('Shoot', 2, 100, 'standard'), line('Rent', 1, 30, 'exempt')], 'exclusive');
    expect(b).toEqual({ amountsAre: 'exclusive', lineItems: [
      { description: 'Shoot', quantity: 2, unitPrice: 100, lineNo: 1, vatType: 'standard' },
      { description: 'Rent', quantity: 1, unitPrice: 30, lineNo: 2, vatType: 'exempt' },
    ] });
  });

  it('Including: the gross price unchanged, amountsAre inclusive', () => {
    expect(body([line('Day', 3, 10, 'standard')], 'inclusive')).toEqual({ amountsAre: 'inclusive', lineItems: [{ description: 'Day', quantity: 3, unitPrice: 10, lineNo: 1, vatType: 'standard' }] });
  });

  it('No VAT: untyped lines, exclusive, taxRate 0', () => {
    expect(body([line('Fee', 3, 10)], 'none')).toEqual({ amountsAre: 'exclusive', taxRate: 0, lineItems: [{ description: 'Fee', quantity: 3, unitPrice: 10, lineNo: 1 }] });
  });

  it('a line with no type of its own follows the customer default (an exempt customer\'s line is sent exempt)', () => {
    const lines = [line('Fee', 1, 10)];
    const out = templateLinesBody(lines, 'exclusive', lineVatTypes(lines, 'exempt'), DATE);
    expect('body' in out && out.body.lineItems[0]!.vatType).toBe('exempt');
  });

  it('drops a blank line, numbers the rest by their place on the form and holds an empty form', () => {
    expect(body([blankTemplateLine(), line('Fee', 1, 10, 'standard')], 'exclusive').lineItems).toEqual([{ description: 'Fee', quantity: 1, unitPrice: 10, lineNo: 2, vatType: 'standard' }]);
    expect(templateLinesBody([blankTemplateLine()], 'exclusive', ['standard'], DATE)).toEqual({ problem: 'Add at least one line item' });
    expect(templateLinesBody([line('Fee', 1, 10)], 'exclusive', ['standard'], '')).toEqual({ problem: 'Enter the next run date' });
  });

  it('holds a new line while the customer\'s VAT default is unknown; a stored line is never held', () => {
    const fresh = line('Fee', 1, 10);
    expect(templateLinesBody([fresh], 'exclusive', [null], DATE, { defaultUnknown: true })).toEqual({ problem: 'Pick a VAT type for line 1: the customer\'s VAT default could not be read.' });
    expect(followsUnknownDefault({ ...fresh, stored: true }, true)).toBe(false);
    expect(followsUnknownDefault(fresh, false)).toBe(false);
  });
});

describe('an edit', () => {
  const legacyRow = { amountsAre: null, taxRate: 14, lineItems: [{ description: 'Retainer', quantity: 1, unitPrice: 1000 }] };
  const typedRow = { amountsAre: 'exclusive', taxRate: 14, lineItems: [{ description: 'Old', quantity: 1, unitPrice: 100, vatType: 'standard', amount: 100, taxAmount: 14, taxRate: 14 }] };

  it('loads a legacy line as the type its rate reads as, and a typed line with its own type and rate', () => {
    expect(templateFormLines(legacyRow)[0]).toMatchObject({ vatType: 'standard', legacyType: 'standard', stored: true });
    expect(templateFormLines({ ...legacyRow, taxRate: 0 })[0]).toMatchObject({ vatType: 'zero_rated', legacyType: 'zero_rated' });
    expect(templateFormLines(typedRow)[0]).toMatchObject({ vatType: 'standard', storedRate: 14, stored: true });
    expect(templateFormLines(typedRow)[0]!.legacyType).toBeUndefined();
  });

  it('a LEGACY template left as loaded is sent with no types (the server keeps it as stored); any change sends every type', () => {
    const loaded = templateFormLines(legacyRow);
    const opts = { loaded: { lines: loaded, mode: 'exclusive' as TaxMode, legacy: true } };
    expect(body(loaded, 'exclusive', opts).lineItems).toEqual([{ description: 'Retainer', quantity: 1, unitPrice: 1000, lineNo: 1 }]);
    const changed = [{ ...loaded[0]!, unitPrice: 900 }];
    expect(body(changed, 'exclusive', opts).lineItems[0]!.vatType).toBe('standard');
    const retyped = [{ ...loaded[0]!, vatType: 'exempt' }];
    expect(body(retyped, 'exclusive', opts).lineItems[0]!.vatType).toBe('exempt');
    expect(body(loaded, 'inclusive', opts).lineItems[0]!.vatType).toBe('standard');
    expect(body([...loaded, line('More', 1, 5, 'standard')], 'exclusive', opts).lineItems.map((l) => l.vatType)).toEqual(['standard', 'standard']);
  });

  it('a TYPED template is always sent with its types', () => {
    const loaded = templateFormLines(typedRow);
    expect(body(loaded, 'exclusive', { loaded: { lines: loaded, mode: 'exclusive', legacy: false } }).lineItems[0]!.vatType).toBe('standard');
  });

  it('says the stored figures are kept when an unchanged typed template shows another rate; nothing otherwise', () => {
    const loaded = templateFormLines(typedRow);
    const notice = (lines: TemplateFormLine[], mode: TaxMode = 'exclusive') => keptFiguresNotice({ date: DATE, loaded, lines, loadedMode: 'exclusive', mode });
    expect(notice(loaded)).toMatch(/keeps its stored figures at 14% VAT/);
    expect(notice([{ ...loaded[0]!, unitPrice: 50 }])).toBeNull();
    expect(notice(loaded, 'inclusive')).toBeNull();
    expect(keptFiguresNotice({ date: DATE, loaded: templateFormLines(legacyRow), lines: templateFormLines(legacyRow), loadedMode: 'exclusive', mode: 'exclusive' })).toBeNull();
  });
});

describe('shown = minted', () => {
  const cases: [string, TemplateFormLine[], TaxMode][] = [
    ['Excluding, mixed types', [line('Shoot', 2, 100, 'standard'), line('Export', 1, 50, 'zero_rated'), line('Rent', 1, 30, 'exempt')], 'exclusive'],
    ['Including 1 x R10', [line('Day', 1, 10, 'standard')], 'inclusive'],
    ['Including 3 x R10', [line('Day', 3, 10, 'standard')], 'inclusive'],
    ['Including, seven lines of 14.29', Array.from({ length: 7 }, (_, i) => line(`L${i}`, 1, 14.29, 'standard')), 'inclusive'],
    ['Excluding 3 x 1.005', [line('Odd', 3, 1.005, 'standard')], 'exclusive'],
  ];
  it.each(cases)('%s: the page\'s totals are the server\'s pricing', (_name, lines, mode) => {
    const types = lineVatTypes(lines, null) as LineVatTypeOrNone[];
    const server = priceInvoiceVat(lines, { typed: true, types: types as DocumentLineVatType[] }, DATE, mode === 'inclusive' ? 'inclusive' : 'exclusive').header;
    expect(formTotals(lines, types, mode, DATE)).toEqual({ subtotal: server.subtotal, tax: server.tax, total: server.total });
  });
  it('No VAT: the page\'s totals are the untyped pricing', () => {
    const lines = [line('Fee', 3, 10)];
    const server = priceInvoiceVat(lines, { typed: false }, DATE, 'exclusive').header;
    expect(formTotals(lines, lineVatTypes(lines, null), 'none', DATE)).toEqual({ subtotal: server.subtotal, tax: server.tax, total: server.total });
  });
});
