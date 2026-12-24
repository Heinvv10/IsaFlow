/**
 * POST /api/payroll/external-hours — FibreFlow's locked weekly hours into the matching draft pay run (#1662 Phase 1).
 * Contract: docs/api/payroll-external-hours.md. Body: { company_id, ff_week_lock_id, version, period_start, period_end,
 * lines: [{ worker_ref, worker_name, payroll_code, id_number, id_kind, work_date, hour_type, hours, ordinary_day?, day_fraction? }] }.
 *
 * AUTH: a Bearer token only (a PAT, or an OAuth token), with `write:payroll-inputs` (withScope), whose user has Payroll
 * write (withPayrollModule) and a role that may write payroll (withPayrollDetailAccess). The token's company is the only
 * company reached; a body naming another is refused. A browser session is refused (TOKEN_REQUIRED): this route has no
 * CSRF wrapper, since a Bearer caller would get 403s from one, so a cookie must never reach a write.
 *
 * ANSWERS: 200 with the per-worker result (sent / held + reason), also on a replay of the same lock version.
 * A whole-push refusal is a 4xx with `error.details.code` (and `retryable`), written before any pay-run row (the version's
 * arrival is recorded, so an older one is refused from then on): 400 INVALID_PAYLOAD /
 * UNKNOWN_HOUR_TYPE, 403 COMPANY_MISMATCH / TOKEN_REQUIRED, 409 VERSION_CONFLICT / STALE_VERSION / LOCK_OVERLAP / RUN_NOT_DRAFT /
 * RUN_AMBIGUOUS, and 409 RUN_NOT_OPEN, which is retryable. A busy payroll (a lock wait) is 503 BUSY, retryable, and
 * rolls back. Anything else is a 500 that rolls back.
 */
import type { NextApiResponse } from 'next';
import { withErrorHandler } from '@/lib/api-error-handler';
import { apiResponse, ErrorCode } from '@/lib/apiResponse';
import { withBearerOrCookieAuth, type BearerAuthedRequest } from '@/lib/auth/withBearerOrCookieAuth';
import { withScope } from '@/lib/auth/withScope';
import { withPayrollModule } from '@/lib/auth/withPayrollModule';
import { withPayrollDetailAccess } from '@/lib/auth/withPayrollDetailAccess';
import { isHeldRowError } from '@/lib/lockTimeout';
import { applyExternalHours } from '@/modules/accounting/services/payroll/externalHours/externalHoursApply';
import { parseExternalHoursPush } from '@/modules/accounting/services/payroll/externalHours/externalHoursParse';
import {
  ExternalHoursRefused, PAYROLL_INPUTS_SCOPE, RETRYABLE_REFUSALS,
} from '@/modules/accounting/services/payroll/externalHours/externalHoursTypes';

export const config = { api: { bodyParser: { sizeLimit: '2mb' } } };

const CODE_OF: Record<ExternalHoursRefused['status'], ErrorCode> = { 400: ErrorCode.BAD_REQUEST, 403: ErrorCode.FORBIDDEN, 409: ErrorCode.CONFLICT };

async function handler(req: BearerAuthedRequest, res: NextApiResponse): Promise<void> {
  if (req.method !== 'POST') return apiResponse.methodNotAllowed(res, req.method ?? 'UNKNOWN', ['POST']);
  if (!req.scopes) {
    return apiResponse.error(res, ErrorCode.FORBIDDEN, `This endpoint takes a token with ${PAYROLL_INPUTS_SCOPE}, not a browser session.`,
      { code: 'TOKEN_REQUIRED', retryable: false });
  }
  try {
    const push = parseExternalHoursPush(req.body);
    const result = await applyExternalHours(push, req.companyId, { userId: req.user.id, channel: 'rest' });
    return apiResponse.success(res, result);
  } catch (err) {
    if (err instanceof ExternalHoursRefused) {
      return apiResponse.error(res, CODE_OF[err.status], err.message, { code: err.code, retryable: RETRYABLE_REFUSALS.has(err.code) });
    }
    // A 5xx, so the request rolls back whatever the earlier employees wrote; FibreFlow sends the same version again.
    if (isHeldRowError(err)) {
      return apiResponse.error(res, ErrorCode.SERVICE_UNAVAILABLE, 'IsaFlow payroll is busy with another change. Nothing was sent; FibreFlow tries again.',
        { code: 'BUSY', retryable: true });
    }
    throw err;
  }
}

// The request log keeps the lock id, version, period and line count only: the lines name every worker, with ID numbers and hour types,
// and a key the contract does not have could hold the same.
const LOG_ONLY = { maskBodyKeys: ['lines'], logBodyFields: ['ff_week_lock_id', 'version', 'period_start', 'period_end', 'lines'] };

export default withBearerOrCookieAuth(withScope(PAYROLL_INPUTS_SCOPE)(withErrorHandler(withPayrollModule(withPayrollDetailAccess(handler)), LOG_ONLY)));
