/**
 * What a recurring run tells the user about a template it could not run (recurring-invoices-run, per item): the words of
 * our own refusals (an exact class allowlist), a held row's retry message, and for anything else (a driver error naming
 * columns and relations, a Node / undici system error with an UPPER_SNAKE code, a TypeError) a generic sentence: the
 * detail is logged with the request, never shown.
 */
import { describe, expect, it } from 'vitest';
import { runFailureMessage } from '@/modules/accounting/services/ar/recurringRunMessages';
import { RecurringInvoiceTemplateError } from '@/modules/accounting/services/ar/recurringInvoiceTemplate';
import { RecurringInvoiceLockTimeoutError } from '@/modules/accounting/services/ar/recurringInvoiceLock';
import { RecurringInvoiceNotRunnableError } from '@/modules/accounting/services/ar/recurringInvoiceRun';
import { InvoiceLineVatRefusal, InvoiceVatNotRegisteredRefusal } from '@/modules/accounting/services/ar/invoiceLineVatTypes';
import { InvoiceNotApprovableError } from '@/modules/accounting/services/ar/customerInvoiceApprovalService';
import { ArPostingAfterWriteError } from '@/modules/accounting/services/ar/arErrors';
import { InvoiceLineCodingRefusal } from '@/modules/accounting/services/ar/invoiceLineCoding';
import { InvoicePeriodClosedError } from '@/modules/accounting/services/ar/customerInvoiceGlPosting';
import { JournalDateRefusedError } from '@/modules/accounting/utils/journalDateWindow';
import { VatPeriodLockedError } from '@/modules/accounting/services/gl/journalVatLockGuard';
import { ClosedFiscalPeriodError, InactiveAccountError } from '@/modules/accounting/services/gl/journalEntryPostingGuards';

const GENERIC = 'could not be generated: an unexpected error (logged; ask support if it persists)';

describe('runFailureMessage', () => {
  it('shows our own typed refusals in their words', () => {
    expect(runFailureMessage(new RecurringInvoiceTemplateError('Recurring invoice r1 totals disagree'))).toBe('Recurring invoice r1 totals disagree');
    expect(runFailureMessage(new InvoiceVatNotRegisteredRefusal('no longer registered for VAT'))).toBe('no longer registered for VAT');
    expect(runFailureMessage(new RecurringInvoiceNotRunnableError('Recurring invoice is not active'))).toBe('Recurring invoice is not active');
    expect(runFailureMessage(new RecurringInvoiceLockTimeoutError('r1'))).toMatch(/retry in a moment/);
    expect(runFailureMessage(new InvoiceLineVatRefusal('line 1 cannot be capital_goods'))).toBe('line 1 cannot be capital_goods');
    expect(runFailureMessage(new InvoiceNotApprovableError('This invoice totals 0.00: nothing to approve'))).toBe('This invoice totals 0.00: nothing to approve');
    expect(runFailureMessage(new InvoiceLineCodingRefusal('Line 1: the account is inactive'))).toBe('Line 1: the account is inactive');
    expect(runFailureMessage(new ArPostingAfterWriteError('Line 1: the account is inactive', { cause: new InvoiceLineCodingRefusal('x') })))
      .toBe('Line 1: the account is inactive');
    expect(runFailureMessage(new InvoicePeriodClosedError('The period for 2026-12-22 is closed'))).toBe('The period for 2026-12-22 is closed');
    expect(runFailureMessage(new JournalDateRefusedError('the date is too far ahead'))).toMatch(/cannot be posted: the date is too far ahead/);
  });

  it('shows the posting refusals a run can meet: a filed VAT period, a closed fiscal period, a deactivated account', () => {
    const vat = new VatPeriodLockedError('2026-12-22', { id: 'lock-1', periodStart: '2026-11-01', periodEnd: '2026-12-31' });
    expect(runFailureMessage(vat)).toMatch(/^Cannot post on 2026-12-22: it falls inside the VAT period 2026-11-01 to 2026-12-31, which is locked/);
    expect(runFailureMessage(new ClosedFiscalPeriodError('closed'))).toBe('Cannot post to closed fiscal period');
    expect(runFailureMessage(new InactiveAccountError([{ code: '4000', name: 'Sales' }])))
      .toBe('Cannot post to deactivated GL account: 4000 Sales. Reactivate the account, or recode the line to an active one.');
  });

  it('a posting-after-write error that does not wrap a coding refusal is not shown', () => {
    expect(runFailureMessage(new ArPostingAfterWriteError('relation "gl_journal_lines" violates', { cause: new Error('x') }))).toBe(GENERIC);
  });

  it('a Node / undici system error with an UPPER_SNAKE code is not ours: generic', () => {
    for (const code of ['ERR_INVALID_ARG_TYPE', 'UND_ERR_CONNECT_TIMEOUT', 'ABORT_ERR', 'RECURRING_INVOICE_TEMPLATE_INVALID']) {
      expect(runFailureMessage(Object.assign(new Error(`internal detail ${code}`), { code }))).toBe(GENERIC);
    }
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
