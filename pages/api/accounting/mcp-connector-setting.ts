/**
 * GET/POST /api/accounting/mcp-connector-setting: the session company's MCP connector switch.
 *
 * GET (any member): { companyId, enabled, lockedByPlatform, canToggle } for the session company.
 * POST { enabled: boolean, companyId } (owner or admin of the session company; CSRF): switches it through
 * mcp_connector_self_serve_set (migration 1058), which checks the session company and the role again in SQL. The
 * company written is always req.companyId; companyId in the body is the company the page showed, and a page left
 * open on another company (the active company was switched in another tab) is refused with 409, not applied to
 * the new one. Answers: 200 the GET payload; 400 bad body; 403 role (or the SQL function refused); 409 the page
 * shows another company, or switched off by IsaFlow (a platform admin's OFF is a lock owners cannot lift). A real
 * change's one audit_log row is written by the SQL function in the request transaction (this route writes none).
 * Precedence: src/lib/mcp/connectorSetting.ts.
 */
import { z } from 'zod';
import { UUID } from '@/lib/schemas/common';
import type { NextApiResponse } from 'next';
import { withErrorHandler } from '@/lib/api-error-handler';
import { apiResponse } from '@/lib/apiResponse';
import { withAuth, withWriteAccess, type AuthenticatedNextApiRequest, type CompanyAuthedRequest } from '@/lib/auth';
import { withCsrf } from '@/lib/auth/withCsrf';
import { isFullAccessRole } from '@/lib/auth/companyRoles';
import { trustedClientIp } from '@/lib/trustedClientIp';
import { getConnectorSetting, setConnectorSelfServe } from '@/lib/mcp/connectorSetting';

export const LOCKED_BY_PLATFORM_MESSAGE = 'Switched off by IsaFlow. Contact IsaFlow support.';
export const COMPANY_CHANGED_MESSAGE =
  'You switched to another company since this page loaded, so nothing was changed. Reload the page to see that company\'s setting.';

const Body = z.object({ enabled: z.boolean(), companyId: UUID }).strict();

async function payload(companyId: string, role: string) {
  return { companyId, ...(await getConnectorSetting(companyId)), canToggle: isFullAccessRole(role) };
}

async function handler(req: AuthenticatedNextApiRequest, res: NextApiResponse) {
  const { companyId, companyRole } = req as CompanyAuthedRequest;
  if (req.method === 'GET') return apiResponse.success(res, await payload(companyId, companyRole));
  if (req.method !== 'POST') return apiResponse.methodNotAllowed(res, req.method || 'UNKNOWN', ['GET', 'POST']);

  const parsed = Body.safeParse(req.body ?? {});
  if (!parsed.success) return apiResponse.badRequest(res, 'Send { enabled, companyId } only.');
  if (parsed.data.companyId.toLowerCase() !== companyId.toLowerCase()) return apiResponse.conflict(res, COMPANY_CHANGED_MESSAGE);

  const userAgent = req.headers['user-agent'];
  const outcome = await setConnectorSelfServe(companyId, parsed.data.enabled, {
    ip: trustedClientIp(req), userAgent: typeof userAgent === 'string' ? userAgent : null,
  });
  if (outcome.result === 'forbidden') return apiResponse.forbidden(res, 'Only a company owner or admin can change this.');
  if (outcome.result === 'locked') return apiResponse.conflict(res, LOCKED_BY_PLATFORM_MESSAGE);

  return apiResponse.success(res, await payload(companyId, companyRole));
}

// The literal is FULL_ACCESS_ROLES (companyRoles.ts); the role-gate census reads literals.
export default withAuth(withErrorHandler(withCsrf(withWriteAccess(handler, { allowedRoles: ['owner', 'admin'] }))));
