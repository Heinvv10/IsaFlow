/**
 * What a recurring invoice run tells the caller about a template it could not run (recurring-invoices-run, per item; the
 * list page shows it under the template's name). Only OUR refusals are shown in their words, by an exact class allowlist
 * (their messages are written to be shown and name no customer text): the template's (RecurringInvoiceTemplateError,
 * RecurringInvoiceNotDueError, RecurringInvoiceNotRunnableError), the line VAT and registration refusals, and the
 * approve / posting refusals the run can meet (InvoiceNotApprovableError, InvoiceLineCodingRefusal, the
 * ArPostingAfterWriteError that wraps one, InvoicePeriodClosedError, JournalDateRefusedError, and the journal guards'
 * VatPeriodLockedError, ClosedFiscalPeriodError, InactiveAccountError). A held row keeps
 * apiDocumentLock's own retry sentence. Anything else (a driver error naming columns and relations, a Node / undici
 * system error, a TypeError, an error merely carrying a familiar code) is the generic sentence; the route logs the detail.
 */
import { itemFailureMessage } from '@/lib/apiDocumentLock';
import { isHeldRowError } from '@/lib/lockTimeout';
import { JournalDateRefusedError } from '@/modules/accounting/utils/journalDateWindow';
import { VatPeriodLockedError } from '../gl/journalVatLockGuard';
import { ClosedFiscalPeriodError, InactiveAccountError } from '../gl/journalEntryPostingGuards';
import { ArPostingAfterWriteError } from './arErrors';
import { InvoiceNotApprovableError } from './customerInvoiceApprovalService';
import { InvoicePeriodClosedError } from './customerInvoiceGlPosting';
import { InvoiceLineCodingRefusal } from './invoiceLineCoding';
import { InvoiceLineVatRefusal, InvoiceVatNotRegisteredRefusal } from './invoiceLineVatTypes';
import { RecurringInvoiceNotDueError, RecurringInvoiceNotRunnableError } from './recurringInvoiceRun';
import { RecurringInvoiceTemplateError } from './recurringInvoiceTemplate';

export const RUN_FAILURE_GENERIC = 'could not be generated: an unexpected error (logged; ask support if it persists)';

const SHOWN = [
  RecurringInvoiceTemplateError, RecurringInvoiceNotDueError, RecurringInvoiceNotRunnableError,
  InvoiceLineVatRefusal, InvoiceVatNotRegisteredRefusal,
  InvoiceNotApprovableError, InvoiceLineCodingRefusal, InvoicePeriodClosedError, JournalDateRefusedError,
  // The journal's own guards (postCustomerInvoiceToGL -> postJournalEntry): a filed VAT period (its dates only), a
  // fiscal period not open (its status), a deactivated account (this company's code and name). Fixable by the user.
  VatPeriodLockedError, ClosedFiscalPeriodError, InactiveAccountError,
] as const;

const shown = (err: unknown): err is Error =>
  SHOWN.some((C) => err instanceof C)
  || (err instanceof ArPostingAfterWriteError && err.cause instanceof InvoiceLineCodingRefusal);

export function runFailureMessage(err: unknown): string {
  if (isHeldRowError(err)) return itemFailureMessage(err, RUN_FAILURE_GENERIC);
  return shown(err) ? err.message : RUN_FAILURE_GENERIC;
}
