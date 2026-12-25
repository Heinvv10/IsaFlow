/**
 * GET /api/auth/2fa-status, POST /api/auth/2fa-confirm and POST /api/auth/2fa-disable refuse an account a platform
 * admin has switched off (users standing, userAccountStatus.ts) before they read, complete or remove a factor:
 * 403 ACCOUNT_SUSPENDED, no GoTrue call, no session cookie. An active account, and one with no users row yet (signed
 * up, not provisioned), reach GoTrue as before. A token whose signature fails is 401 without a lookup.
 * The real gate (refuseInactiveTokenAccount, requireActiveAccount) runs; only `sql` and GoTrue are stubs.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';
import { SignJWT } from 'jose';

const JWT_TEST = 'b'.repeat(40);
process.env.JWT_SECRET = JWT_TEST;

const db = vi.hoisted(() => ({ rows: [] as Record<string, unknown>[], calls: [] as unknown[][] }));
vi.mock('@/lib/neon', () => ({
  sql: vi.fn(async (_s: TemplateStringsArray, ...values: unknown[]) => { db.calls.push(values); return db.rows; }),
}));
vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('@/lib/auth/withCsrf', () => ({ withCsrf: (h: unknown) => h }));
vi.mock('@/lib/auth/impersonationGuard', () => ({ refuseImpersonatedSession: async () => false }));
vi.mock('@/lib/rateLimit', () => ({
  chargeRateLimit: async () => ({ admitted: true, charged: 1, windowStart: 0 }),
  refundRateLimit: async () => undefined,
  getClientIp: () => '127.0.0.1',
}));
const mfa = vi.hoisted(() => ({
  listFactors: vi.fn(async () => ({ totp: [] })),
  challengeFactor: vi.fn(async () => 'challenge-1'),
  verifyFactor: vi.fn(async () => ({ access_token: 'aal2', refresh_token: 'r2', expires_in: 3600 })),
  unenrollFactor: vi.fn(async () => undefined),
}));
vi.mock('@/lib/auth/gotrue-mfa', () => ({
  ...mfa,
  GotrueMfaError: class GotrueMfaError extends Error { status = 400; },
}));

import statusRoute from '../../../../pages/api/auth/2fa-status';
import confirmRoute from '../../../../pages/api/auth/2fa-confirm';
import disableRoute from '../../../../pages/api/auth/2fa-disable';

const USER = '22222222-2222-2222-2222-222222222222';
type Route = (req: NextApiRequest, res: NextApiResponse) => unknown;
const ROUTES: Array<[string, Route, 'GET' | 'POST', ReturnType<typeof vi.fn>]> = [
  ['2fa-status', statusRoute as unknown as Route, 'GET', mfa.listFactors],
  ['2fa-confirm', confirmRoute as unknown as Route, 'POST', mfa.challengeFactor],
  ['2fa-disable', disableRoute as unknown as Route, 'POST', mfa.challengeFactor],
];

const token = (secret = JWT_TEST) => new SignJWT({ role: 'authenticated', aal: 'aal1' })
  .setProtectedHeader({ alg: 'HS256' }).setSubject(USER).setExpirationTime('1h').sign(new TextEncoder().encode(secret));

async function call(route: Route, method: string, accessToken: string) {
  const headers = new Map<string, unknown>();
  const out = { status: 0, body: undefined as { error?: { code?: string } } | undefined };
  const res = {
    status(c: number) { out.status = c; return res; },
    json(b: { error?: { code?: string } }) { out.body = b; return res; },
    setHeader(k: string, v: unknown) { headers.set(k.toLowerCase(), v); return res; },
    getHeader(k: string) { return headers.get(k.toLowerCase()); },
  } as unknown as NextApiResponse;
  const req = {
    method, headers: { cookie: `sb-access-token=${accessToken}` }, body: { factor_id: 'f-1', code: '123456' },
    socket: { remoteAddress: '127.0.0.1' },
  } as unknown as NextApiRequest;
  await route(req, res);
  return { ...out, setCookie: ([] as unknown[]).concat(headers.get('set-cookie') ?? []).map(String) };
}

beforeEach(() => {
  vi.clearAllMocks();
  db.rows = [];
  db.calls = [];
});

describe.each(ROUTES)('%s', (_name, route, method, gotrue) => {
  it.each([
    ['is_active false', { is_active: false, status: 'active', suspended_at: null }],
    ["status 'suspended'", { is_active: true, status: 'suspended', suspended_at: null }],
    ['suspended_at set', { is_active: true, status: 'active', suspended_at: new Date() }],
  ])('a switched-off account (%s): 403, GoTrue untouched, no cookie', async (_s, row) => {
    db.rows = [row];
    const answer = await call(route, method, await token());
    expect(answer.status).toBe(403);
    expect(answer.body?.error?.code).toBe('ACCOUNT_SUSPENDED');
    expect(db.calls).toEqual([[USER]]);
    expect(gotrue).not.toHaveBeenCalled();
    expect(answer.setCookie).toEqual([]);
  });

  it.each([
    ['an active account', [{ is_active: true, status: 'active', suspended_at: null }]],
    ['an account with no users row yet', []],
  ])('%s: reaches GoTrue, 200', async (_s, rows) => {
    db.rows = rows;
    const answer = await call(route, method, await token());
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    expect(gotrue).toHaveBeenCalled();
  });

  it('a token whose signature fails: 401, no lookup, GoTrue untouched', async () => {
    const answer = await call(route, method, await token('c'.repeat(40)));
    expect(answer.status).toBe(401);
    expect(db.calls).toEqual([]);
    expect(gotrue).not.toHaveBeenCalled();
  });
});
