/**
 * K-079 RED — a pay run that claims ETI can never post its journal.
 *
 * buildPayrollJournalPlan debits labour at
 *   gross + employerUif + sdl − eti
 * but credits PAYE at the full `paye`. Summing the credits:
 *   paye + uif + sdl + net + (gross − paye − employeeUif − net)
 *   = gross + employerUif + sdl
 * so debits fall short of credits by exactly the ETI, the builder raises its
 * own 'unbalanced' blocker, and payrollJournalPostingService throws on that
 * blocker. The run is already 'approved' by then, so it sits approved with no
 * journal and no way to post one.
 *
 * ETI is an offset against the PAYE remitted to SARS, not a credit to the
 * employer's own accounts: the R2,000 of PAYE withheld from employees is still
 * owed, but R500 of it is settled by the incentive rather than by cash. The
 * reduction therefore belongs on the 2140 credit, matching the reduced labour
 * debit that is already there.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

let mockImpl: (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown[]> =
  () => Promise.resolve([]);

vi.mock('@/lib/neon', () => ({
  sql: (strings: TemplateStringsArray, ...values: unknown[]) => mockImpl(strings, ...values),
}));
vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('@/modules/accounting/services/payroll/costCentreGlMappingService', () => ({
  getMappingLookup: vi.fn(async () => ({})),
}));

import { buildPayrollJournalPlan } from '@/modules/accounting/services/payroll/payrollJournalBuilder';

const COMPANY = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const RUN = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const ETI = 500;

const HEADER = {
  id: RUN,
  company_id: COMPANY,
  period_month: 5,
  period_year: 2025,
  status: 'approved',
  journal_entry_id: null,
  total_gross: 100000,
  total_paye: 20000,
  total_uif: 2000,
  total_sdl: 1000,
  total_eti: ETI,
  total_net: 76000,
  employee_count: 4,
};

const ACCOUNTS = [
  { account_code: '5200', id: 'acc-5200', account_name: 'Labour Costs', is_active: true },
  { account_code: '2140', id: 'acc-2140', account_name: 'PAYE Payable', is_active: true },
  { account_code: '2150', id: 'acc-2150', account_name: 'UIF Payable', is_active: true },
  { account_code: '2160', id: 'acc-2160', account_name: 'SDL Payable', is_active: true },
  { account_code: '1110', id: 'acc-1110', account_name: 'Bank - Primary', is_active: true },
  { account_code: '2175', id: 'acc-2175', account_name: 'Other Employee Deductions Payable', is_active: true },
];

beforeEach(() => {
  mockImpl = (strings) => {
    const q = strings.join('?');
    if (q.includes('payroll_run_headers')) return Promise.resolve([HEADER]);
    if (q.includes('FROM gl_accounts')) return Promise.resolve(ACCOUNTS);
    return Promise.resolve([]);
  };
});

describe('buildPayrollJournalPlan — a run claiming ETI', () => {
  it('balances', async () => {
    const plan = await buildPayrollJournalPlan(COMPANY, RUN);
    expect(plan!.totalDebit).toBeCloseTo(plan!.totalCredit, 2);
  });

  it('raises no unbalanced blocker, so the run can post', async () => {
    const plan = await buildPayrollJournalPlan(COMPANY, RUN);
    expect(plan!.blockers.map((b) => b.code)).not.toContain('unbalanced');
  });

  it('credits PAYE payable net of the incentive', async () => {
    const plan = await buildPayrollJournalPlan(COMPANY, RUN);
    const paye = plan!.lines.find((l) => l.accountCode === '2140');
    // 20000 PAYE withheld, 500 settled by the incentive → 19500 owed to SARS.
    expect(paye!.credit).toBeCloseTo(20000 - ETI, 2);
  });

  it('leaves the other statutory credits untouched', async () => {
    const plan = await buildPayrollJournalPlan(COMPANY, RUN);
    const byCode = Object.fromEntries(plan!.lines.map((l) => [l.accountCode, l]));
    expect(byCode['2150']!.credit).toBeCloseTo(2000, 2);
    expect(byCode['2160']!.credit).toBeCloseTo(1000, 2);
    expect(byCode['1110']!.credit).toBeCloseTo(76000, 2);
  });
});
