/**
 * Duplicate Merge API
 * POST /api/accounting/duplicates-merge
 *
 * Merges a duplicate entity into a primary entity, reassigning all
 * related transactions, then soft-deletes the duplicate.
 * PRD: WS-6.6 — Duplicate Detection and Merge Wizard
 */

import type { NextApiRequest, NextApiResponse } from 'next';
import { withErrorHandler } from '@/lib/api-error-handler';
import { apiResponse } from '@/lib/apiResponse';
import { withAuth, type CompanyAuthedRequest, withWriteAccess} from '@/lib/auth';
import { withCsrf } from '@/lib/auth/withCsrf';
import type { AuthenticatedNextApiRequest } from '@/lib/auth';
import { log } from '@/lib/logger';
import { respondIfLockTimeout } from '@/lib/apiDocumentLock';
import { autoPostApprovalGuard } from '@/modules/accounting/services/bank/bankRuleAutoPostApproval';
import { mayApprove } from '@/modules/accounting/services/core/approvePermission';
import { respondIfApprovePermissionRefused } from '@/modules/accounting/services/core/approvePermissionResponse';
import { mergeEntities } from '@/modules/accounting/services/core/duplicateDetectionService';
import { ItemStockRefusal } from '@/modules/accounting/services/items/itemStockGuards';
import { SupplierMergeRefusal } from '@/modules/accounting/services/core/duplicateMergeService';
import { ArRequestError } from '@/modules/accounting/services/ar/arErrors';
import { respondIfBankControlRefused } from '@/modules/accounting/services/bank/bankControlResponse';
import { isUuidParam } from '@/lib/validation';

const VALID_ENTITY_TYPES = ['customer', 'supplier', 'item'] as const;
type EntityType = typeof VALID_ENTITY_TYPES[number];

const MERGE_ALLOWED_ROLES = ['owner', 'admin', 'manager'];

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    return apiResponse.methodNotAllowed(res, req.method ?? 'UNKNOWN', ['POST']);
  }

  const companyReq = req as CompanyAuthedRequest;
  const { companyId, companyRole } = companyReq;
  const userId = (req as AuthenticatedNextApiRequest).user.id;

  // Only privileged roles can merge entities
  if (!MERGE_ALLOWED_ROLES.includes(companyRole)) {
    return apiResponse.forbidden(res, 'Only owners, admins, and managers can merge duplicate entities');
  }

  const { entityType, primaryId, duplicateId } = req.body as {
    entityType?: string;
    primaryId?: string;
    duplicateId?: string;
  };

  if (!entityType || !primaryId || !duplicateId) {
    return apiResponse.badRequest(res, 'entityType, primaryId, and duplicateId are required');
  }

  if (!isUuidParam(primaryId) || !isUuidParam(duplicateId)) {
    return apiResponse.badRequest(res, 'primaryId and duplicateId must be ids');
  }

  if (!VALID_ENTITY_TYPES.includes(entityType as EntityType)) {
    return apiResponse.badRequest(res, `entityType must be one of: ${VALID_ENTITY_TYPES.join(', ')}`);
  }

  if (primaryId === duplicateId) {
    return apiResponse.badRequest(res, 'primaryId and duplicateId must be different');
  }

  try {
    const result = await mergeEntities(
      companyId,
      entityType as EntityType,
      primaryId,
      duplicateId,
      userId,
      // A customer merge re-points bank rules naming the duplicate: one that posts money needs Banking Approve.
      autoPostApprovalGuard(await mayApprove(companyId, userId, 'banking')),
      companyRole,
    );

    log.info('Entity merge complete', {
      companyId, entityType, primaryId, duplicateId, userId,
      reassigned: result.reassignedTransactions,
    }, 'duplicates-api');

    return apiResponse.success(res, result);
  } catch (err) {
    // A posting bank rule names the merged-away customer: no Banking Approve is 403, `bank_rule` enforcement 409; nothing merged either way.
    if (respondIfApprovePermissionRefused(res, err)) return;
    if (respondIfBankControlRefused(res, err)) return;
    // A held row or a deadlock victim: 503 + Retry-After (the supplier lock helper's own timeout included).
    if (respondIfLockTimeout(res, err)) return;
    // Refused before anything moved — the caller can act on the message.
    if (err instanceof SupplierMergeRefusal) {
      log.warn('Supplier merge refused', { companyId, primaryId, duplicateId, reason: err.message }, 'duplicates-api');
      return apiResponse.badRequest(res, err.message);
    }
    if (err instanceof ItemStockRefusal) return apiResponse.badRequest(res, err.message);
    if (err instanceof ArRequestError) {
      return err.status === 409 ? apiResponse.conflict(res, err.message) : apiResponse.badRequest(res, err.message);
    }
    log.error('Entity merge failed', { error: err, companyId, entityType, primaryId, duplicateId }, 'duplicates-api');
    return apiResponse.internalError(res, err, 'Failed to merge entities');
  }
}

 
export default withAuth(withErrorHandler(withCsrf(withWriteAccess(handler))));
