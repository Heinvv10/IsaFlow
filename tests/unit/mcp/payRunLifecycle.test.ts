/**
 * calculate_pay_run / approve_pay_run.
 *
 * What is worth pinning:
 *
 *  - `approve_pay_run` POSTS. `approvePayrollRun` approves and writes the GL
 *    journal in one call, so the tool is `requiresPost`; costing is not.
 *  - a run costed over employees with no components comes back with
 *    employee_count 0 and gross 0 WITHOUT erroring. The tool says so, because
 *    that silent zero is the one an agent would otherwise approve.
 *  - the locked-run refusal is returned, everything else is rethrown: a
 *    returned error would RELEASE the registry's savepoint and free the
 *    idempotency key for a retry that recomputes or re-posts.
 *  - both dry runs answer from a READ and write nothing.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
// Wave 6 FQa: the run-kind guard reads the database; its own tests are payrollRunKindGuard*.test.ts.
vi.mock('@/modules/accounting/services/payroll/payrollRunKindGuard', async (orig) => ({
  ...await orig<typeof import('@/modules/accounting/services/payroll/payrollRunKindGuard')>(),
  assertRunKindSupported: vi.fn(async () => undefined),
}));
// Wave 6 FQc: the dry run reads the run's row as calculatePayrollRun does (review #1575 L2): a weekly header here.
const headerRow = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));
vi.mock('@/lib/neon', async (orig) => {
  const real = await orig<typeof import('@/lib/neon')>();
  return { ...real, sql: Object.assign(vi.fn(async () => [headerRow.value]), { unsafe: real.sql.unsafe }) };
});
// Wave 6 FQc: so does the frequency guard; its own tests are payrollFrequencyGuard*.test.ts.
vi.mock('@/modules/accounting/services/payroll/payrollFrequencyGuard', async (orig) => ({
  ...await orig<typeof import('@/modules/accounting/services/payroll/payrollFrequencyGuard')>(),
  assertFrequencyCostable: vi.fn(async () => undefined),
}));
vi.mock('@/modules/accounting/services/payroll/payrollEmployeeService', async (orig) => ({
  ...await orig<typeof import('@/modules/accounting/services/payroll/payrollEmployeeService')>(),
  listPayrollRunEmployees: vi.fn(async () => []),
}));

// What the costing withholds is read from the database; its own integration suite covers it.
vi.mock('@/modules/accounting/services/payroll/payrollLoanWithholding', () => ({ withheldLoansReport: vi.fn(async () => []) }));
vi.mock('@/lib/logger', () => ({
  log: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));
vi.mock('@/modules/accounting/services/payroll/payrollRunService', () => ({
  calculatePayrollRun: vi.fn(),
  getPayrollRun: vi.fn(),
}));
const lines = vi.hoisted(() => ({ value: [] as Array<Record<string, unknown>> }));
vi.mock('@/modules/accounting/services/payroll/payrollRunLineRows', async (orig) => ({
  ...(await orig<typeof import('@/modules/accounting/services/payroll/payrollRunLineRows')>()),
  getPayrollRunLines: vi.fn(async () => lines.value),
}));
// Round 5: "journal in force" is read from the ledger; here it simply says yes unless a test says otherwise.
vi.mock('@/modules/accounting/services/payroll/payrollJournalChain', () => ({ payrollJournalInForce: vi.fn(async () => true) }));
vi.mock('@/modules/accounting/services/payroll/payrollApprovalService', () => ({
  approvePayrollRun: vi.fn(),
  previewPayrollApproval: vi.fn(),
}));
// R-035 clearance reads the approval tables; cleared unless a test says otherwise.
vi.mock('@/modules/accounting/services/payroll/payRunApprovalControl', () => ({
  assertPayRunApproved: vi.fn(async () => ({ grandfathered: false, planHash: 'hash-1' })),
}));
// The error classes must be the real ones — the tool branches on them, and a
// stubbed sentinel would let those branches pass by accident.
vi.mock('@/modules/accounting/services/payroll/payrollRunLoanApplication', async () => {
  const actual = await vi.importActual<
    typeof import('@/modules/accounting/services/payroll/payrollRunLoanApplication')
  >('@/modules/accounting/services/payroll/payrollRunLoanApplication');
  return {
    PayrollLoanLockTimeoutError: actual.PayrollLoanLockTimeoutError,
    PayrollRunJournalPostedError: actual.PayrollRunJournalPostedError,
    runHasLoanWork: vi.fn(),
  };
});

import {
  calculatePayrollRun,
  getPayrollRun,
} from '@/modules/accounting/services/payroll/payrollRunService';
import {
  approvePayrollRun,
  previewPayrollApproval,
} from '@/modules/accounting/services/payroll/payrollApprovalService';
import { PayrollRunLockedError } from '@/modules/accounting/services/payroll/payrollRunLock';
import {
  PayrollLoanLockTimeoutError,
  PayrollRunJournalPostedError,
  runHasLoanWork,
} from '@/modules/accounting/services/payroll/payrollRunLoanApplication';
import { payrollJournalInForce } from '@/modules/accounting/services/payroll/payrollJournalChain';
import { UnsupportedTaxYearError } from '@/modules/accounting/services/payroll/taxTables';
import { approvePayRunTool, calculatePayRunTool } from '@/lib/mcp/tools/writePayrollRun';
import type { McpToolContext, McpToolResult } from '@/lib/mcp/types';
import { assertFrequencyCostable, frequencyRunOf } from '@/modules/accounting/services/payroll/payrollFrequencyGuard';

const COMPANY = '11111111-1111-4111-8111-111111111111';
const RUN = '22222222-2222-4222-8222-222222222222';
const JE = '33333333-3333-4333-8333-333333333333';
const KEY = { idempotency_key: 'k1' };
/** A live approve_pay_run call: it must carry the hash its dry run returned. */
const LIVE = { ...KEY, expected_plan_hash: 'hash-1' };
const gate = (over: Record<string, unknown> = {}) => ({ blocker: null, planHash: 'hash-1', posted: null, replaces: null, ...over });

function ctx(): McpToolContext {
  return {
    userId: '55555555-5555-4555-8555-555555555555',
    companyId: COMPANY,
    scopes: ['write:payroll', 'write:post'],
    tokenJti: 'jti',
    oauthAppId: null,
  } as McpToolContext;
}

function parseOk(r: McpToolResult): Record<string, unknown> {
  expect(r.isError).toBeFalsy();
  return JSON.parse(r.content[0]!.text) as Record<string, unknown>;
}
function errText(r: McpToolResult): string {
  expect(r.isError).toBe(true);
  return r.content[0]!.text;
}

const run = (over: Record<string, unknown> = {}) => ({
  id: RUN,
  companyId: COMPANY,
  periodMonth: 4,
  periodYear: 2025,
  status: 'draft',
  totalGross: 250000,
  totalPaye: 45000,
  totalUif: 1780,
  totalSdl: 2500,
  totalEti: 0,
  totalNet: 203220,
  employeeCount: 10,
  ...over,
});

describe('calculate_pay_run', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getPayrollRun).mockResolvedValue(run() as never);
    vi.mocked(calculatePayrollRun).mockResolvedValue(run({ status: 'calculated' }) as never);
    vi.mocked(runHasLoanWork).mockResolvedValue(false);
  });

  it('does NOT require write:post — costing writes no journal', () => {
    expect(calculatePayRunTool.requiresPost).toBeUndefined();
    expect(approvePayRunTool.requiresPost).toBe(true);
  });

  it('costs the run and reports the totals', async () => {
    const out = parseOk(await calculatePayRunTool.handler({ run_id: RUN, ...KEY }, ctx()));
    expect(out.status).toBe('calculated');
    expect(out.period).toBe('04/2025');
    expect(out.total_gross).toBe(250000);
    expect(out.total_paye).toBe(45000);
    expect(calculatePayrollRun).toHaveBeenCalledWith(RUN, COMPANY, ctx().userId);
  });

  it('returns every line\'s errors and warnings, naming the employee: over MCP nobody sees the run page', async () => {
    lines.value = [
      { employeeNumber: 'E1', employeeName: 'Thandi Mokoena', validationResults: [
        { code: 'HOLIDAY_SALARY_EARNING', severity: 'warning', message: 'priced on "Monthly pay"' },
        { code: 'OVERTIME_SPLIT_NEEDED', severity: 'error', message: 'enter the hours again' },
      ] },
      { employeeNumber: 'E2', employeeName: 'Sam Dube', validationResults: [] },
    ];
    const out = parseOk(await calculatePayRunTool.handler({ run_id: RUN, ...KEY }, ctx()));
    lines.value = [];
    expect(out.line_warnings).toEqual([
      { employee_number: 'E1', employee_name: 'Thandi Mokoena', severity: 'warning', code: 'HOLIDAY_SALARY_EARNING', message: 'priced on "Monthly pay"' },
      { employee_number: 'E1', employee_name: 'Thandi Mokoena', severity: 'error', code: 'OVERTIME_SPLIT_NEEDED', message: 'enter the hours again' },
    ]);
  });

  it('gives no ETI table warning: the April 2025 table is law (Act 3 of 2026 s7, GG 54446; ET)', async () => {
    vi.mocked(calculatePayrollRun).mockResolvedValue(
      run({ status: 'calculated', periodMonth: 5, periodYear: 2026, totalEti: 1500 }) as never,
    );
    expect(parseOk(await calculatePayRunTool.handler({ run_id: RUN, ...KEY }, ctx())).warnings).toBeUndefined();
  });

  it('flags a run that costed NOBODY rather than reporting success plainly', async () => {
    // An employee with no components costs to zero without erroring. Approving
    // that marks the month done and posts nothing.
    vi.mocked(calculatePayrollRun).mockResolvedValue(
      run({ status: 'calculated', employeeCount: 0, totalGross: 0, totalNet: 0 }) as never,
    );
    const out = parseOk(await calculatePayRunTool.handler({ run_id: RUN, ...KEY }, ctx()));
    expect(out.employee_count).toBe(0);
    expect(String(out.next_step)).toContain('assign_employee_component');
  });

  it('returns the locked refusal rather than throwing it', async () => {
    vi.mocked(calculatePayrollRun).mockRejectedValue(new PayrollRunLockedError('approved'));
    const r = await calculatePayRunTool.handler({ run_id: RUN, ...KEY }, ctx());
    expect(r.isError).toBe(true);
  });

  it('returns the posted-journal refusal so the agent reads the instruction', async () => {
    vi.mocked(calculatePayrollRun).mockRejectedValue(new PayrollRunJournalPostedError(RUN));
    const r = await calculatePayRunTool.handler({ run_id: RUN, ...KEY }, ctx());
    expect(r.isError).toBe(true);
    expect(errText(r)).toContain('Reverse the payroll journal first');
  });

  it('returns the loan lock timeout so the agent can retry', async () => {
    vi.mocked(calculatePayrollRun).mockRejectedValue(new PayrollLoanLockTimeoutError(RUN));
    const r = await calculatePayRunTool.handler({ run_id: RUN, ...KEY }, ctx());
    expect(r.isError).toBe(true);
    expect(errText(r)).toContain('retry in a moment');
  });

  it('returns the unloaded-tax-year refusal so the agent reads what is missing', async () => {
    vi.mocked(calculatePayrollRun).mockRejectedValue(new UnsupportedTaxYearError(2028));
    const r = await calculatePayRunTool.handler({ run_id: RUN, ...KEY }, ctx());
    expect(errText(r)).toContain('tax year 2028');
  });

  it('dry run PREDICTS the unloaded-tax-year refusal instead of promising a recost', async () => {
    vi.mocked(getPayrollRun).mockResolvedValue(run({ periodMonth: 3, periodYear: 2027 }) as never);
    const out = parseOk(await calculatePayRunTool.handler(
      { run_id: RUN, dry_run: true, ...KEY }, ctx(),
    ));
    expect(out.effects).toEqual([]);
    expect(JSON.stringify(out.skipped)).toContain('tax year 2028');
  });

  it('RETHROWS anything else so the savepoint sees it', async () => {
    vi.mocked(calculatePayrollRun).mockRejectedValue(new Error('engine blew up'));
    await expect(calculatePayRunTool.handler({ run_id: RUN, ...KEY }, ctx()))
      .rejects.toThrow('engine blew up');
  });

  it('refuses a foreign run generically, before costing', async () => {
    vi.mocked(getPayrollRun).mockResolvedValue(null);
    expect(errText(await calculatePayRunTool.handler({ run_id: RUN, ...KEY }, ctx())))
      .toBe('Not found');
    expect(calculatePayrollRun).not.toHaveBeenCalled();
  });

  it('wave 6 FQc (review #1575 L2): the dry run judges the frequency guard on the run row\'s own period, pay date and kind, as calculate does', async () => {
    headerRow.value = { period_year: 2026, period_month: 6, pay_frequency: 'weekly', run_kind: 'regular', run_date: '2026-06-12',
      period_start: '2026-06-06', period_end: '2026-06-12' };
    try {
      parseOk(await calculatePayRunTool.handler({ run_id: RUN, dry_run: true, ...KEY }, ctx()));
      expect(vi.mocked(assertFrequencyCostable).mock.calls.at(-1)?.[1]).toEqual(frequencyRunOf(headerRow.value));
      expect(frequencyRunOf(headerRow.value)).toEqual({
        frequency: 'weekly', period: { year: 2026, month: 6, start: '2026-06-06', end: '2026-06-12' }, runDate: '2026-06-12', runKind: 'regular',
      });
    } finally { headerRow.value = {}; }
  });

  it('dry run writes nothing', async () => {
    const out = parseOk(await calculatePayRunTool.handler(
      { run_id: RUN, dry_run: true, ...KEY }, ctx(),
    ));
    expect(out.dryRun).toBe(true);
    expect(out.wroteNothing).toBe(true);
    expect(calculatePayrollRun).not.toHaveBeenCalled();
  });

  it('dry run PREDICTS the posted-journal refusal instead of promising a recost', async () => {
    // dry_run must run the row-state guards the live path runs, or it promises
    // an action calculatePayrollRun then refuses.
    vi.mocked(getPayrollRun).mockResolvedValue(run({ journalEntryId: JE }) as never);
    vi.mocked(runHasLoanWork).mockResolvedValue(true);

    const out = parseOk(await calculatePayRunTool.handler(
      { run_id: RUN, dry_run: true, ...KEY }, ctx(),
    ));
    expect(out.effects).toEqual([]);
    expect(JSON.stringify(out.skipped)).toContain('Reverse the payroll journal first');
    expect(calculatePayrollRun).not.toHaveBeenCalled();
  });

  it('dry run promises the recost when the linked journal is no longer in the ledger', async () => {
    // Round 5 (C3-B): the guard is "journal in force", not "journal linked".
    vi.mocked(getPayrollRun).mockResolvedValue(run({ journalEntryId: JE }) as never);
    vi.mocked(payrollJournalInForce).mockResolvedValueOnce(false);
    vi.mocked(runHasLoanWork).mockResolvedValue(true);
    const out = parseOk(await calculatePayRunTool.handler({ run_id: RUN, dry_run: true, ...KEY }, ctx()));
    expect(JSON.stringify(out.effects)).toContain('Recost run');
    expect(out.skipped).toEqual([]);
  });

  it('dry run still promises the recost when the journal carries no loan work', async () => {
    vi.mocked(getPayrollRun).mockResolvedValue(run({ journalEntryId: JE }) as never);
    vi.mocked(runHasLoanWork).mockResolvedValue(false);

    const out = parseOk(await calculatePayRunTool.handler(
      { run_id: RUN, dry_run: true, ...KEY }, ctx(),
    ));
    expect(JSON.stringify(out.effects)).toContain('Recost run');
    expect(out.skipped).toEqual([]);
  });

  it('dry run does not even ask about loans when no journal is posted', async () => {
    const out = parseOk(await calculatePayRunTool.handler(
      { run_id: RUN, dry_run: true, ...KEY }, ctx(),
    ));
    expect(JSON.stringify(out.effects)).toContain('Recost run');
    expect(runHasLoanWork).not.toHaveBeenCalled();
  });

  it('refuses a malformed run_id before any read', async () => {
    expect(errText(await calculatePayRunTool.handler({ run_id: 'nope', ...KEY }, ctx())))
      .toBe('invalid run_id');
    expect(getPayrollRun).not.toHaveBeenCalled();
  });
});

describe('approve_pay_run', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getPayrollRun).mockResolvedValue(run({ status: 'calculated' }) as never);
    vi.mocked(approvePayrollRun).mockResolvedValue(
      { ...run({ status: 'approved' }), journalEntryId: JE, advisories: [{ code: 'eti_beyond_paye', detail: 'R2200.00 not booked' }] } as never,
    );
    vi.mocked(previewPayrollApproval).mockResolvedValue(gate() as never);
  });

  it('approves, posts, and returns the journal it wrote', async () => {
    const out = parseOk(await approvePayRunTool.handler({ run_id: RUN, ...LIVE }, ctx()));
    expect(out.status).toBe('approved');
    expect(out.journal_entry_id).toBe(JE);
    expect(out.advisories).toEqual([{ code: 'eti_beyond_paye', detail: 'R2200.00 not booked' }]);
    expect(approvePayrollRun).toHaveBeenCalledWith(
      COMPANY, RUN, ctx().userId, { postingAgent: 'mcp:approve_pay_run:v1', expectedPlanHash: 'hash-1' },
    );
  });

  it('refuses a status the service would refuse, before posting', async () => {
    vi.mocked(getPayrollRun).mockResolvedValue(run({ status: 'cancelled' }) as never);
    expect(errText(await approvePayRunTool.handler({ run_id: RUN, ...LIVE }, ctx())))
      .toContain("status 'cancelled'");
    expect(approvePayrollRun).not.toHaveBeenCalled();
  });

  it('does NOT catch a failure during approve-and-post', async () => {
    // A returned error would RELEASE the savepoint and commit a run marked
    // approved against a journal that never posted.
    vi.mocked(approvePayrollRun).mockRejectedValue(new Error('period is closed'));
    await expect(approvePayRunTool.handler({ run_id: RUN, ...LIVE }, ctx()))
      .rejects.toThrow('period is closed');
  });

  it('dry run reports the totals about to hit the ledger and posts nothing', async () => {
    const out = parseOk(await approvePayRunTool.handler(
      { run_id: RUN, dry_run: true, ...KEY }, ctx(),
    ));
    expect(out.dryRun).toBe(true);
    // Without wroteNothing the registry stores the preview under the real key
    // and the live call that follows is served the preview forever.
    expect(out.wroteNothing).toBe(true);
    expect(String((out.effects as string[])[0])).toContain('POST its journal');
    expect(approvePayrollRun).not.toHaveBeenCalled();
  });

  it('dry run flags an uncosted run as skipped', async () => {
    // Its real plan is refused as nothing_to_post; the uncosted answer, which
    // says what to do, must win.
    vi.mocked(getPayrollRun).mockResolvedValue(run({ employeeCount: 0 }) as never);
    vi.mocked(previewPayrollApproval).mockResolvedValue(gate({ blocker: { code: 'nothing_to_post', detail: 'every journal line is zero' } }) as never);
    const out = parseOk(await approvePayRunTool.handler(
      { run_id: RUN, dry_run: true, ...KEY }, ctx(),
    ));
    expect((out.skipped as Array<{ reason: string }>)[0]!.reason).toBe('run_not_costed');
  });

  it('refuses a foreign run generically', async () => {
    vi.mocked(getPayrollRun).mockResolvedValue(null);
    expect(errText(await approvePayRunTool.handler({ run_id: RUN, ...LIVE }, ctx())))
      .toBe('Not found');
    expect(approvePayrollRun).not.toHaveBeenCalled();
  });
});
