/**
 * POST /api/payroll/runs/[id]/reopen
 *
 * Body: { reason: string }
 *
 * Transitions an approved payroll run back to 'calculated' so it can be
 * recalculated and re-approved. Logged with the actor + reason.
 *
 * NOTE: this only flips status — the GL journal posted at approval is NOT
 * reversed automatically. If the period also needs the journal reversed
 * the user must do that explicitly via the GL.
 *
 * Paid runs cannot be reopened (payments have moved). Cancelled runs
 * cannot be reopened either — create a fresh run for the period.
 */

import type { NextApiResponse } from 'next';
import { z } from 'zod';
import { withErrorHandler } from '@/lib/api-error-handler';
import { respondIfLockTimeout } from '@/lib/apiDocumentLock';
import { apiResponse } from '@/lib/apiResponse';
import {
  withAuth,
  withCsrf,
  withWriteAccess,
  type AuthenticatedNextApiRequest,
  type CompanyAuthedRequest,
} from '@/lib/auth';
// No JOURNAL_HAS_LIVE_BANK_LINE mapping here, by the call chain (#1518): reopenPayrollRun reverses no journal. Its imports
// (payrollRunLock, payRunApprovalAudit, payrollLineRemuneration, etiPeriodGuard, etiRebook -> directiveEtiJournal,
// payrollRunKindGuard) only lock, read and post ETI journals; a run journal, if reversed, is reversed from Journal Entries,
// whose route maps the refusal. reversePayrollRunJournal, the only payroll caller of reverseJournalEntry, has no caller.
import { PayrollRunCreditorFileReopenError, PayrollRunPaidReopenError, PayrollRunReopenRefusedError, reopenPayrollRun } from '@/modules/accounting/services/payroll/payrollRunReopen';
import { OffCycleRunRefusedError } from '@/modules/accounting/services/payroll/payrollOffCycleRun';
import { Emp201FiledReopenError } from '@/modules/accounting/services/payroll/payrollReopenFiledMonth';
import { log } from '@/lib/logger';
import { refuseWithoutApprove } from '@/modules/accounting/services/core/approvePermissionResponse';
import { withPayrollModule } from '@/lib/auth/withPayrollModule';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const Body = z.object({ reason: z.string().min(5).max(500) }).strict();

async function handler(req: AuthenticatedNextApiRequest, res: NextApiResponse): Promise<void> {
  if (req.method !== 'POST') {
    return apiResponse.methodNotAllowed(res, req.method ?? 'UNKNOWN', ['POST']);
  }

  const { companyId, companyRole, user } = req as CompanyAuthedRequest;
  const id = req.query.id;
  if (typeof id !== 'string' || !UUID_RE.test(id)) return apiResponse.badRequest(res, 'Invalid payroll run ID');

  // Only owners / admins / managers can reopen — same gate as approve.
  // withAuth sets the per-company role on req.companyRole (not on user);
  // the original user.role check left this permanently stuck at forbidden.
  if (!['owner', 'admin', 'manager'].includes(companyRole)) {
    return apiResponse.forbidden(res, 'Only owners, admins, and managers can reopen a payroll run');
  }
  // #1656: reopening undoes an approval, so it takes Payroll Approve too, before the run is read.
  if (await refuseWithoutApprove(res, companyId, user.id, 'payroll', 'pay runs (reopen)')) return;

  const parsed = Body.safeParse(req.body);
  if (!parsed.success) {
    return apiResponse.badRequest(res, parsed.error.flatten().formErrors[0] ?? 'Reason is required (≥ 5 characters)');
  }

  try {
    const result = await reopenPayrollRun({
      runId: id,
      companyId,
      userId: user.id,
      reason: parsed.data.reason,
    });
    log.info('Payroll run reopened via API', {
      runId: id, companyId, userId: user.id, reason: parsed.data.reason, previousStatus: result.previousStatus,
    }, 'payroll-api');
    return apiResponse.success(res, result);
  } catch (err) {
    // Only the service's own refusals, raised before its one write, are a 400.
    // withAuth COMMITs a 4xx, so anything else is rethrown: a 500 rolls back.
    if (respondIfLockTimeout(res, err)) return;
    // Wave 7 MP: a run marked paid (409 RUN_PAID), before the generic 400 of its base class.
    if (err instanceof PayrollRunPaidReopenError) return apiResponse.conflict(res, err.message, { code: err.code });
    // Wave 7 GC2: a generated file that pays garnishee creditors is confirmed or voided first (409 CREDITOR_FILE_UNSETTLED).
    if (err instanceof PayrollRunCreditorFileReopenError) return apiResponse.conflict(res, err.message, { code: err.code, fileIds: err.fileIds });
    if (err instanceof PayrollRunReopenRefusedError) return apiResponse.badRequestFromError(res, err, 'Reopen failed');
    // Wave 6 OC: a paid off-cycle run is not reopened (409, the reason shown: it names what to do instead).
    if (err instanceof OffCycleRunRefusedError) return apiResponse.conflict(res, err.message, { code: err.code, ...(err.refusal ? { refusal: err.refusal } : {}) });
    // Wave 7 EL: a regular run whose month's EMP201 is filed (409 EMP201_FILED, the message names the EMP201's reference).
    if (err instanceof Emp201FiledReopenError) return apiResponse.conflict(res, err.message, { code: err.code });
    throw err;
  }
}

export default withAuth(withErrorHandler(withPayrollModule(withCsrf(withWriteAccess(handler)))));
