/**
 * Payroll Run Calculate API
 * POST /api/payroll/runs/[id]/calculate  - Run payroll calculation for a run
 */

import type { NextApiResponse } from 'next';
import { withErrorHandler } from '@/lib/api-error-handler';
import { withSavepoint } from '@/lib/neon';
import { respondIfLockTimeout } from '@/lib/apiDocumentLock';
import { apiResponse } from '@/lib/apiResponse';
import {
  withAuth,
  withWriteAccess,
  type AuthenticatedNextApiRequest,
  type CompanyAuthedRequest,
} from '@/lib/auth';
import { withCsrf } from '@/lib/auth/withCsrf';
import { OffCycleRunRefusedError } from '@/modules/accounting/services/payroll/payrollOffCycleRun';
import { calculatePayrollRun } from '@/modules/accounting/services/payroll/payrollRunService';
import { PayrollRunLockedError, PayrollRunNotFoundError } from '@/modules/accounting/services/payroll/payrollRunLock';
import {
  PayrollRunJournalPostedError,
} from '@/modules/accounting/services/payroll/payrollRunLoanApplication';
import { UnsupportedTaxYearError } from '@/modules/accounting/services/payroll/taxTables';
import { PayrollRunDirectiveUseError } from '@/modules/accounting/services/payroll/payrollRunDirectiveUses';
import { EtiLaterMonthPostedError } from '@/modules/accounting/services/payroll/etiPeriodGuard';
import { PreparerIdNotSupportedError } from '@/modules/accounting/services/payroll/payrollPreparerGuard';
import { withPayrollModule } from '@/lib/auth/withPayrollModule';
import { NoOfficialRateError } from '@/modules/accounting/services/payroll/payrollLoanOfficialRate';
import { SdlEmp201FiledError } from '@/modules/accounting/services/payroll/payrollSdlRecalcGate';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function handler(
  req: AuthenticatedNextApiRequest,
  res: NextApiResponse
): Promise<void> {
  if (req.method !== 'POST') {
    return apiResponse.methodNotAllowed(res, req.method ?? 'UNKNOWN', ['POST']);
  }

  const { companyId } = req as CompanyAuthedRequest;
  const { id } = req.query;

  if (typeof id !== 'string' || !UUID_RE.test(id)) {
    return apiResponse.badRequest(res, 'Invalid run ID');
  }
  const userId = (req as AuthenticatedNextApiRequest).user.id;

  try {
    // One savepoint (IL-10): a refusal raised after the loan writes (SDL_EMP201_FILED, an off-cycle ETI basis) undoes
    // them, though withAuth commits a 4xx answer.
    const summary = await withSavepoint('payroll_calculate', () => calculatePayrollRun(id, companyId, userId));
    return apiResponse.success(res, summary);
  } catch (err) {
    // A later month of the ETI period has posted its journal (Hein ruling R-A): refused before any write.
    if (err instanceof EtiLaterMonthPostedError) {
      return apiResponse.conflict(res, err.message, { code: 'ETI_LATER_MONTH_POSTED' });
    }
    // Wave 6 HYb: a non-UUID preparer of a run R-035 governs, refused before any write.
    if (err instanceof PreparerIdNotSupportedError) return apiResponse.conflict(res, err.message, { code: err.code });
    // IL-10: the run's stored SDL would move under a filed EMP201; the savepoint above undid every write.
    if (err instanceof SdlEmp201FiledError) return apiResponse.conflict(res, err.message, { code: err.code });
    // Not this company's, or a draft deleted while this request waited on its lock (wave 6 FQd, review #1622 L3).
    if (err instanceof PayrollRunNotFoundError) return apiResponse.notFound(res, 'PayrollRun', id);
    if (err instanceof PayrollRunLockedError) {
      return apiResponse.badRequest(res, err.message, { lockedStatus: err.status });
    }
    // Both are refusals raised before anything is written, and both messages
    // tell the user what to do next. Without this they reach withErrorHandler
    // as a 500 and the instruction is lost.
    // A held loan row is a lock timeout (D11): 503 + Retry-After, not the 400 of a refusal.
    if (respondIfLockTimeout(res, err)) return;
    if (err instanceof PayrollRunJournalPostedError) {
      return apiResponse.badRequest(res, err.message, { code: err.code });
    }
    // An ever-approved run that would lose a directive it was approved with (DR round 3): before anything is written.
    if (err instanceof PayrollRunDirectiveUseError) return apiResponse.conflict(res, err.message, { code: err.code });
    // Raised before anything is written; the message says what is missing.
    // Wave 6 OC: an off-cycle run paid on or after its month's closing regular run; raised before any write.
    if (err instanceof OffCycleRunRefusedError) return apiResponse.conflict(res, err.message, { code: err.code, ...(err.refusal ? { refusal: err.refusal } : {}) });
    // A loan needs the official rate of a period the table does not cover; the savepoint above undid every write.
    if (err instanceof NoOfficialRateError) return apiResponse.badRequest(res, err.message, { code: err.code });
    if (err instanceof UnsupportedTaxYearError) {
      return apiResponse.badRequest(res, err.message, { code: 'UNSUPPORTED_TAX_YEAR', taxYear: err.taxYear });
    }
    throw err;
  }
}

// A viewer must not recalculate a run (W3-01 review): the same roles as approve.
export default withAuth(withErrorHandler(withPayrollModule(withCsrf(withWriteAccess(handler)))));
