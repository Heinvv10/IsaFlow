/**
 * #1988: a handler answered 503 and the ROLLBACK then failed. Each request wrapper reports the driver's own error (rollbackError's
 * `failed`, never its box) to Sentry and the log, destroys the connection, and lets the 503 stand.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextApiResponse } from 'next';
import { pgTypesMock } from '../helpers/pgTypesMock';

const h = vi.hoisted(() => ({ boom: new Error('connection terminated'), capture: vi.fn(), error: vi.fn(), release: vi.fn() }));
const client = {
  query: async (text: string) => {
    if (/^\s*ROLLBACK/i.test(text)) throw h.boom;
    if (/FROM bank_feed_connections/i.test(text)) return { rows: [{ id: 'conn-1', company_id: 'company-1', bank_account_id: 'ba-1', provider: 'extension', is_active: true }] };
    if (/FROM (public\.)?(company_users|users)/i.test(text)) return { rows: [{ role: 'manager', account_user_id: 'user-1', is_active: true, status: 'active', suspended_at: null }] };
    return { rows: [] };
  },
  release: h.release,
};
vi.mock('pg', () => {
  class Pool { connect = async () => client; on = vi.fn(); end = vi.fn(); }
  return { default: { Pool, ...pgTypesMock() }, Pool, ...pgTypesMock() };
});
vi.mock('@sentry/nextjs', () => ({
  setTag: vi.fn(), setUser: vi.fn(), withIsolationScope: async (f: () => unknown) => f(),
  captureException: h.capture, metrics: { distribution: vi.fn() },
}));
vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: h.error, debug: vi.fn() } }));
vi.mock('@/lib/rateLimit', () => ({ checkRateLimit: vi.fn(async () => true), getClientIp: vi.fn(() => '10.0.0.1') }));
vi.mock('@/lib/auth/gotrue', async (o: () => Promise<object>) => ({ ...(await o()), verifyToken: async () => ({ sub: 'user-1' }) }));
vi.mock('@/lib/auth/personalAccessTokens', () => ({
  validatePat: async () => ({ patId: 'pat-1', userId: 'user-1', companyId: 'company-1', scopes: ['read:reports'] }),
}));
vi.mock('@/lib/auth/extensionJwt', () => ({
  verifyExtensionToken: async () => ({ userId: 'user-1', companyId: 'company-1', connectionId: 'conn-1', bankId: 'fnb' }),
}));

const { withAuth } = await import('@/lib/auth/withAuth');
const { runBearerRequest } = await import('@/lib/auth/bearerPipeline');
const { withExtensionToken } = await import('@/lib/auth/withExtensionToken');

const answer503 = async (_req: unknown, res: NextApiResponse) => { res.status(503).json({ success: false }); };
const wrappers: Array<[string, (res: NextApiResponse) => Promise<unknown>]> = [
  ['withAuth', async (res) => withAuth(answer503)({ url: '/api/t', headers: { cookie: 'sb-access-token=t; active_company_id=company-1' } } as never, res)],
  ['bearerPipeline', async (res) => runBearerRequest({ url: '/api/t', method: 'POST', headers: {} } as never, res, `pat_${'A'.repeat(32)}`, answer503)],
  ['withExtensionToken', async (res) => withExtensionToken(answer503 as never)({ headers: { authorization: 'Bearer ext_x' }, query: {} } as never, res)],
];

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('DATABASE_URL', 'postgresql://dummy@dummy/test');
  vi.stubEnv('SENTRY_ENABLED', 'true');
});

describe.each(wrappers)('%s', (name, run) => {
  it("reports the driver's own error, destroys the connection, and the 503 stands", async () => {
    const sent: number[] = [];
    const res = {
      statusCode: 200, headersSent: false,
      status(c: number) { this.statusCode = c; return this; },
      setHeader() { return this; }, getHeader() { return undefined; }, removeHeader() { return undefined; },
      json(b: unknown) { return this.end(JSON.stringify(b)); },
      end(_body?: string) { sent.push(this.statusCode); return this; },
    };
    await run(res as unknown as NextApiResponse);
    expect(sent).toEqual([503]);
    expect(h.capture).toHaveBeenCalledTimes(1);
    expect(h.capture.mock.calls[0]![0]).toBe(h.boom);
    const line = h.error.mock.calls.find((c) => c[0] === `${name}: transaction finalize failed after handler responded`);
    expect(line?.[1]).toMatchObject({ message: 'connection terminated', handlerFailed: true, connectionDestroyed: true });
    expect(h.release.mock.calls).toEqual([[true]]);
  });
});
