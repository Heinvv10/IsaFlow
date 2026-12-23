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
  blankTemplateLine, followsUnknownDefault, keptFigures, loadedTemplate, templateFormLines, templateLinesBody, untouched, type TemplateFormLine,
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

  it('No VAT: untyped lines, exclusive, noVat and the header taxRate 0 (what a build from before per-line VAT reads as no VAT)', () => {
    expect(body([line('Fee', 3, 10)], 'none')).toEqual({ amountsAre: 'exclusive', noVat: true, taxRate: 0, lineItems: [{ description: 'Fee', quantity: 3, unitPrice: 10, lineNo: 1 }] });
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
  const legacyRow = { amountsAre: null, taxRate: 14, subtotal: 1000, taxAmount: 140, totalAmount: 1140, lineItems: [{ description: 'Retainer', quantity: 1, unitPrice: 1000 }] };
  const typedRow = { amountsAre: 'exclusive', taxRate: 14, subtotal: 100, taxAmount: 14, totalAmount: 114,
    lineItems: [{ description: 'Old', quantity: 1, unitPrice: 100, vatType: 'standard', amount: 100, taxAmount: 14, taxRate: 14 }] };
  const noVatRow = { amountsAre: 'exclusive', taxRate: 0, subtotal: 30, taxAmount: 0, totalAmount: 30, lineItems: [{ description: 'Fee', quantity: 3, unitPrice: 10 }] };
  const edit = (row: Record<string, unknown>, change: (l: TemplateFormLine[]) => TemplateFormLine[] = (l) => l, mode?: TaxMode) => {
    const loaded = loadedTemplate(row);
    return body(change(loaded.lines), mode ?? loaded.mode, { loaded });
  };

  it('a LEGACY template (amountsAre null) stays legacy whatever its line JSON holds: a stray vatType is ignored, the untouched save is kept', () => {
    const stray = { ...legacyRow, subtotal: 100, taxAmount: 14, totalAmount: 114, lineItems: [{ description: 'Fee', quantity: 1, unitPrice: 100, vatType: 'exempt' }] };
    const loaded = loadedTemplate(stray);
    expect(loaded.lines[0]).toMatchObject({ vatType: 'standard', legacyType: 'standard' });
    expect(untouched(loaded.lines, 'exclusive', loaded, lineVatTypes(loaded.lines, null))).toBe(true);
    expect(edit(stray)).toEqual({ amountsAre: 'exclusive', lineItems: [{ description: 'Fee', quantity: 1, unitPrice: 100, lineNo: 1 }] });
  });

  it('loads a legacy or no-VAT line as the type its rate reads as, and a typed line with its own type and rate', () => {
    expect(templateFormLines(legacyRow)[0]).toMatchObject({ vatType: 'standard', legacyType: 'standard', stored: true });
    expect(templateFormLines({ ...legacyRow, taxRate: 0 })[0]).toMatchObject({ vatType: 'zero_rated', legacyType: 'zero_rated' });
    // A no-VAT template's line shows NO type ("Choose…"): picking any type, zero-rated included, is the change that types it.
    expect(templateFormLines(noVatRow)[0]).toMatchObject({ vatType: null, stored: true });
    expect(templateFormLines(noVatRow)[0]!.legacyType).toBeUndefined();
    expect(templateFormLines(typedRow)[0]).toMatchObject({ vatType: 'standard', storedRate: 14, stored: true });
    expect(templateFormLines(typedRow)[0]!.legacyType).toBeUndefined();
    expect(loadedTemplate(legacyRow)).toMatchObject({ untyped: true, noVat: false, mode: 'exclusive', figures: { subtotal: 1000, tax: 140, total: 1140, rate: 14 } });
    expect(loadedTemplate(noVatRow)).toMatchObject({ untyped: true, noVat: true });
    expect(loadedTemplate(typedRow)).toMatchObject({ untyped: false, noVat: false });
  });

  it('an untyped template left as loaded is sent with no types and no taxRate, whatever the mode (the server keeps it)', () => {
    const plain = [{ description: 'Retainer', quantity: 1, unitPrice: 1000, lineNo: 1 }];
    expect(edit(legacyRow)).toEqual({ amountsAre: 'exclusive', lineItems: plain });
    // The company is no longer registered: a name-only save must not re-price a 14% template to 0%.
    expect(edit(legacyRow, undefined, 'none')).toEqual({ amountsAre: 'exclusive', lineItems: plain });
    // A no-VAT template of a company now registered: a name-only save must not re-price it to 15%.
    expect(edit(noVatRow)).toEqual({ amountsAre: 'exclusive', lineItems: [{ description: 'Fee', quantity: 3, unitPrice: 10, lineNo: 1 }] });
  });

  it('any change to an untyped template sends every type (not registered: untyped, noVat and taxRate 0)', () => {
    expect(edit(legacyRow, (l) => [{ ...l[0]!, unitPrice: 900 }]).lineItems[0]!.vatType).toBe('standard');
    expect(edit(legacyRow, (l) => [{ ...l[0]!, vatType: 'exempt' }]).lineItems[0]!.vatType).toBe('exempt');
    expect(edit(legacyRow, undefined, 'inclusive').lineItems[0]!.vatType).toBe('standard');
    expect(edit(legacyRow, (l) => [...l, line('More', 1, 5, 'standard')]).lineItems.map((x) => x.vatType)).toEqual(['standard', 'standard']);
    // Not registered (as read when the page loaded): noVat (the server refuses it for a company registered since) and
    // taxRate 0, so a build from before per-line VAT (a switch-over, a rollback) prices it at 0%, not its default 15%.
    const changedNone = edit(legacyRow, (l) => [{ ...l[0]!, unitPrice: 900 }], 'none');
    expect(changedNone).toMatchObject({ noVat: true, taxRate: 0 });
    expect(changedNone.lineItems[0]!.vatType).toBeUndefined();
    // A kept save sends neither (its lines are sent as loaded, never re-priced).
    expect('taxRate' in edit(legacyRow, undefined, 'none') || 'noVat' in edit(legacyRow, undefined, 'none')).toBe(false);
  });

  it('a TYPED template is sent with its types; left as loaded while not registered, with its stored types and mode', () => {
    expect(edit(typedRow).lineItems[0]!.vatType).toBe('standard');
    const incl = { ...typedRow, amountsAre: 'inclusive' };
    expect(edit(incl, undefined, 'none')).toEqual({ amountsAre: 'inclusive', lineItems: [{ description: 'Old', quantity: 1, unitPrice: 100, lineNo: 1, vatType: 'standard' }] });
  });

  it('the page reads "unchanged" as the server does: a description edit or a reorder keeps the template', () => {
    // Legacy: sent with no types (legacyLinesUnchanged keeps it, untyped, at its 14%), the new description and order.
    expect(edit(legacyRow, (l) => [{ ...l[0]!, description: '  RETAINER ' }])).toEqual({ amountsAre: 'exclusive', lineItems: [{ description: '  RETAINER ', quantity: 1, unitPrice: 1000, lineNo: 1 }] });
    const twoLegacy = { ...legacyRow, lineItems: [{ description: 'A', quantity: 1, unitPrice: 600 }, { description: 'B', quantity: 1, unitPrice: 400 }] };
    expect(edit(twoLegacy, (l) => [l[1]!, l[0]!]).lineItems.map((x) => [x.description, x.vatType])).toEqual([['B', undefined], ['A', undefined]]);
    // Typed 14% at a 15% date: still the kept figures (the server keeps them), not the re-priced ones.
    const kept = (row: Record<string, unknown>, change: (l: TemplateFormLine[]) => TemplateFormLine[]) => {
      const loaded = loadedTemplate(row);
      const lines = change(loaded.lines);
      return keptFigures({ loaded, lines, mode: 'exclusive', types: lineVatTypes(lines, null), date: DATE });
    };
    expect(kept(typedRow, (l) => [{ ...l[0]!, description: 'OLD' }])?.figures.total).toBe(114);
    expect(kept(legacyRow, (l) => [{ ...l[0]!, description: 'retainer ' }])?.figures.total).toBe(1140);
    // Another description changes no amount: kept too. A price does.
    expect(kept(typedRow, (l) => [{ ...l[0]!, description: 'Older' }])?.figures.total).toBe(114);
    expect(edit(legacyRow, (l) => [{ ...l[0]!, description: 'Retainer fee' }]).lineItems).toEqual([{ description: 'Retainer fee', quantity: 1, unitPrice: 1000, lineNo: 1 }]);
    expect(kept(typedRow, (l) => [{ ...l[0]!, unitPrice: 100.004 }])).toBeNull();
  });

  it('a typed template that charges VAT, of a company no longer registered, says the run will refuse it', () => {
    const loaded = loadedTemplate(typedRow);
    const kept = keptFigures({ loaded, lines: loaded.lines, mode: 'none', types: lineVatTypes(loaded.lines, null), date: DATE });
    expect(kept?.notice).toMatch(/charges VAT, but this company is no longer registered for VAT, so it will not run: edit the template and save it without VAT/);
    const exempt = loadedTemplate({ ...typedRow, lineItems: [{ ...typedRow.lineItems[0]!, vatType: 'exempt', taxAmount: 0, taxRate: 0 }], taxAmount: 0, totalAmount: 100, taxRate: 0 });
    expect(keptFigures({ loaded: exempt, lines: exempt.lines, mode: 'none', types: lineVatTypes(exempt.lines, null), date: DATE })?.notice ?? '').not.toMatch(/will not run/);
  });

  it('a no-VAT template of a company now registered: untouched it is kept (no type asked); a picked type, zero-rated too, types it', () => {
    const two = { ...noVatRow, subtotal: 50, totalAmount: 50, lineItems: [{ description: 'Fee', quantity: 3, unitPrice: 10 }, { description: 'Export', quantity: 1, unitPrice: 20 }] };
    expect(edit(two)).toEqual({ amountsAre: 'exclusive', lineItems: [{ description: 'Fee', quantity: 3, unitPrice: 10, lineNo: 1 }, { description: 'Export', quantity: 1, unitPrice: 20, lineNo: 2 }] });
    expect(edit(two, (l) => l.map((x) => ({ ...x, vatType: 'zero_rated' }))).lineItems.map((x) => x.vatType)).toEqual(['zero_rated', 'zero_rated']);
    const loaded = loadedTemplate(two);
    const one = [{ ...loaded.lines[0]!, vatType: 'zero_rated' }, loaded.lines[1]!];
    const out = templateLinesBody(one, 'exclusive', lineVatTypes(one, null), DATE, { loaded });
    expect('problem' in out && out.problem).toMatch(/VAT type/);
    // Not registered: the same template, untouched, is kept as it is.
    expect(edit(two, undefined, 'none')).toEqual({ amountsAre: 'exclusive', lineItems: [{ description: 'Fee', quantity: 3, unitPrice: 10, lineNo: 1 }, { description: 'Export', quantity: 1, unitPrice: 20, lineNo: 2 }] });
  });

  it('a kept save skips only the VAT-type holds: a registered company still cannot keep a next run date before VAT began', () => {
    const loaded = loadedTemplate(typedRow);
    const pre = (mode: TaxMode) => templateLinesBody(loaded.lines, mode, lineVatTypes(loaded.lines, null), '1990-01-01', { loaded });
    // It IS a kept save (so the refusal below is the kept path's own date hold, not the priced path's heldVatLines).
    expect(untouched(loaded.lines, 'exclusive', loaded, lineVatTypes(loaded.lines, null))).toBe(true);
    expect(pre('exclusive')).toEqual({ problem: 'The next run date is before VAT began: enter a later date' });
    expect('body' in pre('none')).toBe(true);
  });

  it('a line is compared by the type the grid SHOWS: a saved zero-rated line replaced by a new one an exempt customer types exempt is a change', () => {
    const zr = { ...typedRow, taxRate: 0, taxAmount: 0, totalAmount: 100,
      lineItems: [{ description: 'Old', quantity: 1, unitPrice: 100, vatType: 'zero_rated', amount: 100, taxAmount: 0, taxRate: 0 }] };
    const loaded = loadedTemplate(zr);
    const fresh = [{ ...blankTemplateLine(), description: 'Old', quantity: 1, unitPrice: 100 }];
    expect(untouched(fresh, 'exclusive', loaded, lineVatTypes(fresh, 'exempt'))).toBe(false);
    expect(untouched(fresh, 'exclusive', loaded, lineVatTypes(fresh, 'zero_rated'))).toBe(true);
    const out = templateLinesBody(fresh, 'exclusive', lineVatTypes(fresh, 'exempt'), DATE, { loaded });
    expect('body' in out && out.body.lineItems[0]!.vatType).toBe('exempt');
  });

  it('a saved line with no description is refused by name, never silently dropped; a new blank line is still dropped', () => {
    const blankSaved = { ...legacyRow, lineItems: [...legacyRow.lineItems, { description: '', quantity: 1, unitPrice: 0 }] };
    const loaded = loadedTemplate(blankSaved);
    expect(templateLinesBody(loaded.lines, 'exclusive', lineVatTypes(loaded.lines, null), DATE, { loaded }))
      .toEqual({ problem: 'Line 2 was saved without a description: give it one, or remove the line.' });
    expect(edit(legacyRow, (l) => [...l, blankTemplateLine()]).lineItems).toHaveLength(1);
  });

  it('an untouched template whose shown totals differ shows its STORED figures and says so; a changed one does not', () => {
    const two = { amountsAre: null, taxRate: 14, subtotal: 250, taxAmount: 35, totalAmount: 285,
      lineItems: [{ description: 'Retainer', quantity: 1, unitPrice: 200 }, { description: 'Hosting', quantity: 1, unitPrice: 50 }] };
    const at = (row: Record<string, unknown>, change: (l: TemplateFormLine[]) => TemplateFormLine[] = (l) => l, mode?: TaxMode) => {
      const loaded = loadedTemplate(row);
      const lines = change(loaded.lines);
      const m = mode ?? loaded.mode;
      return keptFigures({ loaded, lines, mode: m, types: lineVatTypes(lines, null), date: DATE });
    };
    const kept = at(two);
    expect(kept?.figures).toEqual({ subtotal: 250, tax: 35, total: 285, vatLabel: 'VAT (14%)' });
    expect(kept?.notice).toMatch(/keeps its stored figures \(total R\s?285\.00\) when saved/);
    expect(at(two, (l) => [{ ...l[0]!, unitPrice: 300 }])).toBeNull();
    expect(at(typedRow)?.figures.total).toBe(114);
    expect(at({ ...legacyRow, taxRate: 15, taxAmount: 150, totalAmount: 1150 })).toBeNull(); // shown = stored: nothing to say
    expect(at({ ...legacyRow, taxRate: 15, taxAmount: 150, totalAmount: 1150 }, undefined, 'none')?.figures.total).toBe(1150);
    expect(at(noVatRow)?.notice).toMatch(/saved without VAT.*will not run until you pick each line's VAT type/);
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
