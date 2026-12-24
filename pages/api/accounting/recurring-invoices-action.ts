/**
 * Recurring Invoice Actions API
 * POST — pause, resume, cancel, generate
 */

import type { NextApiResponse } from 'next';
import { withErrorHandler } from '@/lib/api-error-handler';
import { respondIfLockTimeout } from '@/lib/apiDocumentLock';
import { apiResponse } from '@/lib/apiResponse';
import { JOURNAL_DATE_REFUSED, withJournalDateRefusal } from '@/lib/apiJournalDate';
import { withAuth, type AuthenticatedNextApiRequest, type CompanyAuthedRequest, withWriteAccess} from '@/lib/auth';
import { withCsrf } from '@/lib/auth/withCsrf';
import { log } from '@/lib/logger';
import { assertTxUsable } from '@/lib/als';
import {
  updateRecurringStatus,
  runRecurringInvoice,
  RecurringInvoiceNotDueError,
  RecurringInvoiceTemplateError,
} from '@/modules/accounting/services/ar/recurringInvoiceService';
import { RecurringInvoiceNotRunnableError } from '@/modules/accounting/services/ar/recurringInvoiceRun';
import { InvoiceLineVatRefusal, InvoiceVatNotRegisteredRefusal } from '@/modules/accounting/services/ar/invoiceLineVatTypes';
import { refuseWithoutApprove } from '@/modules/accounting/services/core/approvePermissionResponse';

async function handler(req: AuthenticatedNextApiRequest, res: NextApiResponse) {
  const { companyId } = req as CompanyAuthedRequest;

  if (req.method !== 'POST') {
    return apiResponse.methodNotAllowed(res, req.method || 'UNKNOWN', ['POST']);
  }

  try {
    const { action, id } = req.body;
    const userId = req.user.id;
    if (!action || !id) return apiResponse.badRequest(res, 'action and id are required');

    switch (action) {
      case 'pause':
        await updateRecurringStatus(companyId, id, 'paused');
        return apiResponse.success(res, { status: 'paused' });
      case 'resume':
        await updateRecurringStatus(companyId, id, 'active');
        return apiResponse.success(res, { status: 'active' });
      case 'cancel':
        await updateRecurringStatus(companyId, id, 'cancelled');
        return apiResponse.success(res, { status: 'cancelled' });
      case 'generate': {
        // R-035 PR4: a gated invoice is generated as a draft awaiting approval, and says so.
        if (await refuseWithoutApprove(res, companyId, userId, 'customers', 'recurring invoices')) return; // #1656 (Hein: gate everything), before any write
        const posted = await withJournalDateRefusal(res, () => runRecurringInvoice(companyId, id, userId));
        if (posted === JOURNAL_DATE_REFUSED) return;
        const { invoiceId, heldForApproval } = posted;
        return apiResponse.success(res, heldForApproval ? { invoiceId, heldForApproval } : { invoiceId });
      }
      default:
        return apiResponse.badRequest(res, `Unknown action: ${action}`);
    }
  } catch (err) {
    if (respondIfLockTimeout(res, err)) return;
    // A run refused before any write (the template cannot be minted as stored, or VAT it can no longer charge): its own
    // words and code, as recurring-invoices-run reports them per item, not "Action failed".
    if (err instanceof RecurringInvoiceTemplateError || err instanceof RecurringInvoiceNotDueError || err instanceof RecurringInvoiceNotRunnableError
      || err instanceof InvoiceLineVatRefusal || err instanceof InvoiceVatNotRegisteredRefusal) {
      return apiResponse.badRequest(res, err.message, { code: err.code });
    }
    log.error('Recurring invoice action failed', { error: err }, 'accounting-api');
    // A 4xx is COMMITted by withAuth. That is right for a refusal, which writes
    // nothing — but not when the failure poisoned the request transaction, so
    // let that one through as a 500 and be rolled back.
    assertTxUsable();
    return apiResponse.badRequestFromError(res, err, 'Action failed');
  }
}

 
export default withAuth(withErrorHandler(withCsrf(withWriteAccess(handler))));
