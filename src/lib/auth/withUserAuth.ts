import { IMPERSONATION_PROOF_COOKIE } from './impersonation-cookies';
// src/lib/auth/withUserAuth.ts
import type { NextApiRequest, NextApiResponse, NextApiHandler } from 'next';
import { verifyToken } from './gotrue';
import { respondIfAuthUnavailable } from './authUpstream';
import { parseCookies, clearAuthCookies, clearCookiesForRefusedToken, ACCESS_COOKIE, REFRESH_COOKIE } from './cookies';
import { log } from '@/lib/logger';
import { sql } from '@/lib/neon';
import { isActiveUserAccount, SUSPENDED_ACCOUNT_ERROR, type UserAccountRow } from './userAccountStatus';
import { messageOf } from '@/lib/thrownValue';

export interface UserAuthedRequest extends NextApiRequest {
  user: { id: string; email?: string; claims: Record<string, unknown> };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Handler = (req: any, res: NextApiResponse<any>) => any;

/** Back-compat alias — callers that imported AuthenticatedNextApiRequest from middleware.ts */
export type AuthenticatedNextApiRequest = UserAuthedRequest;

export function withUserAuth(handler: Handler): NextApiHandler {
  return async (req, res) => {
    const cookies = parseCookies(req);
    const token = cookies[ACCESS_COOKIE];
    if (!token) {
      // `renewable: false` spares a signed-out visitor's browser a pointless refresh call (useSessionCheck).
      const renewable = Boolean(cookies[REFRESH_COOKIE]);
      return res.status(401).json({ success: false, error: { code: 'UNAUTHORIZED', message: 'Authentication required', renewable } });
    }
    let claims;
    try {
      claims = await verifyToken(token, cookies[IMPERSONATION_PROOF_COOKIE]);
    } catch (err) {
      // D9: GoTrue could not answer. Not a verdict on the token: 503, cookies kept.
      if (respondIfAuthUnavailable(res, err, 'withUserAuth')) return;
      log.warn('withUserAuth: invalid token', { message: messageOf(err) }, 'Auth');
      clearCookiesForRefusedToken(res, err);
      return res.status(401).json({ success: false, error: { code: 'INVALID_TOKEN', message: 'Invalid or expired token' } });
    }

    // Account-standing gate. These routes are company-less (profile, change
    // password, switch company, accept invitation), so there is no
    // company_users row to join through — the profile is looked up directly.
    //
    // Unlike withAuth this is deliberately NOT an existence check: /api/auth/me
    // and the onboarding wizard legitimately run between GoTrue signup and
    // tenantProvisioningService's INSERT INTO users, so a missing row means
    // "not provisioned yet", not "revoked". Only a row that exists and says
    // it is not in good standing denies.
    const profile = await sql<UserAccountRow>`
      SELECT is_active, status, suspended_at
      FROM users
      WHERE id = ${claims.sub}
      LIMIT 1
    `;
    const account = profile[0];
    if (account && !isActiveUserAccount(account)) {
      log.warn('withUserAuth: account not in good standing', { userId: claims.sub, url: req.url }, 'Auth');
      clearAuthCookies(res);
      return res.status(403).json({ success: false, error: { ...SUSPENDED_ACCOUNT_ERROR } });
    }

    (req as UserAuthedRequest).user = {
      id: claims.sub,
      email: typeof claims.email === 'string' ? claims.email : undefined,
      claims: claims as Record<string, unknown>,
    };
    return handler(req, res);
  };
}
