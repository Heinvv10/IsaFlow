/**
 * GET /api/accounting/supplier-credit-note-preview?supplierId&billId&total
 * The supplier's bills that can be chosen, and what posting a credit note of `total` would lower. Reads only.
 */
import type { NextApiResponse } from 'next';
import { withErrorHandler } from '@/lib/api-error-handler';
import { apiResponse } from '@/lib/apiResponse';
import { withAuth, type AuthenticatedNextApiRequest, type CompanyAuthedRequest } from '@/lib/auth';
import { isUuidParam } from '@/lib/validation';
import { previewSupplierCredit } from '@/modules/accounting/services/ap/supplierCreditNotePreview';
import { CREDIT_NOTE_AUTO_APPLY, parseCreditNoteAutoApply } from '@/modules/accounting/services/shared/creditNoteFifo';

async function handler(req: AuthenticatedNextApiRequest, res: NextApiResponse): Promise<void> {
  const { companyId } = req as CompanyAuthedRequest;
  if (req.method !== 'GET') return apiResponse.methodNotAllowed(res, req.method ?? 'UNKNOWN', ['GET']);
  const { supplierId, billId, total } = req.query;
  if (typeof supplierId !== 'string' || !isUuidParam(supplierId)) return apiResponse.badRequest(res, 'supplierId is required');
  if (billId !== undefined && billId !== '' && (typeof billId !== 'string' || !isUuidParam(billId))) {
    return apiResponse.badRequest(res, 'billId must be a UUID');
  }
  const amount = total === undefined ? 0 : Number(total);
  if (!Number.isFinite(amount) || amount < 0) return apiResponse.badRequest(res, 'total must be a positive number');
  // The same `autoApply` posting takes; missing is 'fifo'.
  const autoApply = req.query.autoApply === undefined ? 'fifo' as const : parseCreditNoteAutoApply(req.query.autoApply);
  if (autoApply === null) return apiResponse.badRequest(res, `autoApply must be one of: ${CREDIT_NOTE_AUTO_APPLY.join(', ')}`);
  const bill = typeof billId === 'string' && billId ? billId : null;
  return apiResponse.success(res, await previewSupplierCredit(companyId, supplierId, bill, amount, autoApply));
}

export default withAuth(withErrorHandler(handler));
