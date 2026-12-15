/**
 * Dual-auth wrapper — error-path and rate-limit edges (MCP Phase 0, Task 0.5
 * review fixes). Complements withBearerOrCookieAuth.test.ts (300-line cap).
 *
 * Branches under test (src/lib/auth/withBearerOrCookieAuth.ts):
 *  - AUTO_RATE_LIMIT mirror: reports-* route + exhausted bucket → 429 + ROLLBACK
 *  - membership query 22P02 (invalid uuid cast — forged/stale PAT) → 403
 *  - membership query real DB error → ROLLBACK + release, answered 500 (R-159: not rethrown)
 *  - handler throw → ROLLBACK (never COMMIT) + release, answered 500 (R-159: not rethrown)
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { pgTypesMock } from '../helpers/pgTypesMock';
import type { NextApiResponse } from 'next';

const h = vi.hoisted(() => {
  const clientQuery = vi.fn();
  const client = { query: clientQuery, release: vi.fn() };
  const connect = vi.fn(async () => client);
  return { client, clientQuery, connect };
});

vi.mock('pg', () => ({
  default: {
    ...pgTypesMock(),
    Pool: class {
      connect = h.connect;
      on = vi.fn();
    },
  },
}));

vi.mock('@/lib/neon', () => {
  const sqlFn = Object.assign(vi.fn().mockResolvedValue([]), { transaction: vi.fn() });
  return {
    sql: sqlFn,
    withTransaction: vi.fn((cb: (tx: typeof sqlFn) => unknown) => cb(sqlFn)),
  };
});

vi.mock('@/lib/logger', () => ({
  log: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

vi.mock('@/lib/auth/withAuth', () => ({
  withAuth: vi.fn(() => vi.fn()),
}));

vi.mock('@/lib/auth/personalAccessTokens', () => ({
  validatePat: vi.fn(),
}));

vi.mock('@/lib/auth/oauth', () => ({
  validateOauthAccessToken: vi.fn(),
}));

vi.mock('@/lib/als', () => ({
  als: { run: vi.fn((_store: unknown, cb: () => unknown) => cb()) },
}));

vi.mock('@/lib/rateLimit', () => ({
  checkRateLimit: vi.fn(async () => true),
  getClientIp: vi.fn(() => '10.0.0.1'),
}));

vi.mock('@sentry/nextjs', () => ({
  withIsolationScope: vi.fn(async (cb: () => unknown) => cb()),
  setTag: vi.fn(),
}));

vi.mock('@/lib/sentry/tags', () => ({
  setTenantTags: vi.fn(),
  sanitizeRoute: vi.fn((r: string) => r),
}));

import { checkRateLimit } from '@/lib/rateLimit';
import { validatePat } from '@/lib/auth/personalAccessTokens';
import { withBearerOrCookieAuth } from '@/lib/auth/withBearerOrCookieAuth';
import { log } from '@/lib/logger';

const USER_ID = 'user-gotrue-1';
const COMPANY_ID = '22222222-2222-2222-2222-222222222222';
const PAT_ID = '33333333-3333-3333-3333-333333333333';
const RAW = `pat_${'A'.repeat(32)}`;

process.env.DATABASE_URL ||= 'postgres://unit-test-not-used';

interface FakeRes extends NextApiResponse {
  statusCode: number;
  body?: { success: boolean; error?: { code: string; message: string } };
  headers: Record<string, unknown>;
}

function makeReq(url: string): Record<string, unknown> {
  return { headers: { authorization: `Bearer ${RAW}` }, url, method: 'GET' };
}

function makeRes(): FakeRes {
  const res = {
    statusCode: 200,
    headers: {} as Record<string, unknown>,
    headersSent: false,
    setHeader(k: string, v: unknown) { res.headers[k] = v; return res; },
    removeHeader(k: string) { delete res.headers[k]; },
    status(c: number) { res.statusCode = c; return res; },
    json(b: unknown) { (res as { body?: unknown }).body = b; return res; },
    end(...args: unknown[]) {
      if (args.length && typeof args[0] === 'string') { (res as { body?: unknown }).body = args[0]; }
      (res as { ended?: boolean }).ended = true;
      return res;
    },
  };
  return res as unknown as FakeRes;
}

let membershipImpl: () => Promise<{ rows: Array<{ role: string; account_user_id: string | null; is_active: boolean | null; status: string | null; suspended_at: Date | null }> }>;

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.SENTRY_ENABLED;
  vi.mocked(validatePat).mockResolvedValue({
    patId: PAT_ID, userId: USER_ID, companyId: COMPANY_ID, scopes: ['read:reports'],
  });
  vi.mocked(checkRateLimit).mockResolvedValue(true);
  membershipImpl = async () => ({ rows: [{ role: 'member', account_user_id: USER_ID, is_active: true, status: 'active', suspended_at: null }] });
  h.clientQuery.mockImplementation(async (text: unknown) => {
    if (typeof text === 'string' && text.includes('company_users')) return membershipImpl();
    return { rows: [] };
  });
});

function issuedStatements(): string[] {
  return h.clientQuery.mock.calls.map((c) => String(c[0]));
}

describe('AUTO_RATE_LIMIT mirror', () => {
  it('reports-* route with exhausted bucket → 429 + ROLLBACK, handler never runs', async () => {
    vi.mocked(checkRateLimit).mockResolvedValue(false);
    const handler = vi.fn();
    const res = makeRes();
    await withBearerOrCookieAuth(handler)(
      makeReq('/api/accounting/reports-trial-balance?asAt=2026-07-18') as never, res,
    );

    expect(checkRateLimit).toHaveBeenCalledWith(
      `reports:${COMPANY_ID}`,
      { max: 60, windowSecs: 60 },
    );
    expect(res.statusCode).toBe(429);
    expect(res.body?.error?.code).toBe('RATE_LIMITED');
    expect(handler).not.toHaveBeenCalled();
    expect(issuedStatements()).toContain('ROLLBACK');
    expect(issuedStatements()).not.toContain('COMMIT');
  });

  it('non-reports route skips the limiter entirely', async () => {
    const handler = vi.fn(async (_req: unknown, res: FakeRes) => { res.status(200).json({ ok: true } as never); });
    const res = makeRes();
    await withBearerOrCookieAuth(handler)(makeReq('/api/mcp') as never, res);
    expect(checkRateLimit).not.toHaveBeenCalled();
    expect(handler).toHaveBeenCalledTimes(1);
  });
});

describe('membership query error classification', () => {
  it('22P02 uuid-cast error (forged/stale PAT) → 403 FORBIDDEN, not a 500', async () => {
    membershipImpl = async () => {
      throw Object.assign(new Error('invalid input syntax for type uuid'), { code: '22P02' });
    };
    const handler = vi.fn();
    const res = makeRes();
    await withBearerOrCookieAuth(handler)(makeReq('/api/mcp') as never, res);

    expect(res.statusCode).toBe(403);
    expect(res.body?.error?.code).toBe('FORBIDDEN');
    expect(handler).not.toHaveBeenCalled();
    expect(issuedStatements()).toContain('ROLLBACK');
  });

  it('real DB error (timeout etc.) is answered 500, not 403, with ROLLBACK + release', async () => {
    membershipImpl = async () => { throw new Error('connection timeout'); };
    const handler = vi.fn();
    const res = makeRes();
    await expect(
      withBearerOrCookieAuth(handler)(makeReq('/api/mcp') as never, res),
    ).resolves.toBeUndefined();

    expect(res.statusCode).toBe(500);
    expect((res as { body?: unknown }).body).toMatchObject({ success: false, code: 'INTERNAL_SERVER_ERROR' });

    expect(handler).not.toHaveBeenCalled();
    expect(issuedStatements()).toContain('ROLLBACK');
    expect(issuedStatements()).not.toContain('COMMIT');
    expect(h.client.release).toHaveBeenCalledTimes(1);
  });
});

describe('membership query error with an unreadable code (#1967)', () => {
  it('is answered 500 with ROLLBACK + release, never a 403 and never a crash in the catch', async () => {
    membershipImpl = async () => {
      const e = new Error('boom');
      Object.defineProperty(e, 'code', { get() { throw new Error('code getter'); } });
      throw e;
    };
    const handler = vi.fn();
    const res = makeRes();
    await expect(withBearerOrCookieAuth(handler)(makeReq('/api/mcp') as never, res)).resolves.toBeUndefined();

    expect(res.statusCode).toBe(500);
    expect(handler).not.toHaveBeenCalled();
    expect(issuedStatements()).toContain('ROLLBACK');
    expect(h.client.release).toHaveBeenCalledTimes(1);
    // The 500 report is about the original error, not one thrown by reading its code here. (The responder's own guarded
    // fallback may log the getter afterwards; that is deferredEnd's, not this catch's.)
    const report = JSON.stringify(vi.mocked(log.error).mock.calls[0]?.[1]);
    expect(report).toContain('"message":"boom"');
    expect(report).not.toContain('code getter');
  });
});

describe('handler failure', () => {
  it('handler throw → ROLLBACK (never COMMIT), client released, answered 500 (R-159)', async () => {
    const handler = vi.fn(async () => { throw new Error('handler exploded'); });
    const res = makeRes();
    await expect(
      withBearerOrCookieAuth(handler)(makeReq('/api/mcp') as never, res),
    ).resolves.toBeUndefined();

    expect(res.statusCode).toBe(500);
    expect((res as { body?: unknown }).body).toMatchObject({ success: false, code: 'INTERNAL_SERVER_ERROR' });

    expect(issuedStatements()).toContain('ROLLBACK');
    expect(issuedStatements()).not.toContain('COMMIT');
    expect(h.client.release).toHaveBeenCalledTimes(1);
  });
});

describe('commit-before-flush (Gate A P1)', () => {
  it('a 200 handler response becomes an honest failure when COMMIT fails (no lying success; a deadlock is a 503)', async () => {
    // Handler "succeeds" (sets a 200 body), but COMMIT then fails.
    const handler = vi.fn(async (_req: unknown, res: FakeRes) => {
      res.status(200).json({ success: true, data: { id: 'new-invoice-1' } } as never);
    });
    h.clientQuery.mockImplementation(async (text: unknown) => {
      if (typeof text === 'string' && text.includes('company_users')) return membershipImpl();
      if (text === 'COMMIT') throw Object.assign(new Error('deadlock detected'), { code: '40P01' });
      return { rows: [] };
    });

    const res = makeRes();
    await withBearerOrCookieAuth(handler)(makeReq('/api/mcp') as never, res);

    expect(handler).toHaveBeenCalledTimes(1);
    // A deadlock at COMMIT rolled back whole: a retryable 503, not a 500 (1018 round 13).
    expect(res.statusCode).toBe(503);
    expect(String(res.body)).toContain('COMMIT_RETRY');
    // the client must NOT be told the write succeeded
    expect(String(res.body)).not.toContain('new-invoice-1');
    expect(issuedStatements()).toContain('ROLLBACK');
    expect(h.client.release).toHaveBeenCalledTimes(1);
  });
});
