/**
 * #1988 round 2: the catches the census cannot fully guard (it does not see `instanceof`), driven with a rejection whose reads throw.
 * Each must give the answer an ordinary Error gives.
 */
import { EventEmitter } from 'node:events';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';
import pg from 'pg';

const m = vi.hoisted(() => ({
  signIn: vi.fn(), adminUpdateUser: vi.fn(), listFactors: vi.fn(), rotate: vi.fn(), recordFailure: vi.fn(), refund: vi.fn(),
  verifyPortalToken: vi.fn(), spawn: vi.fn(), adminGetUser: vi.fn(), consume: vi.fn(), findConsumed: vi.fn(), sql: vi.fn(), log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
type Actual = () => Promise<Record<string, unknown>>;
vi.mock('@/lib/logger', () => ({ log: m.log }));
vi.mock('child_process', async (o: Actual) => ({ ...(await o()), spawn: m.spawn }));
vi.mock('@/lib/auth/gotrue', async (o: Actual) => ({ ...(await o()), signIn: m.signIn, adminUpdateUser: m.adminUpdateUser }));
vi.mock('@/lib/auth/gotrue-mfa', async (o: Actual) => ({ ...(await o()), listFactors: m.listFactors }));
vi.mock('@/lib/auth/sessionRevocation', async (o: Actual) => ({ ...(await o()), rotateSessionRevokingOthers: m.rotate }));
vi.mock('@/lib/auth/accountLockout', () => ({ checkLockout: async () => ({ locked: false }), recordFailure: m.recordFailure, clearLockout: vi.fn() }));
vi.mock('@/lib/auth/portalJwt', async (o: Actual) => ({ ...(await o()), verifyPortalToken: m.verifyPortalToken }));
vi.mock('@/lib/auth/withUserAuth', () => ({ withUserAuth: (h: unknown) => h }));
vi.mock('@/lib/auth/withCsrf', () => ({ withCsrf: (h: unknown) => h }));
vi.mock('@/lib/auth/impersonationGuard', async (o: Actual) => ({ ...(await o()), refuseImpersonatedSession: async () => false }));
vi.mock('@/lib/rateLimit', async (o: Actual) => ({
  ...(await o()), withRateLimit: (h: unknown) => h, chargeRateLimit: async () => ({ admitted: true, windowStart: 1 }), refundRateLimit: m.refund,
}));
vi.mock('@/lib/neon', async (o: Actual) => ({ ...(await o()), sql: m.sql }));
vi.mock('@/lib/auth/gotrueAdminUser', async (o: Actual) => ({ ...(await o()), adminGetUser: m.adminGetUser }));
vi.mock('@/lib/auth/emailVerificationService', async (o: Actual) => ({ ...(await o()), consumeEmailVerificationToken: m.consume, findConsumedVerification: m.findConsumed }));

const login = (await import('../../../pages/api/auth/login')).default;
const changePassword = (await import('../../../pages/api/auth/change-password')).default;
const verifyEmail = (await import('../../../pages/api/auth/verify-email')).default;
const { withPortalAuth } = await import('@/lib/auth/portalAuth');
const { accountHasVerifiedFactor } = await import('@/lib/auth/inviteAccount');
const { GotrueMfaError } = await import('@/lib/auth/gotrue-mfa');
const { AuthUpstreamUnavailableError } = await import('@/lib/auth/authUpstream');
const { boundedPoolRead, SessionLookupBoundError, BOUNDED_CHECKOUT_MS } = await import('@/lib/auth/boundedPoolRead');
const { renderPdfPage } = await import('@/modules/accounting/services/bank/vlmPdfRender');

const throwing = <T extends object>(target: T, key: string): T =>
  Object.defineProperty(target, key, { get() { throw new Error(`reading ${key} threw`); } });
const revoked = (): unknown => { const r = Proxy.revocable(new Error('gone'), {}); r.revoke(); return r.proxy; };
const VALUES: Array<[string, () => unknown]> = [
  ['an ordinary Error', () => new Error('plain')],
  ['a throwing message', () => throwing(new Error('x'), 'message')],
  ['a revoked Proxy', revoked],
];

async function run(handler: unknown, body: unknown, extra: object = {}) {
  const answer = { status: 0, body: null as unknown };
  const res = {
    setHeader() { return this; }, getHeader() { return undefined; },
    status(code: number) { answer.status = code; return this; },
    json(b: unknown) { answer.body = b; return this; },
  } as unknown as NextApiResponse;
  const req = { method: 'POST', url: '/x', headers: {}, cookies: {}, socket: { remoteAddress: '127.0.0.1' }, user: { id: 'u1', email: 'a@b.test' }, body, ...extra };
  await (handler as (q: NextApiRequest, s: NextApiResponse) => Promise<unknown>)(req as unknown as NextApiRequest, res);
  return answer;
}

beforeEach(() => {
  vi.resetAllMocks();
  m.recordFailure.mockResolvedValue({ locked: false });
  m.sql.mockResolvedValue([]);
});
afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });

describe.each(VALUES)('%s', (_label, make) => {
  it('login: a refused sign-in is one failed attempt and a 401', async () => {
    m.signIn.mockRejectedValue(make());
    expect(await run(login, { email: 'a@b.test', password: 'synthetic' })).toMatchObject({ status: 401, body: { error: { code: 'INVALID_CREDENTIALS' } } });
    expect(m.recordFailure).toHaveBeenCalledTimes(1);
    expect(m.refund).not.toHaveBeenCalled();
  });
  it('login: a failed factor check fails closed, 503', async () => {
    m.signIn.mockResolvedValue({ access_token: 't', refresh_token: 'r', expires_in: 1, user: { id: 'u1', email: 'a@b.test' } });
    m.listFactors.mockRejectedValue(make());
    expect(await run(login, { email: 'a@b.test', password: 'synthetic' })).toMatchObject({ status: 503, body: { error: { code: 'MFA_CHECK_UNAVAILABLE' } } });
  });

  const change = { currentPassword: 'synthetic-old', newPassword: 'synthetic-new' };
  it('change-password: a refused re-auth is 400 and changes nothing', async () => {
    m.signIn.mockRejectedValue(make());
    expect(await run(changePassword, change)).toMatchObject({ status: 400, body: { error: { code: 'WRONG_PASSWORD' } } });
    expect(m.adminUpdateUser).not.toHaveBeenCalled();
  });
  it('change-password: an update failure that is not an outage is rethrown as it is', async () => {
    const err = make();
    m.adminUpdateUser.mockImplementation(async () => { throw err; });
    const got = await run(changePassword, change).then(() => ['answered'], (e: unknown) => [e]);
    expect(Object.is(got[0], err)).toBe(true);
  });
  it('change-password: an unreadable probe after an outage is unconfirmed, never "rejected"', async () => {
    m.signIn.mockResolvedValueOnce({}).mockRejectedValueOnce(make());
    m.adminUpdateUser.mockRejectedValue(new AuthUpstreamUnavailableError('down'));
    expect(await run(changePassword, change)).toMatchObject({ status: 503, body: { error: { code: 'PASSWORD_CHANGE_UNCONFIRMED' } } });
  });
  it('change-password: a failed revocation is reported, 500', async () => {
    m.rotate.mockRejectedValue(make());
    expect(await run(changePassword, change)).toMatchObject({ status: 500, body: { error: { code: 'SESSION_REVOKE_FAILED' } } });
  });

  /** verify-email with a client that answers everything; returns what it threw (boxed) or answered, and how the client was released. */
  async function runVerifyEmail() {
    vi.stubEnv('MIGRATION_ADMIN_DATABASE_URL', 'postgres://127.0.0.1:1/x');
    const release = vi.fn();
    const connect = vi.spyOn(pg.Pool.prototype, 'connect').mockImplementation((async () => ({ query: async () => ({ rows: [] }), release })) as never);
    try {
      const got = await run(verifyEmail, { token: 'a'.repeat(64) }).then((a) => ({ answered: a.status as number | null, threw: [] as unknown[] }), (e: unknown) => ({ answered: null, threw: [e] }));
      return { ...got, release };
    } finally { connect.mockRestore(); }
  }
  it('verify-email: a refused user look-up is rethrown as it is, the client released once', async () => {
    const err = make();
    m.consume.mockResolvedValue({ gotrueUserId: 'u1', pending: { email: 'a@b.test' } });
    m.adminGetUser.mockImplementation(async () => { throw err; });
    const { threw, release } = await runVerifyEmail();
    expect(threw).toHaveLength(1);
    expect(Object.is(threw[0], err)).toBe(true);
    expect(release.mock.calls).toEqual([[false]]);
  });
  it('verify-email: a refused confirmation on the retry path is rethrown as it is', async () => {
    const err = make();
    m.consume.mockResolvedValue(null);
    m.findConsumed.mockResolvedValue({ gotrueUserId: 'u1' });
    m.sql.mockResolvedValue([{ company_id: 'c1' }]);
    m.adminUpdateUser.mockImplementation(async () => { throw err; });
    const { threw } = await runVerifyEmail();
    expect(threw).toHaveLength(1);
    expect(Object.is(threw[0], err)).toBe(true);
  });

  it('withPortalAuth: 500, handler not run', async () => {
    m.verifyPortalToken.mockRejectedValue(make());
    const handler = vi.fn();
    expect(await run(withPortalAuth(handler), {}, { cookies: { portal_session: 't' } })).toMatchObject({ status: 500, body: { error: { code: 'PORTAL_AUTH_ERROR' } } });
    expect(handler).not.toHaveBeenCalled();
  });

  it('accountHasVerifiedFactor: rethrown as it is, never a pass', async () => {
    const err = make();
    m.listFactors.mockImplementation(async () => { throw err; });
    const got = await accountHasVerifiedFactor({ accessToken: 't' }).then((v) => [v], (e: unknown) => [e]);
    expect(Object.is(got[0], err)).toBe(true);
  });

  it('boundedPoolRead: a checkout that fails after the bound is logged, not an unhandled rejection', async () => {
    vi.useFakeTimers();
    let fail: (e: unknown) => void = () => undefined;
    const pool = { connect: () => new Promise((_ok, no) => { fail = no; }) } as unknown as pg.Pool;
    const read = expect(boundedPoolRead(pool, 'probe', 'SELECT 1', [])).rejects.toBeInstanceOf(SessionLookupBoundError);
    await vi.advanceTimersByTimeAsync(BOUNDED_CHECKOUT_MS + 1);
    await read;
    fail(make());
    await vi.advanceTimersByTimeAsync(1);
    expect(m.log.warn.mock.calls.map((c) => c[0])).toEqual(['probe: late checkout failed']);
  });

  describe('renderPdfPage', () => {
    let dir = '';
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'unreadable-gs-'));
      for (const name of ['prlimit', 'gs']) { writeFileSync(join(dir, name), ''); chmodSync(join(dir, name), 0o755); }
      vi.stubEnv('PATH', dir);
      vi.stubEnv('GS_APPARMOR_PROFILE', 'none');
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));
    const pdf = Buffer.from('%PDF-1.4');
    it('a spawn that throws it: null, logged', async () => {
      m.spawn.mockImplementation(() => { throw make(); });
      expect(await renderPdfPage(pdf, 1)).toBeNull();
      expect(m.log.warn.mock.calls.map((c) => c[0])).toContain('PDF render failed');
    });
    it("a child or stdin 'error' of it: null, logged", async () => {
      m.spawn.mockImplementation(() => {
        const stdin = Object.assign(new EventEmitter(), { end: () => undefined });
        const gs = Object.assign(new EventEmitter(), { stdin, stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => true });
        setImmediate(() => { stdin.emit('error', make()); gs.emit('error', make()); gs.stdout.emit('data', Buffer.from('\x89PNG', 'latin1')); gs.emit('close', 0, null); }); // only the 'error' fails it
        return gs;
      });
      expect(await renderPdfPage(pdf, 1)).toBeNull();
      expect(m.log.debug.mock.calls.map((c) => c[0])).toContain('gs stdin closed early');
      expect(m.log.warn.mock.calls.map((c) => c[0])).toContain('PDF render failed');
    });
  });
});

describe('accountHasVerifiedFactor: a GoTrue factor failure is an outage', () => {
  it.each([
    ['readable', () => new GotrueMfaError(500, 'x', null), '500'],
    ['an unreadable status', () => new Proxy(new GotrueMfaError(500, 'x', null), { get(t, k) { if (k === 'status') throw new Error('status'); return Reflect.get(t, k); } }), 'cannot be read'],
  ])('%s', async (_label, make, says) => {
    m.listFactors.mockRejectedValue(make());
    const got = await accountHasVerifiedFactor({ accessToken: 't' }).catch((e: unknown) => e);
    expect(got).toBeInstanceOf(AuthUpstreamUnavailableError);
    expect((got as Error).message).toContain(says);
  });
});
