/**
 * Customer Invoice Create API (standalone, not project-linked)
 * POST — create invoice with line items
 *
 * Optional Idempotency-Key header (withHttpIdempotency): a repeat of the same request under the same key answers the
 * first result. It sits outside the flow meter, so a repeat is not charged. Every refusal here is decided before the
 * first write, as that wrapper requires.
 */

import type { NextApiResponse } from 'next';
import { withErrorHandler } from '@/lib/api-error-handler';
import { respondIfLockTimeout } from '@/lib/apiDocumentLock';
import { apiResponse } from '@/lib/apiResponse';
import { withAuth, type AuthenticatedNextApiRequest, type CompanyAuthedRequest, withWriteAccess} from '@/lib/auth';
import { withCsrf } from '@/lib/auth/withCsrf';
import { withFlowMeter } from '@/lib/billing/withFlowMeter';
import { withHttpIdempotency } from '@/lib/idempotency/withHttpIdempotency';
import { getFlowCost } from '@/modules/billing/services/flowOperationCatalog';
import { log } from '@/lib/logger';
import { CustomerNotInCompanyError } from '@/modules/accounting/services/core/contactDirectoryService';
import { InvoiceLineCodingRefusal } from '@/modules/accounting/services/ar/invoiceLineCoding';
import { ItemLineRefusal } from '@/modules/accounting/services/items/itemLineDefaults';
import {
  createDraftCustomerInvoice,
  InvoiceLineValidationError,
} from '@/modules/accounting/services/ar/customerInvoiceCreateService';
import { DocumentCurrencyError } from '@/modules/accounting/services/shared/documentCurrency';
import { invoiceDigests } from '@/modules/accounting/services/ar/invoicePdfModel';
import { InvoiceLineVatRefusal, InvoiceVatNotRegisteredRefusal } from '@/modules/accounting/services/ar/invoiceLineVatTypes';

async function handler(req: AuthenticatedNextApiRequest, res: NextApiResponse) {
  const { companyId } = req as CompanyAuthedRequest;

  if (req.method !== 'POST') return apiResponse.methodNotAllowed(res, req.method || 'UNKNOWN', ['POST']);

  const {
    clientId, invoiceDate, dueDate, billingPeriodStart, billingPeriodEnd,
    taxRate, notes, items, currencyCode, exchangeRate, projectId, amountsAre,
  } = req.body;
  if (!clientId) return apiResponse.badRequest(res, 'clientId is required');
  if (!items || !Array.isArray(items) || items.length === 0) return apiResponse.badRequest(res, 'items required');

  try {
    const userId = String(req.user?.id || 'system');
    const { id: invoiceId, invoiceNumber } = await createDraftCustomerInvoice(companyId, userId, {
      clientId, invoiceDate, dueDate, billingPeriodStart, billingPeriodEnd,
      taxRate, notes, items, currencyCode, exchangeRate, projectId, amountsAre,
    });
    // What Approve (shownDigest) and the edit page's PUTs (draftDigest) send back for this invoice (invoicePdfModel).
    const digests = await invoiceDigests(companyId, invoiceId);
    return apiResponse.created(res, { id: invoiceId, invoiceNumber, shownDigest: digests?.shown ?? '', draftDigest: digests?.draft ?? '' });
  } catch (err) {
    if (respondIfLockTimeout(res, err)) return;
    if (err instanceof InvoiceLineValidationError) return apiResponse.badRequest(res, err.message);
    // Raised before the first write: the 400 commits nothing.
    if (err instanceof InvoiceLineCodingRefusal || err instanceof ItemLineRefusal) return apiResponse.badRequest(res, err.message, { code: err.code });
    // Per-line VAT (invoiceLineVatTypes): a type, a legacy rate or VAT asked of a non-vendor, refused before the first write.
    if (err instanceof InvoiceLineVatRefusal || err instanceof InvoiceVatNotRegisteredRefusal) return apiResponse.badRequest(res, err.message, { code: err.code });
    if (err instanceof DocumentCurrencyError) return apiResponse.badRequest(res, err.message);
    if (err instanceof CustomerNotInCompanyError) return apiResponse.badRequest(res, err.message);
    const msg = err instanceof Error ? err.message : String(err);
    log.error('Invoice create failed', { error: msg });
    const clientMessage = process.env.NODE_ENV === 'development' ? msg : 'Failed to create invoice';
    return res.status(500).json({ success: false, error: { code: 'CREATE_FAILED', message: clientMessage } });
  }
}


const metered = withFlowMeter('invoice.create', getFlowCost('invoice.create'))(handler);
const once = withHttpIdempotency('customer-invoices-create', metered);
/** Only a POST goes through the key: a stored 201 is no answer to another method. */
const keyed = (req: Parameters<typeof metered>[0], res: NextApiResponse) => (req.method === 'POST' ? once : metered)(req, res);

export default withAuth(
  withErrorHandler(
    withCsrf(
      withWriteAccess(keyed as Parameters<typeof withWriteAccess>[0]),
    ),
  ),
);
