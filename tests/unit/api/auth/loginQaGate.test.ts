/** POST /api/auth/login refuses a QA login on a server that is not dev/CI, as a wrong password, and counts it. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';

vi.mock('@/lib/rateLimit', () => ({
  withRateLimit: (h: unknown) => h, checkRateLimit: vi.fn(async () => true),
  chargeRateLimit: vi.fn(async () => ({ admitted: true, windowStart: null })), refundRateLimit: vi.fn(async () => undefined), getClientIp: () => '127.0.0.1',
}));
vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
const signIn = vi.fn();
const logout = vi.fn(async () => undefined);
vi.mock('@/lib/auth/gotrue', () => ({ signIn: (...a: unknown[]) => signIn(...a), logout: (...a: unknown[]) => logout(...a) }));
vi.mock('@/lib/auth/gotrue-mfa', () => ({ listFactors: vi.fn(async () => ({ totp: [] })), GotrueMfaError: class extends Error {} }));
const setAuthCookies = vi.fn();
vi.mock('@/lib/auth/cookies', () => ({ setAuthCookies: (...a: unknown[]) => setAuthCookies(...a), setActiveCompanyCookie: vi.fn(), setOnboardingDoneCookie: vi.fn(), setPendingMfaCookie: vi.fn(), setPendingRememberCookie: vi.fn() }));
const recordFailure = vi.fn(async () => ({ locked: false }));
vi.mock('@/lib/auth/accountLockout', () => ({ checkLockout: vi.fn(async () => ({ locked: false })), recordFailure: (...a: unknown[]) => recordFailure(...(a as [])), clearLockout: vi.fn() }));
let accountRows: Array<Record<string, unknown>> = [{ is_active: true, status: 'active', suspended_at: null }];
vi.mock('@/lib/neon', () => ({ sql: vi.fn(async (s: TemplateStringsArray) => (/FROM users/i.test(s.join('?')) ? accountRows : [])) }));
vi.mock('@/lib/auth/recordSignIn', () => ({ recordSignInSafely: vi.fn(async () => undefined) }));
vi.mock('@/lib/auth/liveCompanies', () => ({ pickInitialCompanyId: vi.fn(async () => null) }));

import loginHandler from '../../../../pages/api/auth/login';

function run(email: string) {
  const req = { method: 'POST', body: { email, password: 'pw' }, headers: {} } as unknown as NextApiRequest;
  const res = { statusCode: 0, body: undefined as unknown, status(c: number) { this.statusCode = c; return this; }, json(p: unknown) { this.body = p; return this; }, setHeader() { return this; } };
  return loginHandler(req, res as unknown as NextApiResponse).then(() => res);
}

beforeEach(() => {
  vi.clearAllMocks();
  accountRows = [{ is_active: true, status: 'active', suspended_at: null }];
  signIn.mockImplementation(async (email: string) => ({ access_token: 'a', refresh_token: 'r', expires_in: 3600, user: { id: 'user-1', email } }));
});
afterEach(() => { vi.unstubAllEnvs(); });

describe('login QA gate', () => {
  it('refuses a QA login on a production-database server before any cookie, and counts a failure', async () => {
    vi.stubEnv('DATABASE_URL', 'postgresql://p@127.0.0.1:5999/isaflow');
    const res = await run('golden-slot-1@isaflow.co.za');
    expect(res.statusCode).toBe(401);
    expect(setAuthCookies).not.toHaveBeenCalled();
    expect(recordFailure).toHaveBeenCalledOnce();
    expect(logout).toHaveBeenCalledWith('a', 'local'); // the session GoTrue issued for the right password is ended
  });
  it('a failing logout still answers 401 and counts the failure', async () => {
    vi.stubEnv('DATABASE_URL', 'postgresql://p@127.0.0.1:5999/isaflow');
    logout.mockRejectedValueOnce(new Error('gotrue down'));
    expect((await run('golden-slot-1@isaflow.co.za')).statusCode).toBe(401);
    expect(recordFailure).toHaveBeenCalledOnce();
  });
  it('ends the session even when counting the failure throws', async () => {
    vi.stubEnv('DATABASE_URL', 'postgresql://p@127.0.0.1:5999/isaflow');
    recordFailure.mockRejectedValueOnce(new Error('lockout store down'));
    await run('golden-slot-1@isaflow.co.za').catch(() => undefined);
    expect(logout).toHaveBeenCalledWith('a', 'local');
  });
  it('refuses on the email GoTrue returns too, when the typed address differs', async () => {
    vi.stubEnv('DATABASE_URL', 'postgresql://p@127.0.0.1:5999/isaflow');
    signIn.mockResolvedValueOnce({ access_token: 'a', refresh_token: 'r', expires_in: 3600, user: { id: 'user-1', email: 'golden-slot-1@isaflow.co.za' } });
    expect((await run('alias@example.com')).statusCode).toBe(401);
  });
  it('refuses before the standing check, so a suspended QA account on prod is a plain 401', async () => {
    vi.stubEnv('DATABASE_URL', 'postgresql://p@127.0.0.1:5999/isaflow');
    accountRows = [{ is_active: false, status: 'suspended', suspended_at: new Date() }];
    expect((await run('golden-slot-1@isaflow.co.za')).statusCode).toBe(401);
  });
  it('admits the same login on a dev server', async () => {
    vi.stubEnv('DATABASE_URL', 'postgresql://p@127.0.0.1:5999/isaflow_dev');
    for (const k of Object.keys(process.env)) if (k !== 'DATABASE_URL' && k.includes('DATABASE_URL')) vi.stubEnv(k, '');
    const res = await run('golden-slot-1@isaflow.co.za');
    expect(res.statusCode).toBe(200);
  });
  it('admits an ordinary login on a production-database server', async () => {
    vi.stubEnv('DATABASE_URL', 'postgresql://p@127.0.0.1:5999/isaflow');
    expect((await run('someone@example.com')).statusCode).toBe(200);
  });
});
