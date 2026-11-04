import type { NextApiResponse } from 'next';
import { withErrorHandler } from '@/lib/api-error-handler';
import { apiResponse } from '@/lib/apiResponse';
import {
  withAuth, withCsrf, withWriteAccess,
  type AuthenticatedNextApiRequest, type CompanyAuthedRequest,
} from '@/lib/auth';
import { respondIfLockTimeout } from '@/lib/apiDocumentLock';
import { PayrollRunLockedError } from '@/modules/accounting/services/payroll/payrollRunLock';
import {
  PayrollLoanReviewRefusedError,
  reviewBlockedLoanInstalment,
} from '@/modules/accounting/services/payroll/payrollLoanReview';
import { assertHumanSession } from '@/modules/accounting/services/bank/bankControlRefusal';
import { respondIfBankControlRefused } from '@/modules/accounting/services/bank/bankControlResponse';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function handler(req: AuthenticatedNextApiRequest, res: NextApiResponse): Promise<void> {
  if (req.method !== 'POST') return apiResponse.methodNotAllowed(res, req.method ?? 'UNKNOWN', ['POST']);
  const { companyId, user } = req as CompanyAuthedRequest;
  const runId = String(req.query.id ?? '');
  const body = req.body as { employeeId?: unknown; resolution?: unknown; note?: unknown } | undefined;
  if (!UUID_RE.test(runId) || typeof body?.employeeId !== 'string' || !UUID_RE.test(body.employeeId)) {
    return apiResponse.badRequest(res, 'Valid run and employee IDs are required');
  }
  if (body.resolution !== 'defer_instalment') {
    return apiResponse.badRequest(res, 'resolution must be defer_instalment');
  }
  const note = typeof body.note === 'string' ? body.note.trim() : '';
  if (note.length < 3 || note.length > 500) return apiResponse.badRequest(res, 'A review note of 3 to 500 characters is required');

  try {
    await assertHumanSession('review a blocked loan instalment');
    const review = await reviewBlockedLoanInstalment({
      companyId, runId, employeeId: body.employeeId, resolution: body.resolution,
      note, userId: user.id, userEmail: user.email,
    });
    return apiResponse.success(res, {
      reviewed: true, alreadyReviewed: !review.created,
      resolution: body.resolution, recalculationRequired: true,
    });
  } catch (err) {
    if (respondIfBankControlRefused(res, err)) return;
    if (respondIfLockTimeout(res, err)) return;
    if (err instanceof PayrollRunLockedError || err instanceof PayrollLoanReviewRefusedError) {
      return apiResponse.badRequest(res, err.message);
    }
    throw err;
  }
}

export default withAuth(withErrorHandler(withCsrf(withWriteAccess(handler))));
