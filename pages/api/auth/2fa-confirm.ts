// pages/api/auth/2fa-confirm.ts
import type { NextApiHandler } from 'next';
import { parseCookies, setAuthCookies, ACCESS_COOKIE, REMEMBER_ME_COOKIE } from '@/lib/auth/cookies';
import { challengeFactor, verifyFactor, GotrueMfaError } from '@/lib/auth/gotrue-mfa';
import { respondToAuthOutage } from '@/lib/auth/authUpstream';
import { log } from '@/lib/logger';
import { withCsrf } from '@/lib/auth/withCsrf';
import { chargeRateLimit, refundRateLimit, getClientIp } from '@/lib/rateLimit';
import { refuseImpersonatedSession } from '@/lib/auth/impersonationGuard';
import { refuseInactiveTokenAccount } from '@/lib/auth/requireActiveAccount';

const handler: NextApiHandler = async (req, res) => {
  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'POST required' } });
  }
  const token = parseCookies(req)[ACCESS_COOKIE];
  if (!token) {
    return res.status(401).json({ success: false, error: { code: 'UNAUTHORIZED', message: 'Authentication required' } });
  }
  // R-032 (f): a Login-as session changes none of the target's credentials.
  if (await refuseImpersonatedSession(req, res)) return;
  // A switched-off account neither reads, changes nor completes a second factor (requireActiveAccount.ts).
  if (await refuseInactiveTokenAccount(res, token, '2fa-confirm')) return;
  const { factor_id, code } = req.body ?? {};
  if (typeof factor_id !== 'string' || typeof code !== 'string') {
    return res.status(400).json({ success: false, error: { code: 'BAD_REQUEST', message: 'factor_id and code required' } });
  }
  // Bound TOTP brute-force per factor — the 6-digit code space is small (pentest H7).
  const factorCharge = await chargeRateLimit(`2fa:confirm:${factor_id}`, { max: 5, windowSecs: 900 });
  if (!factorCharge.admitted) {
    log.warn('2fa-confirm rate limit (factor)', { factor_id, ip: getClientIp(req) }, 'Auth');
    return res.status(429).json({ success: false, error: { code: 'RATE_LIMITED', message: 'Too many attempts. Please try again later.' } });
  }
  try {
    const challengeId = await challengeFactor(factor_id, token);
    const aal2 = await verifyFactor(factor_id, challengeId, code, token);
    // Enrolling a factor is not a sign-in: the "Keep me signed in" choice stands.
    const persistent = parseCookies(req)[REMEMBER_ME_COOKIE] === '1';
    setAuthCookies(res, { accessToken: aal2.access_token, refreshToken: aal2.refresh_token, expiresIn: aal2.expires_in, persistent });
    return res.status(200).json({ success: true });
  } catch (err) {
    // D9: no code was judged, so the attempt is handed back.
    if (await respondToAuthOutage(res, err, '2fa-confirm', () => refundRateLimit(`2fa:confirm:${factor_id}`, 1, factorCharge.windowStart))) return;
    if (err instanceof GotrueMfaError) {
      log.info('2fa-confirm failed', { status: err.status }, 'Auth');
      const errorCode = err.status === 422 ? 'INVALID_CODE' : 'CONFIRM_FAILED';
      return res.status(err.status === 422 ? 400 : err.status).json({
        success: false,
        error: { code: errorCode, message: 'Invalid verification code' },
      });
    }
    throw err;
  }
};

export default withCsrf(handler);
