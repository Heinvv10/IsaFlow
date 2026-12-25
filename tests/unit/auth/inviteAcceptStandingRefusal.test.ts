/**
 * POST /api/invitations/<t>/accept for an account a platform admin has switched off: after the password, 403
 * ACCOUNT_SUSPENDED, the session the sign-in opened logged out (scope local), no session cookie, nothing written,
 * the rate-limit charge handed back. When that logout fails the refusal stands unchanged and the failure goes to the
 * logger (never the console). An account in good standing is not logged out. The real-database path:
 * tests/integration/account-standing-invite-accept.int.test.ts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { accept, h, ran, tokens } from './inviteAccept.harness';
import { log } from '@/lib/logger';
import { refundRateLimit } from '@/lib/rateLimit';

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
    ['GoTrue refuses the logout', () => Object.assign(new Error('gotrue logout failed: 500'), { status: 500 })],
    ['GoTrue is unreachable', () => new TypeError('fetch failed')],
  ])('%s: the same 403, nothing kept, the failure logged (not on the console)', async (_, failure) => {
    h.standing = SWITCHED_OFF;
    h.logout.mockRejectedValue(failure());
    expectRefusedAndNothingKept(await accept('their-own-password'));
    expect(h.logout).toHaveBeenCalledExactlyOnceWith('issued-access', 'local');
    expect(log.warn).toHaveBeenCalledWith('invite accept: ending the refused session failed',
      expect.objectContaining({ inviteId: 'inv-1', error: expect.stringContaining(failure().message) }), 'auth');
    for (const spy of consoleCalls) expect(spy).not.toHaveBeenCalled();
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
