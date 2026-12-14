/**
 * Wave 6 FQa: the ONE route answer for a pay run this release cannot handle (`RunKindUnsupportedError`,
 * payroll/payrollRunKindGuard): 409 RUN_KIND_UNSUPPORTED with the guard's reasons. A 4xx is safe because the guard
 * runs before its caller's first write (`withAuth` COMMITs below 500). `respondToUnhandledError` asks it, so every
 * route that rethrows answers the same 409. A run not found (PayrollRunNotFoundError, wave 6 FQd) answers 404 here too.
 */
import type { NextApiResponse } from 'next';
import { apiResponse } from '@/lib/apiResponse';
import { isRunKindUnsupported } from '@/modules/accounting/services/payroll/payrollRunKindGuard';
import { PspComponentRefused, PspStatusChangedSinceApproval } from '@/modules/accounting/services/payroll/pspLineRules';
import { isPayFrequencyRefused } from '@/modules/accounting/services/payroll/payrollFrequencyGuard';
import { PayrollRunNotFoundError } from '@/modules/accounting/services/payroll/payrollRunLock';
import { isRunCallerRefusal } from '@/modules/accounting/services/payroll/payrollRunStatusWrites';

export function respondIfRunKindUnsupported(res: NextApiResponse, err: unknown): boolean {
  // Wave 6 FQd: a run that is not this company's, or a draft deleted since the page was opened (a stale link, an open
  // tab, a request that waited on its lock): 404, raised before any write.
  if (err instanceof PayrollRunNotFoundError) {
    apiResponse.notFound(res, 'Payroll run');
    return true;
  }
  // Wave 6 FQc (payrollFrequencyGuard): 400 for terms a weekly run cannot cost, 409 for the month or a mid-year change.
  if (isPayFrequencyRefused(err)) {
    const send = err.status === 400 ? apiResponse.badRequest : apiResponse.conflict;
    send(res, err.message, { code: err.code, reasons: err.reasons });
    return true;
  }
  if (!isRunKindUnsupported(err)) return false;
  apiResponse.conflict(res, err.message, { code: err.code, action: err.action, reasons: err.reasons });
  return true;
}

/** Wave 6 PSP: a component a PSP cannot carry, or a reopened month's changed PSP treatment (pspComponentGuard), refused before any write: 409. */
export function respondIfPspComponentRefused(res: NextApiResponse, err: unknown): boolean {
  if (!(err instanceof PspComponentRefused) && !(err instanceof PspStatusChangedSinceApproval)) return false;
  apiResponse.conflict(res, err.message, { code: err.code });
  return true;
}

/**
 * Wave 7 AD1: a pay run status definer (1063) refused the caller's role (PR002): the user was demoted after withAuth read
 * the membership, so the route's own role gate let the request through. 403 with the definer's wording. Safe as a 4xx
 * (withAuth COMMITs below 500) because nothing the request wrote survives it. Approve, reopen, mark paid and draft
 * delete call their definer as a plain statement in the request transaction, which the error aborts (COMMIT of an
 * aborted transaction is a rollback). Cancel, the off-cycle amount, calculate (the route's savepoint) and the run-input
 * grid (writeRunRow) call it inside the one savepoint that holds every write of the request, which rolls back.
 */
export function respondIfPayrollRunRoleRefused(res: NextApiResponse, err: unknown): boolean {
  if (!isRunCallerRefusal(err)) return false;
  apiResponse.forbidden(res, err.message);
  return true;
}
