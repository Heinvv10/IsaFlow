import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';

vi.mock('@/lib/auth', () => ({
  withAuth: (handler: (req: Record<string, unknown>, res: unknown) => unknown) =>
    (req: Record<string, unknown>, res: unknown) => handler(Object.assign(req, {
      companyId: 'co-1', companyRole: 'admin', user: { id: 'u-1' },
    }), res),
}));
vi.mock('@/lib/auth/withCsrf', () => ({ withCsrf: (handler: unknown) => handler }));
vi.mock('@/lib/auth/withPayrollDetailAccess', () => ({ withPayrollDetailAccess: (handler: unknown) => handler }));
vi.mock('@/lib/api-error-handler', () => ({ withErrorHandler: (handler: unknown) => handler }));
vi.mock('@/modules/accounting/services/payroll/payrollParallelRunReportService', () => ({ getParallelRunReport: vi.fn() }));
vi.mock('@/modules/accounting/services/payroll/payrollParallelRunCsv', () => ({ buildParallelRunComparisonCsv: vi.fn(() => 'csv') }));
vi.mock('@/modules/accounting/services/payroll/payrollLineBlockers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/modules/accounting/services/payroll/payrollLineBlockers')>();
  return { ...actual, assertNoLoanInstalmentReviewBlock: vi.fn() };
});

import handler from '../../../pages/api/payroll/parallel-run/export';
import { getParallelRunReport } from '@/modules/accounting/services/payroll/payrollParallelRunReportService';
import {
  assertNoLoanInstalmentReviewBlock, PayrollLineBlockedError,
} from '@/modules/accounting/services/payroll/payrollLineBlockers';

const RUN = '33333333-3333-4333-8333-333333333333';
const IMPORT = '44444444-4444-4444-8444-444444444444';

async function call() {
  const req = { method: 'GET', query: { importId: IMPORT }, headers: {}, cookies: {} } as unknown as NextApiRequest;
  const res = {
    statusCode: 0, sent: undefined as unknown, headers: {} as Record<string, unknown>,
    setHeader(name: string, value: unknown) { this.headers[name] = value; return this; },
    getHeader(name: string) { return this.headers[name]; },
    status(code: number) { this.statusCode = code; return this; },
    json(payload: unknown) { this.sent = payload; return this; },
    send(payload: unknown) { this.sent = payload; return this; },
    end() { return this; },
  };
  await handler(req, res as unknown as NextApiResponse);
  return res;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(assertNoLoanInstalmentReviewBlock).mockReset().mockResolvedValue(undefined);
  vi.mocked(getParallelRunReport).mockResolvedValue({
    import: { periodYear: 2026, periodMonth: 11 }, run: { id: RUN }, comparison: {},
  } as never);
});

describe('GET /api/payroll/parallel-run/export', () => {
  it('refuses a blocked run before emitting CSV', async () => {
    vi.mocked(assertNoLoanInstalmentReviewBlock).mockRejectedValue(
      new PayrollLineBlockedError('blocked for manual review for W301-1'),
    );
    const res = await call();
    expect(res.statusCode).toBe(400);
    expect(res.sent).toMatchObject({ error: { details: { code: 'LOAN_INSTALMENT_NEEDS_REVIEW' } } });
    expect(assertNoLoanInstalmentReviewBlock).toHaveBeenCalledWith('co-1', RUN);
  });

  it('exports after review and recalculation clear the shared blocker', async () => {
    const res = await call();
    expect(res.statusCode).toBe(200);
    expect(res.sent).toBe('csv');
    expect(assertNoLoanInstalmentReviewBlock).toHaveBeenCalledWith('co-1', RUN);
  });
});
