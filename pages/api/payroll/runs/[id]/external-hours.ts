/**
 * GET /api/payroll/runs/[id]/external-hours — the workers FibreFlow sent for this run's dates that were held, with the
 * reason (#1662 Phase 1, plan ruling 6), and how many written lines rest on the company schedule: the draft run's banner. Payroll detail (names and reasons) for the roles that may
 * see per-employee pay, as the run's own inputs.
 *
 * POST { workerRef, employeeNumber, confirmed?, reason? } — link again a held FibreFlow worker whose stored link is gone
 * (externalHoursRelink). `linked: false` asks for the confirmation and reason: no ID or passport number could be compared.
 *
 * POST { day: { lockId, version, employeeId, workDate, hourType, hours, action: 'add' | 'dismiss' | 'restore', reason? } } — a
 * day held at a month end, as the banner showed it (externalHoursDayActions): 'add' writes it on this run, 'dismiss' needs a
 * reason, 'restore' undoes a dismissal. 409 when FibreFlow has sent the week again since.
 */
import type { NextApiResponse } from 'next';
import { withErrorHandler } from '@/lib/api-error-handler';
import { apiResponse } from '@/lib/apiResponse';
import { withAuth, type AuthenticatedNextApiRequest, type CompanyAuthedRequest } from '@/lib/auth';
import { withCsrf } from '@/lib/auth/withCsrf';
import { respondIfLockTimeout } from '@/lib/apiDocumentLock';
import { withPayrollModule } from '@/lib/auth/withPayrollModule';
import { withPayrollDetailAccess } from '@/lib/auth/withPayrollDetailAccess';
import { heldWorkersForRun } from '@/modules/accounting/services/payroll/externalHours/externalHoursHeld';
import { addHeldDay, dismissHeldDay, restoreHeldDay } from '@/modules/accounting/services/payroll/externalHours/externalHoursDayActions';
import type { SeenDay } from '@/modules/accounting/services/payroll/externalHours/externalHoursHeldDays';
import { ExternalLinkRefused, linkAgain } from '@/modules/accounting/services/payroll/externalHours/externalHoursRelink';
import { PayrollRunInputRefusedError } from '@/modules/accounting/services/payroll/payrollRunInputRefused';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type DayAction = SeenDay & { action: 'add' | 'dismiss' | 'restore'; reason?: string };

function isDayAction(v: unknown): v is DayAction {
  if (typeof v !== 'object' || v === null) return false;
  const r = v as Record<string, unknown>;
  return typeof r.lockId === 'string' && /^[A-Za-z0-9:._-]{1,100}$/.test(r.lockId) && typeof r.employeeId === 'string' && UUID_RE.test(r.employeeId)
    && Number.isInteger(r.version) && (r.version as number) >= 1 && typeof r.hours === 'number' && Number.isFinite(r.hours) && r.hours > 0
    && typeof r.workDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(r.workDate) && typeof r.hourType === 'string' && /^[a-z_]{1,30}$/.test(r.hourType)
    && (r.action === 'add' || r.action === 'dismiss' || r.action === 'restore') && (r.reason === undefined || typeof r.reason === 'string');
}

async function handler(req: AuthenticatedNextApiRequest, res: NextApiResponse): Promise<void> {
  if (req.method !== 'GET' && req.method !== 'POST') return apiResponse.methodNotAllowed(res, req.method ?? 'UNKNOWN', ['GET', 'POST']);
  const { companyId } = req as CompanyAuthedRequest;
  const id = req.query.id;
  if (typeof id !== 'string' || !UUID_RE.test(id)) return apiResponse.badRequest(res, 'Invalid payroll run ID');
  const hours = await heldWorkersForRun(companyId, id);
  if (!hours) return apiResponse.notFound(res, 'PayrollRun', id);
  if (req.method === 'GET') return apiResponse.success(res, hours);

  const { day } = (req.body ?? {}) as Record<string, unknown>;
  if (day !== undefined) {
    if (!isDayAction(day)) return apiResponse.badRequest(res, 'day needs lockId, version, employeeId, workDate, hourType, hours and action (add, dismiss or restore)');
    const actor = { userId: req.user.id, userEmail: req.user.email, channel: 'rest' } as const;
    const { lockId, version, employeeId, workDate, hourType, hours: shown } = day;
    const ref = { lockId, version, employeeId, workDate, hourType, hours: shown };
    try {
      if (day.action === 'add') await addHeldDay(companyId, id, ref, actor);
      else if (day.action === 'dismiss') await dismissHeldDay(companyId, id, ref, day.reason ?? '', actor);
      else await restoreHeldDay(companyId, id, ref, actor);
      return apiResponse.success(res, { done: true });
    } catch (err) {
      if (respondIfLockTimeout(res, err)) return;
      if (!(err instanceof PayrollRunInputRefusedError)) throw err;
      if (err.status === 404) return apiResponse.notFound(res, 'PayrollRun', id);
      return err.status === 409 ? apiResponse.conflict(res, err.message) : apiResponse.badRequest(res, err.message);
    }
  }

  const { workerRef, employeeNumber, confirmed, reason } = (req.body ?? {}) as Record<string, unknown>;
  if (typeof workerRef !== 'string' || !/^[A-Za-z0-9:._-]{1,64}$/.test(workerRef)) return apiResponse.badRequest(res, 'workerRef is required');
  const number = typeof employeeNumber === 'string' ? employeeNumber.trim() : '';
  if (number.length === 0 || number.length > 20) return apiResponse.badRequest(res, 'employeeNumber is required');
  const why = typeof reason === 'string' ? reason.trim() : '';
  if (why.length > 300) return apiResponse.badRequest(res, 'Keep the reason under 300 characters');
  try {
    const actor = { userId: req.user.id, userEmail: req.user.email, channel: 'rest' } as const;
    return apiResponse.success(res, await linkAgain(companyId, { workerRef, employeeNumber: number, confirmed: confirmed === true, reason: why }, actor));
  } catch (err) {
    if (respondIfLockTimeout(res, err)) return;
    if (!(err instanceof ExternalLinkRefused)) throw err;
    return err.status === 409 ? apiResponse.conflict(res, err.message) : apiResponse.badRequest(res, err.message);
  }
}

export default withAuth(withErrorHandler(withPayrollModule(withCsrf(withPayrollDetailAccess(handler)))));
