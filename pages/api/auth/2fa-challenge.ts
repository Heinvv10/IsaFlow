// pages/api/auth/2fa-challenge.ts
// Called by the client after /api/auth/login returns {requires_2fa: true, ...}.
// Completes the GoTrue challenge using the short-lived pending_token, then
// sets the real sb-access-token / sb-refresh-token cookies.
import type { NextApiHandler } from 'next';
import {
  setAuthCookies,
  setActiveCompanyCookie,
  clearPendingMfaCookie,
  clearPendingRememberCookie,
  parseCookies,
  PENDING_MFA_COOKIE,
  PENDING_REMEMBER_COOKIE,
} from '@/lib/auth/cookies';
import { challengeFactor, verifyFactor, GotrueMfaError } from '@/lib/auth/gotrue-mfa';
import { respondToAuthOutage } from '@/lib/auth/authUpstream';
import { verifyTokenSignature } from '@/lib/auth/gotrue';
import { checkLockout, recordFailure, clearLockout } from '@/lib/auth/accountLockout';
import { chargeRateLimit, refundRateLimit, getClientIp, withRateLimit } from '@/lib/rateLimit';
import { requireActiveAccount } from '@/lib/auth/requireActiveAccount';
import { pickInitialCompanyId } from '@/lib/auth/liveCompanies';
import { recordSignInSafely } from '@/lib/auth/recordSignIn';
import { log } from '@/lib/logger';
import { endRefusedSession } from '@/lib/auth/endRefusedSession';

const handler: NextApiHandler = async (req, res) => {
  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'POST required' } });
  }
  const { factor_id, code } = req.body ?? {};
  if (typeof factor_id !== 'string' || typeof code !== 'string') {
    return res.status(400).json({ success: false, error: { code: 'BAD_REQUEST', message: 'factor_id and code required' } });
  }

  // Pentest H6 / M8: pending_token is read ONLY from the HttpOnly cookie set by
  // /api/auth/login. The body fallback (old client) has been removed now that the
  // frontend uses the cookie-based flow (pages/login.tsx sends pending_token: '').
  // A body-supplied token would let an attacker who obtained an AAL1 token by
  // other means complete the MFA step without the HttpOnly cookie.
  const pending_token = parseCookies(req)[PENDING_MFA_COOKIE];
  if (!pending_token) {
    return res.status(401).json({ success: false, error: { code: 'NO_PENDING_TOKEN', message: 'Pending session missing' } });
  }

  // Per-factor brute-force guard — 5 attempts / 15 min per factor_id beats
  // IP-rotating attackers holding a valid pending_token.
  const factorCharge = await chargeRateLimit(`2fa:factor:${factor_id}`, { max: 5, windowSecs: 900 });
  if (!factorCharge.admitted) {
    log.warn('2fa rate limit (factor)', { factor_id, ip: getClientIp(req) }, 'Auth');
    return res.status(429).json({ success: false, error: { code: 'RATE_LIMITED', message: 'Too many attempts. Please try again later.' } });
  }

  let userId: string;
  let email: string;
  try {
    const claims = await verifyTokenSignature(pending_token);
    userId = claims.sub;
    email = typeof claims.email === 'string' ? claims.email : '';
  } catch {
    return res.status(401).json({ success: false, error: { code: 'INVALID_PENDING_TOKEN', message: 'Pending session expired' } });
  }

  const ip = getClientIp(req);
  if (email) {
    const lockout = await checkLockout(email, ip);
    if (lockout.locked) {
      res.setHeader('Retry-After', String(lockout.retryAfterSecs));
      log.warn('2fa blocked by lockout', { email, ip, retryAfter: lockout.retryAfterSecs }, 'Auth');
      return res.status(423).json({
        success: false,
        error: { code: 'ACCOUNT_LOCKED', message: 'Too many failed attempts. Try again later.' },
      });
    }
  }

  // Account-standing gate. login refuses a suspended user before the MFA
  // branch, so this covers the remaining window: a user suspended BETWEEN
  // password entry and code entry must not be handed a session. Checked before
  // the code is verified — a closed account gets no oracle on code validity.
  const refusal = await requireActiveAccount(userId);
  if (refusal) {
    log.warn('2fa challenge refused — account not in good standing', { userId }, 'Auth');
    // The password session login opened for this challenge is never completed: end it and drop its cookie.
    await endRefusedSession(pending_token, '2fa challenge', { userId });
    clearPendingMfaCookie(res);
    clearPendingRememberCookie(res);
    return res.status(403).json({ success: false, error: refusal });
  }

  try {
    const challengeId = await challengeFactor(factor_id, pending_token);
    const aal2 = await verifyFactor(factor_id, challengeId, code, pending_token);

    // Same rule as login.ts: only a company withAuth will still admit may be
    // named by the cookie — a soft-deleted default is skipped for the next
    // live membership (src/lib/auth/liveCompanies.ts).
    const activeCompanyId = await pickInitialCompanyId(userId);

    // PRD-10: honour the rememberMe choice that login set on the companion cookie.
    // Default true if cookie is absent (covers older clients).
    const persistent = parseCookies(req)[PENDING_REMEMBER_COOKIE] !== '0';

    setAuthCookies(res, {
      accessToken: aal2.access_token,
      refreshToken: aal2.refresh_token,
      expiresIn: aal2.expires_in,
      persistent,
    });
    if (activeCompanyId) setActiveCompanyCookie(res, activeCompanyId);
    clearPendingMfaCookie(res);
    clearPendingRememberCookie(res);
    if (email) await clearLockout(email, ip);
    void recordSignInSafely(userId, '2fa-challenge');

    return res.status(200).json({
      success: true,
      data: {
        user: { id: userId, email },
        activeCompanyId,
      },
    });
  } catch (err) {
    // D9: GoTrue could not answer, so the code was never judged: 503, no lockout charge.
    if (await respondToAuthOutage(res, err, '2fa-challenge', () => refundRateLimit(`2fa:factor:${factor_id}`, 1, factorCharge.windowStart))) return;
    if (err instanceof GotrueMfaError) {
      // TOTP brute-force attempt counts as a failed auth. Only record when
      // it's a credential-class failure (422 invalid code / 401 unauthorized);
      // treat other statuses as upstream errors, not attacker activity.
      const isAttackSignal = err.status === 422 || err.status === 401;
      if (isAttackSignal && email) {
        const failure = await recordFailure(email, ip);
        if (failure.locked) {
          res.setHeader('Retry-After', String(failure.retryAfterSecs));
          log.warn('account locked from 2fa', { email, ip, retryAfter: failure.retryAfterSecs }, 'Auth');
          return res.status(423).json({
            success: false,
            error: { code: 'ACCOUNT_LOCKED', message: 'Too many failed attempts. Try again later.' },
          });
        }
      }
      log.info('2fa-challenge failed', { status: err.status }, 'Auth');
      return res.status(err.status === 422 ? 400 : err.status).json({
        success: false,
        error: { code: err.status === 422 ? 'INVALID_CODE' : 'CHALLENGE_FAILED', message: 'Invalid verification code' },
      });
    }
    throw err;
  }
};

export default withRateLimit(handler, { max: 20, windowSecs: 900 }, '2fa-challenge');
