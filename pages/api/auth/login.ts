// pages/api/auth/login.ts
import type { NextApiHandler } from 'next';
import { signIn } from '@/lib/auth/gotrue';
import { endRefusedSession } from '@/lib/auth/endRefusedSession';
import { respondToAuthOutage } from '@/lib/auth/authUpstream';
import { listFactors, GotrueMfaError } from '@/lib/auth/gotrue-mfa';
import { setAuthCookies, setActiveCompanyCookie, setOnboardingDoneCookie, setPendingMfaCookie, setPendingRememberCookie } from '@/lib/auth/cookies';
import { checkLockout, recordFailure, clearLockout } from '@/lib/auth/accountLockout';
import { chargeRateLimit, refundRateLimit, getClientIp, withRateLimit } from '@/lib/rateLimit';
import { sql } from '@/lib/neon';
import { isActiveUserAccount, SUSPENDED_ACCOUNT_ERROR, type UserAccountRow } from '@/lib/auth/userAccountStatus';
import { pickInitialCompanyId } from '@/lib/auth/liveCompanies';
import { recordSignInSafely } from '@/lib/auth/recordSignIn';
import { log } from '@/lib/logger';
import { isInstance, messageProp } from '@/lib/thrownValue';
import { qaLoginRefused, QA_LOGIN_REFUSED } from '@/lib/auth/qaAccountGate';

const handler: NextApiHandler = async (req, res) => {
  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'POST required' } });
  }
  const { email, password, rememberMe } = req.body ?? {};
  if (typeof email !== 'string' || typeof password !== 'string') {
    return res.status(400).json({ success: false, error: { code: 'BAD_REQUEST', message: 'email and password required' } });
  }
  // PRD-10 Layer 1: default true matches Sage Cloud parity.
  const persistent = rememberMe !== false;

  const cleanEmail = email.toLowerCase().trim();
  const ip = getClientIp(req);

  const lockout = await checkLockout(cleanEmail, ip);
  if (lockout.locked) {
    res.setHeader('Retry-After', String(lockout.retryAfterSecs));
    log.warn('login blocked by lockout', { email: cleanEmail, ip, retryAfter: lockout.retryAfterSecs }, 'Auth');
    return res.status(423).json({
      success: false,
      error: { code: 'ACCOUNT_LOCKED', message: 'Too many failed attempts. Try again later.' },
    });
  }

  const emailCharge = await chargeRateLimit(`login:email:${cleanEmail}`, { max: 10, windowSecs: 900 });
  if (!emailCharge.admitted) {
    log.warn('login rate limit (email)', { email: cleanEmail, ip }, 'Auth');
    return res.status(429).json({ success: false, error: { code: 'RATE_LIMITED', message: 'Too many attempts. Please try again later.' } });
  }

  let token;
  try {
    token = await signIn(cleanEmail, password);
  } catch (err) {
    // D9: GoTrue could not answer, so the password was never judged: not a failed attempt, and the per-email
    // attempt is handed back. (An outage AFTER a successful signIn, at listFactors, keeps its charge.)
    if (await respondToAuthOutage(res, err, 'login', () => refundRateLimit(`login:email:${cleanEmail}`, 1, emailCharge.windowStart))) return;
    const failure = await recordFailure(cleanEmail, ip);
    log.info('login failed', { email, message: isInstance(err, Error) ? messageProp(err) : 'unknown', locked: failure.locked }, 'Auth');
    if (failure.locked) {
      res.setHeader('Retry-After', String(failure.retryAfterSecs));
      log.warn('account locked', { email: cleanEmail, ip, retryAfter: failure.retryAfterSecs }, 'Auth');
      return res.status(423).json({
        success: false,
        error: { code: 'ACCOUNT_LOCKED', message: 'Too many failed attempts. Try again later.' },
      });
    }
    return res.status(401).json({ success: false, error: { code: 'INVALID_CREDENTIALS', message: 'Invalid email or password' } });
  }

  // A QA/test login on a server that is not dev/CI is refused as a wrong password (no standing is revealed), and counts as one.
  if (qaLoginRefused(cleanEmail) || qaLoginRefused(token.user.email ?? '')) {
    // The password was right, so GoTrue issued a session: end it first, whatever else fails, then count the failure.
    await endRefusedSession(token.access_token, 'login', { userId: token.user.id });
    await recordFailure(cleanEmail, ip);
    log.warn('login refused: QA account, and not every *DATABASE_URL of this server names isaflow_dev or isaflow_golden', { userId: token.user.id, ip }, 'Auth');
    return res.status(401).json({ success: false, error: { ...QA_LOGIN_REFUSED } });
  }

  // Account-standing gate. Placed AFTER signIn (so we only ever reveal
  // standing to someone who already proved the password) and BEFORE the MFA
  // branch (a closed account should not be walked through a 2FA challenge).
  //
  // Disclosure: the explicit ACCOUNT_SUSPENDED message is deliberate and costs
  // nothing. Reaching this line requires a correct password, so the caller has
  // already established the account exists — an "invalid credentials" fudge
  // would hide nothing from an attacker while leaving a suspended legitimate
  // user with no idea why they are stuck.
  //
  // Not an existence check: registration creates the GoTrue identity before
  // tenantProvisioningService INSERTs into public.users, so a missing row means
  // "not provisioned yet", not "revoked".
  const accountRows = await sql<UserAccountRow>`
    SELECT is_active, status, suspended_at
    FROM users
    WHERE id = ${token.user.id}
    LIMIT 1
  `;
  const account = accountRows[0];
  if (account && !isActiveUserAccount(account)) {
    log.warn('login refused — account not in good standing', { userId: token.user.id, email: cleanEmail, ip }, 'Auth');
    // The session signIn just opened is never handed out: end it (that session only; endRefusedSession.ts).
    await endRefusedSession(token.access_token, 'login', { userId: token.user.id });
    return res.status(403).json({ success: false, error: { ...SUSPENDED_ACCOUNT_ERROR } });
  }

  // MFA gate: if the user has any verified factor, withhold cookies and ask for a code.
  // Fail-closed on GoTrue error per spec — do not silently log in.
  let verified;
  try {
    const factors = await listFactors(token.access_token);
    verified = factors.totp.filter((f) => f.status === 'verified');
  } catch (err) {
    log.error('login: listFactors failed — failing closed', { message: isInstance(err, Error) ? messageProp(err) : 'unknown' }, 'Auth');
    // The session signIn opened is never handed out: end it (that session only; endRefusedSession.ts).
    await endRefusedSession(token.access_token, 'login', { userId: token.user.id });
    if (isInstance(err, GotrueMfaError)) {
      return res.status(503).json({ success: false, error: { code: 'MFA_CHECK_UNAVAILABLE', message: 'Sign-in temporarily unavailable. Please try again.' } });
    }
    return res.status(503).json({ success: false, error: { code: 'MFA_CHECK_UNAVAILABLE', message: 'Sign-in temporarily unavailable. Please try again.' } });
  }

  if (verified.length > 0) {
    // Pentest H6: pending_token is now a short-lived HttpOnly cookie.
    // Returning it in the response body exposes it to XSS / extensions.
    setPendingMfaCookie(res, token.access_token);
    // PRD-10: carry rememberMe through the 2FA round-trip.
    setPendingRememberCookie(res, persistent);
    return res.status(200).json({
      success: true,
      data: {
        requires_2fa: true,
        factor_id: verified[0]!.id,
      },
    });
  }

  // No MFA — set cookies and sign in directly.
  await clearLockout(cleanEmail, ip);
  // The cookie may only name a company withAuth will still admit: a default
  // company an admin soft-deleted used to be chosen here and 403'd every later
  // request (incident 2026-10-16). pickInitialCompanyId falls back to the next
  // live membership (default first, then oldest) and returns null when the
  // user has none, in which case no active-company cookie is set at all.
  const activeCompanyId = await pickInitialCompanyId(token.user.id);

  setAuthCookies(res, {
    accessToken: token.access_token,
    refreshToken: token.refresh_token,
    expiresIn: token.expires_in,
    persistent,
  });
  if (activeCompanyId) {
    setActiveCompanyCookie(res, activeCompanyId);
    setOnboardingDoneCookie(res);
  }
  void recordSignInSafely(token.user.id, 'login');

  return res.status(200).json({
    success: true,
    data: {
      user: { id: token.user.id, email: token.user.email },
      activeCompanyId,
    },
  });
};

export default withRateLimit(handler, { max: 20, windowSecs: 900 }, 'login');
