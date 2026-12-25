/**
 * POST /api/invitations/<t>/accept for an account a platform admin has switched off: after the password, 403
 * ACCOUNT_SUSPENDED, the session the sign-in opened logged out (scope local), no session cookie, nothing written,
 * the rate-limit charge handed back. When that logout fails the refusal stands unchanged and the failure goes to the
 * logger without the token (never the console). The other refusals after the sign-in (identity mismatch, a second
 * factor owed, the address held by another profile, the invitation gone meanwhile) end that session too. An account in good standing that is let in is not logged out. The
 * real-database path: tests/integration/account-standing-invite-accept.int.test.ts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { accept, h, ran, tokens } from './inviteAccept.harness';
import { log } from '@/lib/logger';
import { refundRateLimit } from '@/lib/rateLimit';
import { GoTrueLogoutError } from '@/lib/auth/gotrueErrors';

const SWITCHED_OFF = { is_active: false, status: 'active', suspended_at: null };
let consoleCalls: ReturnType<typeof vi.spyOn>[] = [];

beforeEach(() => {
  // An account that already signs in: the invitation names it, its own password proves it.
  h.invitation = { ...h.invitation!, gotrue_user_id: 'gt-held' };
  h.adminGetUser.mockResolvedValue({ id: 'gt-held', email: 'invitee@example.test', user_metadata: {}, email_confirmed_at: '2026-10-01T00:00:00Z' });
  h.signIn.mockResolvedValue({ ...tokens('gt-held'), access_token: 'issued-access' });
  consoleCalls = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
});
afterEach(() => { for (const spy of consoleCalls) spy.mockRestore(); });

function expectRefusedAndNothingKept(answer: Awaited<ReturnType<typeof accept>>) {
  expect([answer.status, answer.body.error?.code]).toEqual([403, 'ACCOUNT_SUSPENDED']);
  expect(h.setAuthCookies).not.toHaveBeenCalled();
  expect(h.setOnboardingDoneCookie).not.toHaveBeenCalled();
  expect(h.recordSignInSafely).not.toHaveBeenCalled();
  expect(ran(/INSERT INTO company_users/)).toBe(false);
  expect(ran(/SET accepted_at = now\(\)/)).toBe(false);
  expect(h.adminUpdateUser).not.toHaveBeenCalled();
  expect(refundRateLimit).toHaveBeenCalled();
}

describe('a switched-off account accepting an invitation', () => {
  it('403; the session its sign-in opened is logged out; nothing kept', async () => {
    h.standing = SWITCHED_OFF;
    expectRefusedAndNothingKept(await accept('their-own-password'));
    expect(h.logout).toHaveBeenCalledExactlyOnceWith('issued-access', 'local');
  });

  it.each([
    ['GoTrue refuses the logout', () => new GoTrueLogoutError(500, '{"msg":"bad bearer issued-access"}'), 'gotrue 500'],
    ['GoTrue is unreachable', () => new TypeError('fetch failed for issued-access'), 'TypeError'],
  ])('%s: the same 403, nothing kept, the failure logged without the token (not on the console)', async (_, failure, kind) => {
    h.standing = SWITCHED_OFF;
    h.logout.mockRejectedValue(failure());
    expectRefusedAndNothingKept(await accept('their-own-password'));
    expect(h.logout).toHaveBeenCalledExactlyOnceWith('issued-access', 'local');
    expect(log.warn).toHaveBeenCalledWith('invite accept: ending the refused session failed', { inviteId: 'inv-1', failure: kind }, 'Auth');
    expect(JSON.stringify(vi.mocked(log.warn).mock.calls)).not.toContain('issued-access');
    for (const spy of consoleCalls) expect(spy).not.toHaveBeenCalled();
  });
});

describe('the other refusals after the sign-in end that session too', () => {
  it('the sign-in answers as another account: 409, that session logged out', async () => {
    h.signIn.mockResolvedValue({ ...tokens('gt-someone-else'), access_token: 'issued-access' });
    const answer = await accept('their-own-password');
    expect([answer.status, answer.body.error?.code]).toEqual([409, 'IDENTITY_MISMATCH']);
    expect(h.logout).toHaveBeenCalledExactlyOnceWith('issued-access', 'local');
    expect(h.setAuthCookies).not.toHaveBeenCalled();
    expect(ran(/INSERT INTO company_users/)).toBe(false);
  });

  it('an account with a verified second factor: 401, that session logged out', async () => {
    h.listFactors.mockResolvedValue({ totp: [{ id: 'f-1', factor_type: 'totp', status: 'verified' }] });
    const answer = await accept('their-own-password');
    expect([answer.status, answer.body.error?.code]).toEqual([401, 'MFA_REQUIRED']);
    expect(h.logout).toHaveBeenCalledExactlyOnceWith('issued-access', 'local');
    expect(h.setAuthCookies).not.toHaveBeenCalled();
    expect(ran(/INSERT INTO company_users/)).toBe(false);
  });
});

describe('a refusal inside the transaction ends the sign-in session too', () => {
  it('the address is held by another profile: 409 EMAIL_IN_USE, rolled back, that session logged out', async () => {
    h.profileInsertFailure = Object.assign(new Error('duplicate key'), { code: '23505', constraint: 'users_email_lower_key' });
    const answer = await accept('their-own-password');
    expect([answer.status, answer.body.error?.code]).toEqual([409, 'EMAIL_IN_USE']);
    expect(ran(/^ROLLBACK$/)).toBe(true);
    expect(h.logout).toHaveBeenCalledExactlyOnceWith('issued-access', 'local');
    expect(h.setAuthCookies).not.toHaveBeenCalled();
  });

  it('the invitation was accepted, revoked or re-sent meanwhile: 410, rolled back, that session logged out', async () => {
    h.invitationStillPending = false;
    const answer = await accept('their-own-password');
    expect([answer.status, answer.body.error?.code]).toEqual([410, 'INVALID_OR_EXPIRED']);
    expect(ran(/^ROLLBACK$/)).toBe(true);
    expect(ran(/^COMMIT$/)).toBe(false);
    expect(h.logout).toHaveBeenCalledExactlyOnceWith('issued-access', 'local');
    expect(h.setAuthCookies).not.toHaveBeenCalled();
  });
});

describe('an account in good standing', () => {
  it.each([
    ['an active users row', { is_active: true, status: 'active', suspended_at: null }],
    ['no users row yet', null],
  ])('%s: 200, a session, no logout', async (_, standing) => {
    h.standing = standing;
    expect((await accept('their-own-password')).status).toBe(200);
    expect(h.setAuthCookies).toHaveBeenCalled();
    expect(h.logout).not.toHaveBeenCalled();
  });
});
