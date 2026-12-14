import type { NextApiResponse } from 'next';
import { apiResponse } from '@/lib/apiResponse';
import { isRunCallerRefusal } from '@/modules/accounting/services/payroll/payrollRunStatusWrites';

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
