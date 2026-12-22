/**
 * What a recurring invoice run tells the caller about a template it could not run (recurring-invoices-run, per item; the
 * list page shows it under the template's name). Only our own typed refusals are shown in their words: they carry an
 * UPPER_SNAKE `code` (RecurringInvoiceTemplateError, RecurringInvoiceNotDueError, RecurringInvoiceNotRunnableError, the
 * VAT refusals, ...), which a driver error never does (a SQLSTATE is five characters, no underscore). A held row keeps
 * apiDocumentLock's own retry sentence. Anything else (a driver error naming columns and relations, a TypeError) is the
 * generic sentence; the route logs the detail with the request.
 */
import { itemFailureMessage } from '@/lib/apiDocumentLock';
import { isHeldRowError } from '@/lib/lockTimeout';

export const RUN_FAILURE_GENERIC = 'could not be generated: an unexpected error (logged; ask support if it persists)';

const OWN_CODE = /^[A-Z][A-Z0-9]*(_[A-Z0-9]+)+$/;

export function runFailureMessage(err: unknown): string {
  if (isHeldRowError(err)) return itemFailureMessage(err, RUN_FAILURE_GENERIC);
  const code = typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined;
  return err instanceof Error && typeof code === 'string' && OWN_CODE.test(code) ? err.message : RUN_FAILURE_GENERIC;
}
