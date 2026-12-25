/**
 * WS-1.2: Soft Delete / Undo API
 *
 * POST /api/accounting/soft-delete
 *   Body: { entityType: string, entityId: string }
 *   Soft-deletes a non-posted entity.
 *   Response: { undoToken: string, expiresIn: null }
 *
 *   expiresIn is null because the undo window does NOT expire. The header said
 *   5 minutes, this response said 30 (of neither minutes nor seconds), and the
 *   UI confirm said 5 minutes — three different answers, none of them true:
 *   purgeExpiredDeletes has no caller (see softDeleteService, which explains
 *   why K-053 makes a short purge window unsafe to wire up), so a soft-deleted
 *   row is never hard-deleted and PUT restores it at any later time.
 *
 * PUT /api/accounting/soft-delete
 *   Body: { entityType: string, entityId: string }
 *   Restores a soft-deleted entity within the undo window.
 *   Response: { restored: boolean }
 */

import type { NextApiRequest, NextApiResponse } from 'next';
import { withErrorHandler } from '@/lib/api-error-handler';
import { apiResponse } from '@/lib/apiResponse';
import { respondIfApprovePermissionRefused } from '@/modules/accounting/services/core/approvePermissionResponse';
import { mayApprove } from '@/modules/accounting/services/core/approvePermission';
import { JOURNAL_DATE_REFUSED, withJournalDateRefusal } from '@/lib/apiJournalDate';
import { withAuth, type CompanyAuthedRequest, withWriteAccess} from '@/lib/auth';
import { withCsrf } from '@/lib/auth/withCsrf';
import { log } from '@/lib/logger';
import { respondIfLockTimeout } from '@/lib/apiDocumentLock';
import {
  softDelete,
  undoDelete,
  isValidEntityType,
} from '@/modules/accounting/services/core/softDeleteService';
import { SoftDeleteRefusalError } from '@/modules/accounting/services/core/softDeleteErrors';
import {
  ClosedFiscalPeriodError,
  ReversalPeriodError,
} from '@/modules/accounting/services/gl/journalEntryPostingService';
import { ItemStockRefusal } from '@/modules/accounting/services/items/itemStockGuards';
import { VatPeriodLockedError } from '@/modules/accounting/services/gl/journalVatLockGuard';
import { respondIfJournalHasLiveBankLine } from '@/lib/apiJournalLiveBankLine';

/**
 * Refusals the caller can act on, as opposed to a fault. Both the delete and
 * the undo reverse a journal through reverseJournalEntry, which refuses to
 * date a correction into a closed or missing period — the user's problem to
 * fix, not a 500. withAuth only ROLLBACKs above 4xx, so the savepoint inside
 * softDelete/undoDelete is what keeps a 400 from committing the reversal's
 * draft rows.
 *
 * Decided by TYPE, and by nothing else. The old `message.includes('not found')`
 * also matched reverseJournalEntry's `Journal entry <id> not found` and
 * getSystemAccount's "... account not found" — genuine data faults, which the
 * undo path (newly wired to this helper) then answered as a 400 carrying the
 * raw internal message, skipping the log.error branch entirely. Round 4 kept
 * one `includes('fiscal period')` arm for resolveReversalDate's two plain
 * Errors, with the same shape at a smaller radius: any fault whose message
 * merely mentioned a fiscal period — the NULL-fiscal-period assertions
 * elsewhere in the ledger code being the realistic source — was answered 400
 * and never logged. Those two throws are ReversalPeriodError now, so the arm
 * is gone and no message text is read here at all.
 */
function isUserFixable(err: unknown): err is Error {
  return (
    err instanceof SoftDeleteRefusalError ||
    err instanceof ClosedFiscalPeriodError ||
    err instanceof ReversalPeriodError ||
    // A reversal that cannot be dated out of a locked (filed) VAT period.
    err instanceof VatPeriodLockedError ||
    // A tracked item that still has stock.
    err instanceof ItemStockRefusal
  );
}

/** What the person may do for an invoice delete / undo: their Approve on the invoice's module (anything but an invoice reverses nothing, so true). */
async function mayApproveInvoiceDelete(entityType: string, companyId: string, userId: string): Promise<boolean> {
  if (entityType === 'customer_invoice') return mayApprove(companyId, userId, 'customers');
  if (entityType === 'supplier_invoice') return mayApprove(companyId, userId, 'suppliers');
  return true;
}

async function handler(req: NextApiRequest, res: NextApiResponse) {
  const { companyId, user } = req as CompanyAuthedRequest;

  // ── POST: soft-delete ──────────────────────────────────────────────────────
  if (req.method === 'POST') {
    const { entityType, entityId } = req.body as {
      entityType?: string;
      entityId?: string;
    };

    if (!entityType || !entityId) {
      return apiResponse.badRequest(res, 'entityType and entityId are required');
    }
    if (!isValidEntityType(entityType)) {
      return apiResponse.badRequest(
        res,
        `entityType must be one of: customer, supplier, item, bank_rule, customer_invoice, supplier_invoice`,
      );
    }

    // #1656 (round 4): deleting an invoice that is approved or later, or has a journal, reverses it: an approval act, decided by the
    // service under the invoice's row lock from what the person may do. A draft delete needs nothing.
    const allowReversal = await mayApproveInvoiceDelete(entityType, companyId, user.id);

    try {
      // census-exempt(softDelete, payroll-read): a ledger or return action: the payroll tables its chain reads feed a refusal or the month's ETI carry; the answer names no employee and no one person's pay
      const result = await withJournalDateRefusal(res, () => softDelete(companyId, entityType, entityId, user.id, { allowReversal }));
      if (result === JOURNAL_DATE_REFUSED) return;
      log.info('Soft delete via API', { entityType, entityId, companyId }, 'accounting');
      return apiResponse.success(res, {
        undoToken: result.undoToken,
        // Nothing purges soft-deleted rows, so the undo never expires. See the
        // module header; do not restate a window that is not enforced.
        expiresIn: null,
        // A bill's delete reopens a PO it no longer leaves fully billed (PR #1703 R4-1, review r5 M1).
        reopenedPurchaseOrders: result.reopenedPurchaseOrders,
        uncheckedPurchaseOrders: result.uncheckedPurchaseOrders,
        budgetWarnings: result.budgetWarnings,
      });
    } catch (err) {
      if (respondIfApprovePermissionRefused(res, err)) return; // approved or journalled, and no Approve: 403 under the row lock, nothing written
      if (respondIfJournalHasLiveBankLine(res, err)) return; // a live bank line books the journal: 400, pre-write
      if (isUserFixable(err)) {
        return apiResponse.badRequest(res, (err as Error).message);
      }
      // An invoice's delete runs under one flow lock budget (D8 round 11): 503 + Retry-After.
      if (respondIfLockTimeout(res, err)) return;
      log.error('Soft delete API error', { entityType, entityId, error: err }, 'accounting');
      return apiResponse.internalError(res, err, 'Failed to delete entity');
    }
  }

  // ── PUT: undo delete ───────────────────────────────────────────────────────
  if (req.method === 'PUT') {
    const { entityType, entityId } = req.body as {
      entityType?: string;
      entityId?: string;
    };

    if (!entityType || !entityId) {
      return apiResponse.badRequest(res, 'entityType and entityId are required');
    }
    if (!isValidEntityType(entityType)) {
      return apiResponse.badRequest(
        res,
        `entityType must be one of: customer, supplier, item, bank_rule, customer_invoice, supplier_invoice`,
      );
    }

    // The undo re-instates (re-posts) the invoice's journal when the delete reversed one: the same Approve, decided under the lock.
    const allowReversal = await mayApproveInvoiceDelete(entityType, companyId, user.id);

    try {
      // census-exempt(undoDelete, payroll-read): a ledger or return action: the payroll tables its chain reads feed a refusal or the month's ETI carry; the answer names no employee and no one person's pay
      const restored = await withJournalDateRefusal(res, () => undoDelete(companyId, entityType, entityId, user.id, { allowReversal }));
      if (restored === JOURNAL_DATE_REFUSED) return;
      log.info('Undo delete via API', { entityType, entityId, restored, companyId }, 'accounting');
      return apiResponse.success(res, { restored });
    } catch (err) {
      if (respondIfApprovePermissionRefused(res, err)) return; // approved or journalled, and no Approve: 403 under the row lock, nothing written
      if (respondIfJournalHasLiveBankLine(res, err)) return; // a live bank line books the journal: 400, pre-write
      // Same mapping as the delete path: the undo re-instates the journal
      // through the same reverseJournalEntry, so a period closed between the
      // delete and the undo is an ordinary, user-fixable refusal, not a 500.
      if (isUserFixable(err)) {
        return apiResponse.badRequest(res, (err as Error).message);
      }
      if (respondIfLockTimeout(res, err)) return;
      log.error('Undo delete API error', { entityType, entityId, error: err }, 'accounting');
      return apiResponse.internalError(res, err, 'Failed to restore entity');
    }
  }

  return apiResponse.methodNotAllowed(res, req.method ?? 'UNKNOWN', ['POST', 'PUT']);
}

 
export default withAuth(withErrorHandler(withCsrf(withWriteAccess(handler))));
