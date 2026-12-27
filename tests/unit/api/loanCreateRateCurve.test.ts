/** POST /api/accounting/loans: a rate curve the company cannot use is a 400 that says no more than "not found". */
import { beforeEach, expect, it, vi } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';

const sqlMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/neon', () => ({ sql: sqlMock }));
vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/auth', () => ({ withAuth: (h: unknown) => h }));
vi.mock('@/lib/auth/withWriteAccess', () => ({ withWriteAccess: (h: unknown) => h }));
vi.mock('@/lib/auth/withCsrf', () => ({ withCsrf: (h: unknown) => h }));
vi.mock('@/lib/api-error-handler', () => ({ withErrorHandler: (h: unknown) => h }));

import handler from '../../../pages/api/accounting/loans/index';

const CURVE = 'bbbbbbbb-0000-4000-8000-000000000002';
const body = { curveId: CURVE, principal: 1000, startDate: '2026-01-01', termMonths: 12, rateMode: 'PRIME_PLUS' };

async function post() {
  const res = {
    statusCode: 0, body: undefined as unknown,
    status(c: number) { this.statusCode = c; return this; },
    json(b: unknown) { this.body = b; return this; },
    setHeader() { return this; },
  };
  await (handler as unknown as (q: NextApiRequest, r: NextApiResponse) => Promise<unknown>)(
    { method: 'POST', query: {}, body, companyId: 'c1' } as unknown as NextApiRequest, res as unknown as NextApiResponse);
  return res;
}

beforeEach(() => { sqlMock.mockReset(); });

it('refuses it with a 400, writes nothing and does not echo the curve id', async () => {
  sqlMock.mockResolvedValueOnce([]);
  const res = await post();
  expect(res.statusCode).toBe(400);
  expect(JSON.stringify(res.body)).toContain('Rate curve not found');
  expect(JSON.stringify(res.body)).not.toContain(CURVE);
  expect(sqlMock).toHaveBeenCalledTimes(1);
});

it('lets any other failure through to the error handler', async () => {
  sqlMock.mockRejectedValueOnce(new Error('connection lost'));
  await expect(post()).rejects.toThrow('connection lost');
});
