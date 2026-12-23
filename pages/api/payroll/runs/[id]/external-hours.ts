/**
 * GET /api/payroll/runs/[id]/external-hours — the workers FibreFlow sent for this run's dates that were held, with the
 * reason (#1662 Phase 1, plan ruling 6), and how many written lines rest on the company schedule: the draft run's banner. Payroll detail (names and reasons) for the roles that may
 * see per-employee pay, as the run's own inputs.
 */
import type { NextApiResponse } from 'next';
import { withErrorHandler } from '@/lib/api-error-handler';
import { apiResponse } from '@/lib/apiResponse';
import { withAuth, type AuthenticatedNextApiRequest, type CompanyAuthedRequest } from '@/lib/auth';
import { withPayrollModule } from '@/lib/auth/withPayrollModule';
import { withPayrollDetailAccess } from '@/lib/auth/withPayrollDetailAccess';
import { heldWorkersForRun } from '@/modules/accounting/services/payroll/externalHours/externalHoursHeld';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function handler(req: AuthenticatedNextApiRequest, res: NextApiResponse): Promise<void> {
  if (req.method !== 'GET') return apiResponse.methodNotAllowed(res, req.method ?? 'UNKNOWN', ['GET']);
  const { companyId } = req as CompanyAuthedRequest;
  const id = req.query.id;
  if (typeof id !== 'string' || !UUID_RE.test(id)) return apiResponse.badRequest(res, 'Invalid payroll run ID');
  const hours = await heldWorkersForRun(companyId, id);
  if (!hours) return apiResponse.notFound(res, 'PayrollRun', id);
  return apiResponse.success(res, hours);
}

export default withAuth(withErrorHandler(withPayrollModule(withPayrollDetailAccess(handler))));
