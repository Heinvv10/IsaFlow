/**
 * What a recurring invoice template edit must be based on before anything is written (recurringInvoiceEditBasis):
 *   - the template's `version` as the page loaded it: a save from an older version is a 409 (it changed since); a body
 *     that sends lines with no version is a 409 too (a page from before the version, for every kind of template); a body
 *     with no lines and no version (a header-only API edit) is accepted;
 *   - a template whose stored lines carry VAT types cannot be saved with lines that carry no type and no amounts mode:
 *     that is an out-of-date page (one from before per-line VAT), a 409 asking to reload.
 */
import { describe, expect, it } from 'vitest';
import { assertEditBasis, RecurringInvoiceEditConflict } from '@/modules/accounting/services/ar/recurringInvoiceEditBasis';
import { RecurringInvoiceEditError } from '@/modules/accounting/services/ar/recurringInvoiceEdit';

const typed = { version: 3, amounts_are: 'inclusive', line_items: [{ description: 'A', quantity: 1, unitPrice: 115, vatType: 'standard', amount: 100, taxAmount: 15, taxRate: 15 }] };
const legacy = { version: 3, amounts_are: null, line_items: [{ description: 'A', quantity: 1, unitPrice: 100 }] };
const noVat = { version: 3, amounts_are: 'exclusive', line_items: [{ description: 'A', quantity: 1, unitPrice: 100 }] };
const conflict = (fn: () => void): RecurringInvoiceEditConflict => {
  try { fn(); } catch (e) { if (e instanceof RecurringInvoiceEditConflict) return e; throw e; }
  throw new Error('expected a conflict');
};

describe('assertEditBasis: the version the page loaded', () => {
  it('refuses a save based on an older version, with the code and the words the page shows', () => {
    const e = conflict(() => assertEditBasis({ version: 2, templateName: 'x' }, typed));
    expect(e.code).toBe('RECURRING_INVOICE_EDIT_CONFLICT');
    expect(e.message).toBe('This template changed since you opened it (it may have been saved already). Reload to see the latest version, then make your change again.');
  });
  it('accepts the current version, and a header-only body with no version (no lines)', () => {
    expect(() => assertEditBasis({ version: 3, templateName: 'x' }, typed)).not.toThrow();
    expect(() => assertEditBasis({ templateName: 'x', endDate: '2027-12-31' }, typed)).not.toThrow();
  });
  it.each([['typed', typed], ['legacy', legacy], ['no-VAT', noVat]])('refuses lines sent with no version (%s template): reload', (_k, stored) => {
    const e = conflict(() => assertEditBasis({ lineItems: [{ description: 'A', quantity: 2, unitPrice: 100, vatType: 'standard' }], amountsAre: 'exclusive' }, stored));
    expect(e.code).toBe('RECURRING_INVOICE_PAGE_OUTDATED');
    expect(e.message).toBe('This page is out of date: reload it, then make your change again.');
    expect(() => assertEditBasis({ version: 3, lineItems: [{ description: 'A', quantity: 2, unitPrice: 100, vatType: 'standard' }], amountsAre: 'exclusive' }, stored)).not.toThrow();
  });
  it.each([['3'], [3.5], [true], [-1]])('refuses a version that is not a whole number (%j)', (version) => {
    expect(() => assertEditBasis({ version }, typed)).toThrow(RecurringInvoiceEditError);
  });
});

describe('assertEditBasis: an out-of-date page', () => {
  const oldShape = { version: 3, lineItems: [{ description: 'A', quantity: 1, unitPrice: 115 }] };
  it('refuses typed stored lines resent with no type and no amounts mode', () => {
    const e = conflict(() => assertEditBasis(oldShape, typed));
    expect(e.code).toBe('RECURRING_INVOICE_PAGE_OUTDATED');
    expect(e.message).toMatch(/out of date: reload it/);
  });
  it('accepts the same lines with an amounts mode, a type on a line, or a header taxRate', () => {
    expect(() => assertEditBasis({ ...oldShape, amountsAre: 'inclusive' }, typed)).not.toThrow();
    expect(() => assertEditBasis({ version: 3, lineItems: [{ ...oldShape.lineItems[0], vatType: 'standard' }] }, typed)).not.toThrow();
    // The documented API shape names the header taxRate: an explicit rate, priced as before.
    expect(() => assertEditBasis({ ...oldShape, taxRate: 15 }, typed)).not.toThrow();
  });
  it('accepts untyped stored templates (legacy, no-VAT) and an edit with no lines', () => {
    expect(() => assertEditBasis(oldShape, legacy)).not.toThrow();
    expect(() => assertEditBasis(oldShape, noVat)).not.toThrow();
    expect(() => assertEditBasis({ templateName: 'x' }, typed)).not.toThrow();
  });
});
