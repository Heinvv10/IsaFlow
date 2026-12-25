/**
 * Employee Component Assignment API
 * GET    /api/payroll/employees/:id/components          - List assignments
 * POST   /api/payroll/employees/:id/components          - Assign a component
 * PATCH  /api/payroll/employees/:id/components?aid=...  - Edit an assignment's dates (open or ended), or, with
 *                                                         { dbFundMemberContribution }, mark a 4001 / 4003 as the DB fund contribution
 * DELETE /api/payroll/employees/:id/components?aid=...  - End an assignment
 */

import type { NextApiResponse } from 'next';
import { withErrorHandler } from '@/lib/api-error-handler';
import { apiResponse } from '@/lib/apiResponse';
import {
  withAuth,
  type AuthenticatedNextApiRequest,
  type CompanyAuthedRequest,
} from '@/lib/auth';
import { withCsrf } from '@/lib/auth/withCsrf';
import {
  assignComponentToEmployee,
  cancelledOnceOff,
  EmployeeComponentRefused,
  endEmployeeComponent,
  listEmployeeComponentAssignments,
} from '@/modules/accounting/services/payroll/payrollEmployeeComponentService';
import { updateEmployeeComponentDates } from '@/modules/accounting/services/payroll/payrollComponentDateEdit';
import { cancelUnclearOnceOff, UnclearCancelNeedsConfirm } from '@/modules/accounting/services/payroll/payrollOnceOffUnclearCancel';
import { respondIfApprovePermissionRefused } from '@/modules/accounting/services/core/approvePermissionResponse';
import { respondIfLockTimeout } from '@/lib/apiDocumentLock';
import { withPayrollDetailAccess } from '@/lib/auth/withPayrollDetailAccess';
import { respondIfImpersonationForbidden } from '@/lib/auth/impersonationGuard';
import { DbFactorConflict, setDbFundMemberContribution } from '@/modules/accounting/services/payroll/definedBenefitAssignment';
import { respondIfRunKindUnsupported } from '@/lib/apiRunKindUnsupported';
import { withPayrollModule } from '@/lib/auth/withPayrollModule';

async function handler(
  req: AuthenticatedNextApiRequest,
  res: NextApiResponse,
): Promise<void> {
  const { companyId } = req as CompanyAuthedRequest;
  const { id } = req.query;

  if (typeof id !== 'string') {
    return apiResponse.badRequest(res, 'Invalid employee ID');
  }

  // GET — list all assignments for the employee
  if (req.method === 'GET') {
    const assignments = await listEmployeeComponentAssignments(companyId, id);
    return apiResponse.success(res, assignments);
  }

  // POST — assign a component to the employee
  if (req.method === 'POST') {
    const { componentId, amount, effectiveFrom, effectiveTo, isRecurring, percentOfRfi, dbMemberCategoryFactor, dbMemberRetired } = req.body as {
      componentId?: string;
      amount?: number;
      effectiveFrom?: string;
      effectiveTo?: string;
      isRecurring?: boolean;
      /** RF: a fraction of retirement-funding income (0.075 = 7.5%), with amount 0; judged by the service before the write. */
      percentOfRfi?: unknown;
      /** DBF: the fund member category factor on the fund's certificate (para 12D(4); 0.12 = 12%), for a defined-benefit or mixed
       *  category only, with amount 0; judged by the service before the write. A defined-contribution row sends an amount instead (12D(2)). */
      dbMemberCategoryFactor?: unknown;
      /** DBF: a para 12D(6) member (retired, or a deceased member's dependant or nominee); only with the factor. */
      dbMemberRetired?: unknown;
    };

    if (!componentId) return apiResponse.badRequest(res, 'componentId is required');
    if (amount === undefined || amount === null) return apiResponse.badRequest(res, 'amount is required');
    if (!effectiveFrom) return apiResponse.badRequest(res, 'effectiveFrom is required');

    try {
      const assignment = await assignComponentToEmployee(
        companyId,
        id,
        componentId,
        Number(amount),
        effectiveFrom,
        effectiveTo || undefined,
        isRecurring !== false, // default true
        { userId: req.user.id, userEmail: req.user.email, channel: 'rest' },
        percentOfRfi === undefined || percentOfRfi === null ? null : (percentOfRfi as number),
        dbMemberCategoryFactor === undefined || dbMemberCategoryFactor === null ? null : dbMemberCategoryFactor,
        dbMemberRetired === undefined || dbMemberRetired === null ? false : dbMemberRetired,
      );
      res.status(201).json({ success: true, data: assignment });
      return;
    } catch (err) {
      if (err instanceof EmployeeComponentRefused) return apiResponse.badRequest(res, err.message);
      if (respondIfRunKindUnsupported(res, err)) return; // wave 6 FQc: refused for a weekly or fortnightly employee (400)
      if (err instanceof DbFactorConflict) return apiResponse.conflict(res, err.message);
      if (respondIfImpersonationForbidden(res, err)) return;
      throw err;
    }
  }

  // PATCH with { dbFundMemberContribution }: mark the 4001 / 4003 deduction as the DB fund contribution (DBF, C in para 12D(3)).
  if (req.method === 'PATCH' && req.body && typeof req.body === 'object' && 'dbFundMemberContribution' in req.body) {
    const { aid } = req.query;
    if (typeof aid !== 'string') return apiResponse.badRequest(res, 'aid (assignment ID) query param is required');
    try {
      const changed = await setDbFundMemberContribution(companyId, id, aid, (req.body as { dbFundMemberContribution: unknown }).dbFundMemberContribution,
        { userId: req.user.id, userEmail: req.user.email, channel: 'rest' });
      if (!changed) return apiResponse.notFound(res, 'Component assignment');
      return apiResponse.success(res, { updated: aid });
    } catch (err) {
      if (err instanceof EmployeeComponentRefused) return apiResponse.badRequest(res, err.message);
      if (err instanceof DbFactorConflict) return apiResponse.conflict(res, err.message);
      if (respondIfImpersonationForbidden(res, err)) return;
      if (respondIfLockTimeout(res, err)) return;
      throw err;
    }
  }

  // PATCH — edit an assignment's dates: { effectiveFrom, effectiveTo | null } (null or '' = open-ended)
  if (req.method === 'PATCH') {
    const { aid } = req.query;
    const { effectiveFrom, effectiveTo } = (req.body ?? {}) as { effectiveFrom?: unknown; effectiveTo?: unknown };
    if (typeof aid !== 'string') return apiResponse.badRequest(res, 'aid (assignment ID) query param is required');
    if (typeof effectiveFrom !== 'string' || !effectiveFrom) return apiResponse.badRequest(res, 'effectiveFrom is required');
    if (effectiveTo !== undefined && effectiveTo !== null && typeof effectiveTo !== 'string') {
      return apiResponse.badRequest(res, 'effectiveTo must be a date or empty');
    }
    try {
      const changed = await updateEmployeeComponentDates(
        companyId, aid, effectiveFrom, effectiveTo ? effectiveTo : null, { userId: req.user.id, userEmail: req.user.email, channel: 'rest' },
      );
      if (!changed) return apiResponse.notFound(res, 'Component assignment');
      return apiResponse.success(res, { updated: aid });
    } catch (err) {
      if (err instanceof EmployeeComponentRefused) return apiResponse.badRequest(res, err.message);
      if (err instanceof DbFactorConflict) return apiResponse.conflict(res, err.message);
      if (respondIfLockTimeout(res, err)) return;
      throw err;
    }
  }

  // DELETE — end an assignment (set effective_to)
  if (req.method === 'DELETE') {
    const { aid } = req.query;
    // cancel: void an assignment no paid run read (payrollComponentDateEdit); refused once one has.
    // confirmUnclear: the user has read what cancelling a once-off a run may have paid leads to.
    const { effectiveTo, cancel, confirmUnclear } = req.body as { effectiveTo?: string; cancel?: unknown; confirmUnclear?: unknown };

    if (typeof aid !== 'string') return apiResponse.badRequest(res, 'aid (assignment ID) query param is required');
    if (!effectiveTo) return apiResponse.badRequest(res, 'effectiveTo is required');

    const actor = { userId: req.user.id, userEmail: req.user.email, channel: 'rest' as const };
    try {
      // A once-off a run may have paid ends only by this cancel, asked for or not (payrollOnceOffUnclearCancel).
      const unclear = await cancelUnclearOnceOff(companyId, aid, confirmUnclear === true, actor);
      if (unclear) return apiResponse.success(res, { ended: aid, cancelled: unclear });
      const ended = await endEmployeeComponent(companyId, aid, effectiveTo, actor, { cancel: cancel === true });
      if (!ended) return apiResponse.notFound(res, 'Component assignment');
    } catch (err) {
      if (err instanceof UnclearCancelNeedsConfirm) {
        return apiResponse.conflict(res, err.consequence, { reason: 'once_off_unclear_confirm', consequence: err.consequence });
      }
      if (respondIfApprovePermissionRefused(res, err)) return;
      if (err instanceof EmployeeComponentRefused) return apiResponse.badRequest(res, err.message);
      if (respondIfLockTimeout(res, err)) return;
      throw err;
    }
    const cancelled = await cancelledOnceOff(companyId, aid);
    return apiResponse.success(res, { ended: aid, ...(cancelled ? { cancelled } : {}) });
  }

  return apiResponse.methodNotAllowed(res, req.method ?? 'UNKNOWN', ['GET', 'POST', 'PATCH', 'DELETE']);
}

// The URL names the employee, so a logged amount is what that person earns.
export default withAuth(withErrorHandler(withPayrollModule(withCsrf(withPayrollDetailAccess(handler))), { maskBodyKeys: ['amount'] }));
