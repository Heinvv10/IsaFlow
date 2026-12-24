// POST /api/payroll/loans refuses a first deduction before the month the loan starts (#2023).
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';

const h = vi.hoisted(() => ({ queries: [] as string[] }));
vi.mock('@/lib/neon', () => ({
  sql: vi.fn(async (strings: TemplateStringsArray) => {
    const q = strings.join('?');
    h.queries.push(q);
    if (q.includes('FROM payroll_employees')) return [{ id: 'e', pay_frequency: 'monthly' }];
    return q.includes('INSERT INTO payroll_loans') ? [{ id: 'l1' }] : [];
  }),
}));
vi.mock('@/modules/accounting/services/payroll/payrollFrequencyGuard', async (orig) => ({
  ...(await orig<typeof import('@/modules/accounting/services/payroll/payrollFrequencyGuard')>()),
  assertFrequencyTermsAssignable: vi.fn(async () => undefined),
}));
vi.mock('@/lib/auth', () => ({ withAuth: (x: unknown) => x, withCsrf: (x: unknown) => x }));
vi.mock('@/lib/auth/withPayrollDetailAccess', () => ({ withPayrollDetailAccess: (x: unknown) => x }));
vi.mock('@/lib/auth/withPayrollModule', () => ({ withPayrollModule: (x: unknown) => x }));
vi.mock('@/lib/api-error-handler', () => ({ withErrorHandler: (x: unknown) => x }));

import handler from '../../../pages/api/payroll/loans';

beforeEach(() => { h.queries.length = 0; });

async function post(startDate: string, firstPeriodYear: number, firstPeriodMonth: number) {
  const out = { status: 0, body: {} as { error?: { message?: string } } };
  const res = {
    status(code: number) { out.status = code; return this; },
    json(body: typeof out.body) { out.body = body; return this; },
    setHeader() { return this; },
    getHeader() { return undefined; },
  };
  const req = {
    method: 'POST', headers: {}, companyId: 'c1', user: { id: 'u1' },
    body: {
      employeeId: 'e0000001-0000-0000-0000-000000000001', loanNumber: 'L-1', description: 'Loan', principal: 1200,
      annualInterestRate: 0, termMonths: 2, method: 'interest_free', startDate, firstPeriodYear, firstPeriodMonth,
    },
  };
  await (handler as unknown as (q: NextApiRequest, s: NextApiResponse) => Promise<void>)(req as unknown as NextApiRequest, res as unknown as NextApiResponse);
  return out;
}

describe('a loan created with a first deduction before its start month', () => {
  it.each([
    ['2026-12-23', 2026, 1],
    ['2027-01-01', 2026, 12],
    ['2026-12-31', 2026, 11],
  ])('start %s, first %i-%i: 400 in plain words and nothing written', async (start, year, month) => {
    const out = await post(start, year, month);
    expect(out.status).toBe(400);
    expect(out.body.error?.message).toBe("The first deduction can't be before the month the loan starts. For an earlier pay run that is still open, use a start date in that month.");
    expect(h.queries.filter((q) => q.includes('INSERT'))).toEqual([]);
  });

  it.each([
    ['same month', '2026-12-23', 2026, 12],
    ['first day of the month', '2026-12-01', 2026, 12],
    ['next year', '2026-12-23', 2027, 1],
    ['an older loan with its own start date', '2026-03-15', 2026, 3],
  ])('allows %s', async (_what, start, year, month) => {
    expect((await post(start, year, month)).status).toBe(201);
    expect(h.queries.some((q) => q.includes('INSERT INTO payroll_loans'))).toBe(true);
  });
});
