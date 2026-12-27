/**
 * #1662 (security review): the external-hours push names every worker with their ID number and hour types. None of it
 * may reach the request log, whatever the request's outcome. The real withErrorHandler and parser run; auth is passed
 * through and the apply service is mocked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';

type H = (req: NextApiRequest, res: NextApiResponse) => unknown;
const apply = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/withBearerOrCookieAuth', () => ({ withBearerOrCookieAuth: (h: H) => h }));
vi.mock('@/lib/auth/withScope', () => ({ withScope: () => (h: H) => h }));
vi.mock('@/lib/auth/withPayrollModule', () => ({ withPayrollModule: (h: H) => h }));
vi.mock('@/lib/auth/withPayrollDetailAccess', () => ({ withPayrollDetailAccess: (h: H) => h }));
vi.mock('@/modules/accounting/services/payroll/externalHours/externalHoursApply', () => ({ applyExternalHours: apply }));

import { log } from '@/lib/logger';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore — pages/ is outside src/ so the @/ alias won't resolve; relative path needed
import route from '../../../pages/api/payroll/external-hours';

const COMPANY = '11111111-1111-4111-8111-111111111111';
/** Everything about a worker that the body carries. None of these may appear in any log line. */
const PRIVATE = ['Zanele Testworker', '9001015009087', 'PC-0042', 'ff-worker-77', 'overtime', 'ordinary', 'night', '7.5'];
const line = (over: Record<string, unknown> = {}) => ({
  worker_ref: 'ff-worker-77', worker_name: 'Zanele Testworker', payroll_code: 'PC-0042', id_number: '9001015009087', id_kind: 'id',
  work_date: '2026-12-01', hour_type: 'overtime', hours: 7.5, ...over,
});
const body = (over: Record<string, unknown> = {}) => ({
  company_id: COMPANY, ff_week_lock_id: 'lock-2026-49', version: 3, period_start: '2026-11-30', period_end: '2026-12-06',
  lines: [line(), line({ hour_type: 'ordinary' })], ...over,
});

let logged: unknown[][] = [];
beforeEach(() => {
  logged = [];
  apply.mockReset().mockResolvedValue({ sent: 1, held: 0, workers: [] });
  for (const level of ['debug', 'info', 'warn', 'error'] as const) {
    vi.spyOn(log, level).mockImplementation((...args: unknown[]) => { logged.push(args); });
  }
});
afterEach(() => vi.restoreAllMocks());

async function push(payload: unknown): Promise<number> {
  const res = {
    statusCode: 200, headersSent: false,
    setHeader: vi.fn(), getHeader: vi.fn(), end: vi.fn(),
    status(code: number) { this.statusCode = code; return this; },
    json: vi.fn(),
  };
  await route({
    method: 'POST', url: '/api/payroll/external-hours', query: {}, headers: { 'content-type': 'application/json' }, body: payload,
    scopes: ['write:payroll-inputs'], companyId: COMPANY, user: { id: 'u1' },
  } as unknown as NextApiRequest, res as unknown as NextApiResponse);
  return res.statusCode;
}

const requestBody = () => logged.map((a) => a[1] as { type?: string; body?: unknown }).find((d) => d?.type === 'request')?.body;
/** Every log call, the message included, as one string: the stack traces left out, as they hold this file's line numbers. */
const everything = () => JSON.stringify(logged, (k, v) => (k === 'stack' || k === 'duration' || k === 'durationMs' ? undefined : v));
const expectNothingPrivate = () => { for (const value of PRIVATE) expect(everything()).not.toContain(value); };

describe('POST /api/payroll/external-hours: the request log', () => {
  it('keeps the line count, the lock id, the version and the period, and nothing about a worker', async () => {
    expect(await push(body())).toBe(200);
    expect(requestBody()).toEqual({
      ff_week_lock_id: 'lock-2026-49', version: 3, period_start: '2026-11-30', period_end: '2026-12-06', lines: '[omitted: 2 items]',
    });
    expectNothingPrivate();
  });

  it('a refused push (the refusal names the worker to the caller) logs none of it', async () => {
    expect(await push(body({ lines: [line({ hour_type: 'night' })] }))).toBe(400);
    expectNothingPrivate();
  });

  it('a push that fails with a 500 logs none of it', async () => {
    apply.mockRejectedValue(new Error('connection lost'));
    expect(await push(body())).toBe(500);
    expectNothingPrivate();
  });

  it('lines under another spelling, or workers under a key the contract does not have, are not logged either', async () => {
    expect(await push({ ...body({ lines: undefined }), Lines: [line()], workers: [line()], note: 'Zanele Testworker' })).toBe(400);
    expectNothingPrivate();
  });
});
