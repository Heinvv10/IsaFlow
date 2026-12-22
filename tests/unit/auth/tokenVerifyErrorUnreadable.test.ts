/**
 * #1988: a token check that rejects with a value whose reads throw (a throwing `message` or `code` getter, a revoked Proxy) is still
 * answered: 401 with the cookies cleared, or 503 with them kept when it is an outage. The three reads in each catch (the outage check,
 * the log, the cookie choice) are all exercised: before the fix each could throw out of the catch and replace the answer.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';
import pg from 'pg';

const mocks = vi.hoisted(() => ({ verifyToken: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('@sentry/nextjs', () => ({ setTag: vi.fn(), setUser: vi.fn(), captureException: vi.fn(), withScope: vi.fn() }));
vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), warn: mocks.warn, error: mocks.error, debug: vi.fn() } }));
vi.mock('@/lib/auth/withPlatformAdmin.pools', () => ({ getAppPool: vi.fn(), getPlatformAdminPool: vi.fn() }));
vi.mock('@/lib/rateLimit', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()), withRateLimit: (h: unknown) => h, // the limiter's own store is not under test
}));
vi.mock('@/lib/auth/gotrue', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()), verifyToken: mocks.verifyToken,
}));

const { withAuth } = await import('@/lib/auth/withAuth');
const { withUserAuth } = await import('@/lib/auth/withUserAuth');
const { withPlatformAdmin } = await import('@/lib/auth/withPlatformAdmin');
const { getUserFromRequest, requireAuth } = await import('@/lib/auth/app-router');
const { AuthUpstreamUnavailableError, callAuthUpstream, respondToAuthOutage } = await import('@/lib/auth/authUpstream');
const { ImpersonationForbiddenError, respondIfImpersonationForbidden } = await import('@/lib/auth/impersonationGuard');
const { isSessionAlreadyGone, GoTrueLogoutError } = await import('@/lib/auth/gotrueErrors');
const { isUsersEmailTaken } = await import('@/lib/auth/usersEmailUnique');
const { UNREADABLE, isInstance } = await import('@/lib/thrownValue');
const { createSql, withTransactionPg } = await import('../../../scripts/_pg');
const verifyEmail = (await import('../../../pages/api/auth/verify-email')).default;

const throwing = <T extends object>(target: T, key: string): T =>
  Object.defineProperty(target, key, { get() { throw new Error(`reading ${key} threw`); } });
const revoked = (): unknown => { const r = Proxy.revocable(new Error('gone'), {}); r.revoke(); return r.proxy; };
const HOSTILE: Array<[string, () => unknown]> = [
  ['a throwing message', () => throwing(new Error('x'), 'message')],
  ['a throwing code', () => throwing(new Error('x'), 'code')],
  ['a revoked Proxy', revoked],
  ['a null-prototype object', () => Object.create(null)],
];

type Wrapper = (h: () => unknown) => (req: NextApiRequest, res: NextApiResponse) => Promise<unknown>;
const WRAPPERS: Array<[string, Wrapper]> = [
  ['withAuth', withAuth as unknown as Wrapper],
  ['withUserAuth', withUserAuth as unknown as Wrapper],
  ['withPlatformAdmin', withPlatformAdmin as unknown as Wrapper],
];

function fakeRes() {
  const headers: Record<string, unknown> = {};
  const answer = { status: 0, body: null as unknown, headers };
  const res = {
    statusCode: 200, headersSent: false,
    setHeader(k: string, v: unknown) { headers[k.toLowerCase()] = v; return this; },
    getHeader(k: string) { return headers[k.toLowerCase()]; },
    status(code: number) { answer.status = code; return this; },
    json(body: unknown) { answer.body = body; return this; },
  } as unknown as NextApiResponse;
  return { res, answer };
}
async function call(wrap: Wrapper) {
  const { res, answer } = fakeRes();
  const cookie = 'sb-access-token=t; sb-refresh-token=live; active_company_id=00000000-0000-0000-0000-000000000001';
  await wrap(() => { throw new Error('the handler must not run'); })({ url: '/api/x', method: 'GET', headers: { cookie } } as unknown as NextApiRequest, res);
  const cleared = ([] as unknown[]).concat(answer.headers['set-cookie'] ?? []).map(String)
    .filter((c) => /Max-Age=0/.test(c)).map((c) => c.slice(0, c.indexOf('=')));
  return { ...answer, cleared };
}

beforeEach(() => { mocks.verifyToken.mockReset(); mocks.warn.mockClear(); mocks.error.mockClear(); });

describe.each(WRAPPERS)('%s: a token check rejecting with an unreadable value', (name, wrap) => {
  it.each(HOSTILE)('%s: 401, logged, every auth cookie cleared', async (_label, make) => {
    mocks.verifyToken.mockRejectedValue(make());
    const answer = await call(wrap);
    expect(answer.status).toBe(401);
    expect(answer.body).toMatchObject({ error: { code: 'INVALID_TOKEN' } });
    expect(answer.cleared).toEqual(expect.arrayContaining(['sb-access-token', 'sb-refresh-token']));
    expect(mocks.warn.mock.calls.map((c) => c[0])).toContain(`${name}: invalid token`);
  });
  it('an outage whose message throws: 503, cookies kept', async () => {
    mocks.verifyToken.mockRejectedValue(throwing(new AuthUpstreamUnavailableError('down'), 'message'));
    const answer = await call(wrap);
    expect(answer.status).toBe(503);
    expect(answer.cleared).toEqual([]);
    expect(mocks.warn).toHaveBeenCalledWith(`${name}: auth provider unavailable`, { message: UNREADABLE }, 'Auth');
  });
});

describe('app-router', () => {
  const req = { cookies: { get: () => ({ value: 't' }) }, headers: { get: () => null } } as never;
  it.each(HOSTILE)('%s: no user, 401', async (_label, make) => {
    mocks.verifyToken.mockRejectedValue(make());
    expect(await getUserFromRequest(req)).toBeNull();
    expect((await requireAuth(req))[1]?.status).toBe(401);
  });
  it('an outage is still 503', async () => {
    mocks.verifyToken.mockRejectedValue(new AuthUpstreamUnavailableError('down'));
    expect((await requireAuth(req))[1]?.status).toBe(503);
  });
});

describe('the classifiers and helpers never throw, and still answer a readable value', () => {
  it.each(HOSTILE)('%s', async (_label, make) => {
    expect(isSessionAlreadyGone(make())).toBe(false);
    expect(isUsersEmailTaken(make())).toBe(false);
    expect(respondIfImpersonationForbidden(fakeRes().res, make())).toBe(false);
    expect(isInstance(make(), AuthUpstreamUnavailableError)).toBe(false);
    await expect(callAuthUpstream('gotrue', () => Promise.reject(make()))).rejects.toBeInstanceOf(AuthUpstreamUnavailableError);
    const { res, answer } = fakeRes();
    expect(await respondToAuthOutage(res, new AuthUpstreamUnavailableError('down'), 'x', () => Promise.reject(make()))).toBe(true);
    expect(answer.status).toBe(503);
  });
  it('readable values classify as before', () => {
    expect(isSessionAlreadyGone(new GoTrueLogoutError(403, '{"error_code":"session_not_found"}'))).toBe(true);
    expect(isUsersEmailTaken({ code: '23505', constraint: 'users_email_key' })).toBe(true);
    expect(isUsersEmailTaken({ code: '23505', constraint: 'other' })).toBe(false);
    expect(isUsersEmailTaken(null)).toBe(false);
    expect(respondIfImpersonationForbidden(fakeRes().res, new ImpersonationForbiddenError())).toBe(true);
  });
});

describe('respondToAuthOutage classifies once', () => {
  it.each(HOSTILE)('%s: not an outage, no refund, nothing answered', async (_label, make) => {
    const refund = vi.fn(async () => undefined);
    const { res, answer } = fakeRes();
    expect(await respondToAuthOutage(res, make(), 'x', refund)).toBe(false);
    expect(refund).not.toHaveBeenCalled();
    expect(answer.status).toBe(0);
  });
  it('a value that is an outage only the first time it is asked: refunded once AND answered 503', async () => {
    let asked = 0;
    const flips = new Proxy(new AuthUpstreamUnavailableError('down'), {
      getPrototypeOf(t) { asked += 1; if (asked > 1) throw new Error('second ask'); return Reflect.getPrototypeOf(t); },
    });
    const refund = vi.fn(async () => undefined);
    const { res, answer } = fakeRes();
    expect(await respondToAuthOutage(res, flips, 'x', refund)).toBe(true);
    expect(refund).toHaveBeenCalledTimes(1);
    expect(answer.status).toBe(503);
  });
});

describe("the pool 'error' listeners outside src/lib", () => {
  /** Runs `use` with every pool's connect refused; returns the 'error' listeners it registered. */
  async function listeners(use: () => unknown): Promise<Array<(e: unknown) => void>> {
    vi.stubEnv('MIGRATION_ADMIN_DATABASE_URL', 'postgres://127.0.0.1:1/x');
    const on = vi.spyOn(pg.Pool.prototype, 'on');
    const connect = vi.spyOn(pg.Pool.prototype, 'connect').mockImplementation(() => Promise.reject(new Error('refused')));
    try {
      await Promise.resolve(use()).catch(() => undefined); // the refused connect
      return on.mock.calls.filter((c) => (c[0] as string) === 'error').map((c) => c[1] as unknown as (e: unknown) => void);
    } finally { on.mockRestore(); connect.mockRestore(); vi.unstubAllEnvs(); }
  }
  const post = { method: 'POST', url: '/api/auth/verify-email', headers: {}, body: { token: 'a'.repeat(64) }, socket: { remoteAddress: '127.0.0.1' } };
  it.each([
    ['createSql', 'scripts/_pg pool error', () => { createSql('postgres://127.0.0.1:1/one'); }],
    ['withTransactionPg', 'scripts/_pg pool error', () => withTransactionPg(async () => 1, 'postgres://127.0.0.1:1/two')],
    ['verify-email', 'verify-email pool error', () => verifyEmail(post as unknown as NextApiRequest, fakeRes().res)],
  ] as Array<[string, string, () => unknown]>)('%s: an unreadable error is logged, not thrown', async (_label, line, use) => {
    const found = await listeners(use);
    expect(found.length).toBeGreaterThan(0);
    mocks.warn.mockClear();
    for (const listener of found) for (const [, make] of HOSTILE) expect(() => listener(make())).not.toThrow();
    expect(mocks.warn.mock.calls.filter((c) => c[0] === line)).toHaveLength(HOSTILE.length);
  });
});
