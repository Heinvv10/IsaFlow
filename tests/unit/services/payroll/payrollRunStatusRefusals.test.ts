/**
 * Wave 7 AD1 (migration 1063): what a status definer's refusal becomes. PR003 (the state rule) maps back onto each
 * service's old "no row" error; PR002 (the caller's role) answers 403 wherever a route rethrows it; PR001 (a foreign
 * company or actor) stays a fault (500). The definers' own SQL is proven in
 * tests/integration/w7-ad1-status-definers.int.test.ts; here the TypeScript mapping around them.
 */
import { describe, expect, it, vi } from 'vitest';
import type { NextApiResponse } from 'next';

vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }, apiLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/auth/impersonationGuard', async (orig) => ({
  ...await orig<typeof import('@/lib/auth/impersonationGuard')>(), assertNotImpersonating: async () => undefined,
}));
vi.mock('@/lib/neon', () => ({
  sql: Object.assign(vi.fn(async () => [{ id: 'r1', company_id: 'c1', period_month: 6, period_year: 2026, status: 'calculated' }]),
    { unsafe: (text: string) => text }),
  withTransaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(vi.fn(async () => [{ id: 'r1' }]))),
}));
vi.mock('@/modules/accounting/services/payroll/payrollRunStatusWrites', async (orig) => ({
  ...await orig<typeof import('@/modules/accounting/services/payroll/payrollRunStatusWrites')>(),
  writeRunApproved: vi.fn(), writeRunCalculated: vi.fn(),
}));
vi.mock('@/modules/accounting/services/payroll/payrollRunKindGuard', async (orig) => ({
  ...await orig<typeof import('@/modules/accounting/services/payroll/payrollRunKindGuard')>(),
  assertRunKindSupported: vi.fn(async () => undefined),
}));
vi.mock('@/modules/accounting/services/payroll/payrollRunLock', async (orig) => ({
  ...await orig<typeof import('@/modules/accounting/services/payroll/payrollRunLock')>(),
  lockCompanyPayrollApprovals: vi.fn(async () => undefined),
  lockPayrollRunHeader: vi.fn(async () => ({ id: 'r1', journal_entry_id: null, status: 'calculated' })),
  lockRunJournalForApproval: vi.fn(),
}));
vi.mock('@/modules/accounting/services/payroll/payrollApprovalGate', () => ({
  judgePayrollApproval: vi.fn(async () => ({
    plan: { runId: 'r1', periodYear: 2026, periodMonth: 6, advisories: [], blockers: [] }, blocker: null, posted: null, replaces: null, planHash: 'h',
  })),
}));
vi.mock('@/modules/accounting/services/payroll/payRunApprovalControl', () => ({ assertPayRunApproved: vi.fn(async () => ({})) }));
vi.mock('@/modules/accounting/services/payroll/payRunDecision', () => ({ readPayRunDecision: vi.fn(async () => null) }));
vi.mock('@/modules/accounting/services/payroll/payrollGarnisheeRun', () => ({ judgeGarnisheeBalances: vi.fn(), applyRunGarnishees: vi.fn(async () => 0) }));
vi.mock('@/modules/accounting/services/payroll/payrollRunDirectiveClaim', () => ({ claimRunSeveranceDirectives: vi.fn() }));
vi.mock('@/modules/accounting/services/payroll/payRunApprovalAudit', () => ({ recordPayRunApprovalAudit: vi.fn() }));
vi.mock('@/modules/accounting/services/payroll/payrollJournalPostingService', () => ({ postPayrollRunJournal: vi.fn(async () => 'je1') }));
vi.mock('@/modules/accounting/services/payroll/etiRebook', () => ({ rebookEtiAfterEvent: vi.fn(async () => []) }));
vi.mock('@/modules/accounting/services/payroll/payrollRunService', () => ({ mapRunRow: (r: unknown) => r }));

import { respondToUnhandledError } from '@/lib/api-error-handler';
import { approvePayrollRun } from '@/modules/accounting/services/payroll/payrollApprovalService';
import { saveCalculatedRunTotals } from '@/modules/accounting/services/payroll/payrollRunLock';
import { writeRunApproved, writeRunCalculated } from '@/modules/accounting/services/payroll/payrollRunStatusWrites';

const refusal = (code: string, message = `refused ${code}`) => Object.assign(new Error(message), { code });
const TOTALS = { gross: 1, paye: 0, uif: 0, sdl: 0, eti: 0, net: 1, employeeCount: 1 };

const fakeRes = () => {
  const res = {
    statusCode: 0, body: undefined as unknown, headersSent: false, writableEnded: false,
    setHeader: vi.fn(), end: vi.fn(),
    status: vi.fn((c: number) => { res.statusCode = c; return res; }),
    json: vi.fn((b: unknown) => { res.body = b; return res; }),
  };
  return res;
};

describe('PR003 maps back onto the service\'s old "no row" error', () => {
  it('approve: "Status update returned no row"', async () => {
    vi.mocked(writeRunApproved).mockRejectedValueOnce(refusal('PR003'));
    await expect(approvePayrollRun('c1', 'r1', 'u1')).rejects.toThrow(/^Status update returned no row$/);
  });

  it('set_calculated: "locked while it was being calculated"', async () => {
    vi.mocked(writeRunCalculated).mockRejectedValueOnce(refusal('PR003'));
    await expect(saveCalculatedRunTotals('r1', 'c1', TOTALS, 'u1'))
      .rejects.toThrow('Payroll run was locked while it was being calculated — its totals were not saved');
  });

  it('any other refusal is rethrown as it came (approve and set_calculated)', async () => {
    const role = refusal('PR002');
    vi.mocked(writeRunApproved).mockRejectedValueOnce(role);
    await expect(approvePayrollRun('c1', 'r1', 'u1')).rejects.toBe(role);
    vi.mocked(writeRunCalculated).mockRejectedValueOnce(role);
    await expect(saveCalculatedRunTotals('r1', 'c1', TOTALS, 'u1')).rejects.toBe(role);
  });
});

describe('a route that rethrows a definer refusal (respondToUnhandledError)', () => {
  it('PR002 (role) is a 403 with the definer\'s wording', () => {
    const res = fakeRes();
    respondToUnhandledError(res as unknown as NextApiResponse, refusal('PR002', 'Your role (viewer) does not allow this action.'));
    expect(res.statusCode).toBe(403);
    expect(JSON.stringify(res.body)).toContain('Your role (viewer) does not allow this action.');
  });

  it.each(['PR001', 'PR003'])('%s is a fault: 500', (code) => {
    const res = fakeRes();
    respondToUnhandledError(res as unknown as NextApiResponse, refusal(code));
    expect(res.statusCode).toBe(500);
  });
});
