/**
 * What a recurring run tells the user about a template it could not run (recurring-invoices-run, per item): the words of
 * our own typed refusals (an UPPER_SNAKE `code`), a held row's retry message, and for anything else (a driver error naming
 * columns and relations, a TypeError) a generic sentence: the detail is logged with the request, never shown.
 */
import { describe, expect, it } from 'vitest';
import { runFailureMessage } from '@/modules/accounting/services/ar/recurringRunMessages';
import { RecurringInvoiceTemplateError } from '@/modules/accounting/services/ar/recurringInvoiceTemplate';
import { RecurringInvoiceLockTimeoutError } from '@/modules/accounting/services/ar/recurringInvoiceLock';
import { RecurringInvoiceNotRunnableError } from '@/modules/accounting/services/ar/recurringInvoiceRun';
import { InvoiceVatNotRegisteredRefusal } from '@/modules/accounting/services/ar/invoiceLineVatTypes';

const GENERIC = 'could not be generated: an unexpected error (logged; ask support if it persists)';

describe('runFailureMessage', () => {
  it('shows our own typed refusals in their words', () => {
    expect(runFailureMessage(new RecurringInvoiceTemplateError('Recurring invoice r1 totals disagree'))).toBe('Recurring invoice r1 totals disagree');
    expect(runFailureMessage(new InvoiceVatNotRegisteredRefusal('no longer registered for VAT'))).toBe('no longer registered for VAT');
    expect(runFailureMessage(new RecurringInvoiceNotRunnableError('Recurring invoice is not active'))).toBe('Recurring invoice is not active');
    expect(runFailureMessage(new RecurringInvoiceLockTimeoutError('r1'))).toMatch(/retry in a moment/);
  });

  it('never shows a driver error or an untyped error', () => {
    const driver = Object.assign(new Error('column "tax_amont" of relation "customer_invoice_items" does not exist'), { code: '42703', severity: 'ERROR' });
    expect(runFailureMessage(driver)).toBe(GENERIC);
    expect(runFailureMessage(new TypeError("Cannot read properties of undefined (reading 'id')"))).toBe(GENERIC);
    expect(runFailureMessage(Object.assign(new Error('relation "x" violates'), { code: 'P0001' }))).toBe(GENERIC);
    expect(runFailureMessage('a string')).toBe(GENERIC);
  });

  it('a raw lock wait is the neutral held-row sentence, not the driver text', () => {
    const raw = Object.assign(new Error('canceling statement due to lock timeout on relation "recurring_invoices"'), { code: '55P03' });
    expect(runFailureMessage(raw)).not.toMatch(/relation/);
  });
});
