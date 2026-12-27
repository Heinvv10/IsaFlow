/**
 * POST /api/payroll/loans/:id/exemption
 * Body: { exemption: 'casual_small' | 'own_studies' | null }
 * Sets or removes why an active or settled loan carries no fringe benefit. Gated as creating a loan is.
 */

import type { NextApiResponse } from 'next';
import { z } from 'zod';
import { withErrorHandler } from '@/lib/api-error-handler';
import { apiResponse } from '@/lib/apiResponse';
import { respondIfLockTimeout } from '@/lib/apiDocumentLock';
import { withAuth, withCsrf, type AuthenticatedNextApiRequest, type CompanyAuthedRequest } from '@/lib/auth';
import {
  setLoanExemption, LOAN_EXEMPTIONS, LoanClosedError, LoanExemptionRefusedError, LoanNotFoundError,
} from '@/modules/accounting/services/payroll/payrollLoanService';
import { withPayrollDetailAccess } from '@/lib/auth/withPayrollDetailAccess';
import { withPayrollModule } from '@/lib/auth/withPayrollModule';

const Body = z.object({ exemption: z.enum(LOAN_EXEMPTIONS).nullable() }).strict();

async function handler(req: AuthenticatedNextApiRequest, res: NextApiResponse): Promise<void> {
  if (req.method !== 'POST') return apiResponse.methodNotAllowed(res, req.method ?? 'UNKNOWN', ['POST']);
  const { companyId, user } = req as CompanyAuthedRequest;
  const id = String(req.query.id ?? '');
  const parsed = Body.safeParse(req.body);
  if (!id || !parsed.success) return apiResponse.badRequest(res, 'exemption required');
  try {
    await setLoanExemption(companyId, id, parsed.data.exemption, user.id);
    return apiResponse.success(res, { fringeExemption: parsed.data.exemption });
  } catch (err) {
    if (respondIfLockTimeout(res, err)) return;
    if (err instanceof LoanNotFoundError) return apiResponse.notFound(res, err.message);
    if (err instanceof LoanClosedError || err instanceof LoanExemptionRefusedError) return apiResponse.badRequest(res, err.message);
    throw err;
  }
}

export default withAuth(withErrorHandler(withPayrollModule(withCsrf(withPayrollDetailAccess(handler)))));
