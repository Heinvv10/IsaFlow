/**
 * What a recurring invoice template edit (recurring-invoices PUT) must be based on, checked under the template's row lock
 * before anything is written. Both refusals are a 409 with a `code` the edit page shows as written.
 *
 *   version  the template's `version` (migration 1068), bumped by every edit and by nothing else (not by a run, nor a
 *            pause): a body naming an older one was loaded before someone else's save, and would put the lines that page
 *            shows back over that save: RECURRING_INVOICE_EDIT_CONFLICT. A body that sends LINES with no version, for any
 *            template (typed, no-VAT or legacy), is a page or client from before the version (it may hold prices someone
 *            has changed since): RECURRING_INVOICE_PAGE_OUTDATED, reload. A body with no lines and no version (a
 *            header-only edit: the name, the dates) is accepted, as before 1068. The edit page always sends the version.
 *   shape    a template whose stored lines carry VAT types, saved with lines that name no type and no amounts mode: the
 *            shape of an edit page from before per-line VAT (still open in a tab across a release). Priced, it would read
 *            the lines' VAT-inclusive prices as net and add VAT again: RECURRING_INVOICE_PAGE_OUTDATED, reload. Refused
 *            rather than guessed (a caller meaning an edit names amountsAre or a line's vatType). The database refuses
 *            the same shape from a writer that does not bump the version (migration 1068's trigger). A body naming the
 *            header `taxRate` (the documented API shape) is not this page: it states every line's rate.
 */
import type { DbRow } from '@/lib/neon';
import { RecurringInvoiceEditError } from './recurringInvoiceEdit';
import { storedLineItems } from './recurringInvoiceLineVat';

export class RecurringInvoiceEditConflict extends Error {
  constructor(readonly code: 'RECURRING_INVOICE_EDIT_CONFLICT' | 'RECURRING_INVOICE_PAGE_OUTDATED', message: string) {
    super(message);
    this.name = 'RecurringInvoiceEditConflict';
  }
}

const given = (v: unknown): boolean => v !== undefined && v !== null;
const rec = (v: unknown): Record<string, unknown> => (typeof v === 'object' && v !== null ? v as Record<string, unknown> : {});

export function assertEditBasis(body: Record<string, unknown>, stored: DbRow): void {
  if (Array.isArray(body.lineItems) && !given(body.version)) {
    throw new RecurringInvoiceEditConflict('RECURRING_INVOICE_PAGE_OUTDATED', 'This page is out of date: reload it, then make your change again.');
  }
  if (given(body.version)) {
    if (typeof body.version !== 'number' || !Number.isSafeInteger(body.version) || body.version < 1) {
      throw new RecurringInvoiceEditError('version must be the whole number the template was loaded with');
    }
    if (body.version !== Number(stored.version)) {
      throw new RecurringInvoiceEditConflict('RECURRING_INVOICE_EDIT_CONFLICT',
        // Neutral: after a lost response the user's own earlier save is the change.
        'This template changed since you opened it (it may have been saved already). Reload to see the latest version, then make your change again.');
    }
  }
  // A header taxRate is the documented API shape before per-line VAT: an explicit rate for every line, not a page that
  // knows no VAT at all (the out-of-date edit page sent none), so it is priced as before.
  if (!Array.isArray(body.lineItems) || given(body.amountsAre) || given(body.taxRate)) return;
  const storedTyped = stored.amounts_are != null && storedLineItems(stored.line_items).some((l) => given(l.vatType));
  if (storedTyped && !body.lineItems.some((l) => given(rec(l).vatType))) {
    throw new RecurringInvoiceEditConflict('RECURRING_INVOICE_PAGE_OUTDATED',
      'This page is out of date: reload it, then make your change again (its lines carry no VAT types).');
  }
}
