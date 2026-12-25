/**
 * The grantee's account status on POST /api/oauth/token (src/lib/auth/oauthGranteeStatus.ts, called from oauth.ts).
 *
 * invalid_grant only for an account read and found switched off: a connected app may drop the connection for good
 * on it. A status that cannot be read (a database error, no row) throws a plain error, which the route answers 5xx,
 * and no token is written. The transaction rollback that keeps the code and the refresh token valid is proven on a
 * real database in tests/integration/oauth-token-account-status.int.test.ts.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { adminQueryMock } = vi.hoisted(() => ({ adminQueryMock: vi.fn() }));
vi.mock('@/lib/auth/migrationAdminPool', () => ({
  migrationAdminPool: () => ({ query: adminQueryMock }),
  migrationAdminTx: (_label: string, fn: (c: unknown) => unknown) => fn({ query: adminQueryMock }),
}));
vi.mock('@/lib/neon', () => {
  const sqlFn = Object.assign(vi.fn(), { transaction: vi.fn() });
  return { sql: sqlFn, withTransaction: vi.fn((cb: (tx: typeof sqlFn) => unknown) => cb(sqlFn)) };
});
vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));

import { exchangeCode, refreshAccessToken, OauthExchangeError } from '@/lib/auth/oauth';
import { mockSqlOnce, resetSqlMock } from './helpers';

const APP_ID = '44444444-4444-4444-4444-444444444444';
const USER_ID = 'user-gotrue-1';
const GRANT = { id: '55555555-5555-5555-5555-555555555555', user_id: USER_ID,
  company_id: '22222222-2222-2222-2222-222222222222', scopes: ['read:reports', 'offline_access'] };
const ACTIVE = { is_active: true, status: 'active', suspended_at: null };

type Answer = () => Promise<{ rows: unknown[] }>;
const STATUS_READ = 'FROM public.users';
let statusAnswer: Answer;

beforeEach(() => {
  resetSqlMock();
  adminQueryMock.mockReset();
  statusAnswer = async () => ({ rows: [ACTIVE] });
  // Call 0 is the code's consume or the rotation (it returns the grant); the status read answers `statusAnswer`.
  adminQueryMock.mockImplementation(async (text: string) => {
    if (text.includes(STATUS_READ)) return statusAnswer();
    if (adminQueryMock.mock.calls.length === 1) return { rows: [GRANT], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  });
});

const exchange = () => {
  mockSqlOnce([{ '?column?': 1 }]); // the service-pool pre-read finds the code
  return exchangeCode({ code: `oac_${'C'.repeat(32)}`, redirectUri: 'https://client.example/callback',
    codeVerifier: 'verifier-string-with-plenty-of-entropy-0123456789', oauthAppId: APP_ID });
};
const refresh = () => {
  mockSqlOnce([{ id: APP_ID }]);    // client lookup
  mockSqlOnce([{ '?column?': 1 }]); // the presented hash is a grant's
  return refreshAccessToken({ refreshToken: `ort_${'R'.repeat(32)}`, clientId: 'client_abc123' });
};
const GRANTS = [['the code exchange', exchange], ['the refresh', refresh]] as const;
const statements = () => adminQueryMock.mock.calls.map((c) => String(c[0]));

describe.each(GRANTS)('%s: the grantee account status', (_name, run) => {
  it('active: tokens are issued', async () => {
    await expect(run()).resolves.toMatchObject({ accessToken: expect.stringMatching(/^oat_/) });
  });

  it('read and found switched off: invalid_grant, no token written', async () => {
    statusAnswer = async () => ({ rows: [{ ...ACTIVE, suspended_at: new Date() }] });
    await expect(run()).rejects.toThrowError(expect.objectContaining({ code: 'invalid_grant' }));
    expect(statements()).toHaveLength(2);
  });

  it('the read fails (database error): that error, never invalid_grant; no token written, no grant revoked', async () => {
    const dbError = Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' });
    statusAnswer = async () => { throw dbError; };
    const err = await run().then(() => null, (e: unknown) => e);
    expect(err).toBe(dbError);
    expect(err).not.toBeInstanceOf(OauthExchangeError);
    expect(statements()).toHaveLength(2);
  });

  it('no row: a plain error (5xx), never invalid_grant; no token written, no grant revoked', async () => {
    statusAnswer = async () => ({ rows: [] });
    const err = await run().then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(OauthExchangeError);
    expect(statements()).toHaveLength(2);
  });
});
