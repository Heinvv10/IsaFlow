/**
 * Bulk "Change VAT" on already-posted bank transactions (docs/design/bank-bulk-change-vat.md).
 *
 * POST { transactionIds: uuid[1..25], vatCode: 'none'|'standard'|'zero_rated'|'exempt', dryRun?: boolean,
 *        expectedJournals?: { [transactionId]: journalEntryId } }
 *   dryRun true: the preview. Runs the identical change inside a savepoint that is always rolled back and answers what
 *   would change and what would be skipped, with reasons. Writes nothing.
 *   dryRun false: changes each eligible line in its own savepoint; a refused line is skipped with its reason, the rest
 *   stand. 200 even when every line is skipped. expectedJournals (from the preview) skips a line that moved since.
 * Answer: bankBulkChangeVatService.BulkChangeVatResult.
 *
 * Banking Approve (as reverse / allocate), withWriteAccess and withCsrf. The UI sends larger selections in batches of
 * 25. Optional Idempotency-Key header (withHttpIdempotency): every refusal of the request itself is decided before the
 * first write, and a refused line is rolled back inside its own savepoint.
 */
import type { NextApiResponse } from 'next';
import { z } from 'zod';
import { UUID } from '@/lib/schemas/common';
import { withErrorHandler } from '@/lib/api-error-handler';
import { apiResponse } from '@/lib/apiResponse';
import { respondIfLockTimeout } from '@/lib/apiDocumentLock';
import { withAuth, withWriteAccess, type CompanyAuthedRequest } from '@/lib/auth';
import { withCsrf } from '@/lib/auth/withCsrf';
import { withHttpIdempotency } from '@/lib/idempotency/withHttpIdempotency';
import { respondIfBankControlRefused } from '@/modules/accounting/services/bank/bankControlResponse';
import { respondIfBankRefusal } from '@/modules/accounting/services/bank/bankRouteRefusal';
import { bulkChangeVat } from '@/modules/accounting/services/bank/bankBulkChangeVatService';
import { BULK_CHANGE_VAT_MAX_LINES } from '@/modules/accounting/services/bank/bankBulkChangeVatEligibility';
import { ALLOCATION_VAT_CODES } from '@/modules/accounting/services/bank/bankVatCodes';
import { isRetryableContention } from '@/modules/accounting/services/core/retryableContention';
import { refuseWithoutApprove } from '@/modules/accounting/services/core/approvePermissionResponse';

const ChangeVatBodySchema = z.object({
  transactionIds: z.array(UUID).min(1).max(BULK_CHANGE_VAT_MAX_LINES),
  vatCode: z.enum(ALLOCATION_VAT_CODES),
  dryRun: z.boolean().optional(),
  expectedJournals: z.record(UUID, UUID).optional(),
}).strict();

async function handler(req: CompanyAuthedRequest, res: NextApiResponse) {
  if (req.method !== 'POST') return apiResponse.methodNotAllowed(res, req.method ?? '', ['POST']);
  const parsed = ChangeVatBodySchema.safeParse(req.body);
  if (!parsed.success) {
    return apiResponse.validationError(res, parsed.error.flatten().fieldErrors as Record<string, string[]>);
  }
  const { companyId } = req;
  const userId = req.user.id;
  const body = parsed.data;
  // The preview posts and rolls back the same journals, so it asks the same permission as the change itself.
  if (await refuseWithoutApprove(res, companyId, userId, 'banking', 'bank allocations')) return;
  try {
    // census-exempt(bulkChangeVat, payroll-read): a ledger action: the payroll tables its reversal chain reads feed a refusal; the answer names no employee and no one person's pay
    const result = await bulkChangeVat(companyId, userId, body.transactionIds, body.vatCode, {
      dryRun: body.dryRun === true,
      ...(body.expectedJournals ? { expectedJournals: body.expectedJournals } : {}),
    });
    return apiResponse.success(res, result);
  } catch (err) {
    // Refusals of the request itself (cap, code) are decided before any write; everything else is a fault (500).
    if (respondIfBankRefusal(res, err)) return;
    if (respondIfBankControlRefused(res, err)) return;
    if (respondIfLockTimeout(res, err)) return;
    if (isRetryableContention(err)) return apiResponse.conflict(res, (err as Error).message);
    throw err;
  }
}

export default withAuth(withErrorHandler(withCsrf(withWriteAccess(
  withHttpIdempotency('bank-transactions-change-vat', handler) as Parameters<typeof withWriteAccess>[0]))));
