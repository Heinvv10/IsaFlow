/**
 * K-079 adjacent cases — the journal balances with ETI under the shapes that
 * actually vary (voluntary deductions or none, a cent-level ETI, an ETI equal
 * to the PAYE, no ETI at all), the CR 2140 figure agrees with what EMP201
 * declares payable, and the one shape this journal cannot represent is blocked
 * rather than posted as a negative credit.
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
import { generateEMP201 } from '@/modules/accounting/services/reports/emp201Service';

const COMPANY = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const RUN = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';

/** gross 100000, paye 20000, uif 2000 (ee+er), sdl 1000, net 76000 → 3000 of voluntary deductions. */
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
  total_eti: 0,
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

type Header = typeof HEADER;

/** Serves both the journal builder and emp201Service off one header. */
function routeFor(header: Header) {
  mockImpl = (strings) => {
    const q = strings.join('?');
    if (q.includes('information_schema.tables')) {
      return Promise.resolve([{ table_name: 'payroll_run_headers' }, { table_name: 'payroll_run_lines' }]);
    }
    if (q.includes('payroll_run_headers')) return Promise.resolve([header]);
    if (q.includes('FROM gl_accounts')) return Promise.resolve(ACCOUNTS);
    return Promise.resolve([]);
  };
}

beforeEach(() => routeFor(HEADER));

describe('buildPayrollJournalPlan — balance holds across run shapes', () => {
  it('balances with ETI and voluntary deductions together', async () => {
    routeFor({ ...HEADER, total_eti: 500 });
    const plan = await buildPayrollJournalPlan(COMPANY, RUN);

    const other = plan!.lines.find((l) => l.accountCode === '2175');
    expect(other!.credit).toBeCloseTo(3000, 2);
    expect(plan!.totalDebit).toBeCloseTo(plan!.totalCredit, 2);
    expect(plan!.blockers.map((b) => b.code)).not.toContain('unbalanced');
  });

  it('balances with ETI and no voluntary deductions', async () => {
    // net raised so gross - paye - employeeUif - net is exactly zero.
    routeFor({ ...HEADER, total_eti: 500, total_net: 79000 });
    const plan = await buildPayrollJournalPlan(COMPANY, RUN);

    expect(plan!.lines.some((l) => l.accountCode === '2175')).toBe(false);
    expect(plan!.totalDebit).toBeCloseTo(plan!.totalCredit, 2);
  });

  it('leaves a run with no ETI exactly as it was', async () => {
    const plan = await buildPayrollJournalPlan(COMPANY, RUN);
    const paye = plan!.lines.find((l) => l.accountCode === '2140');

    expect(paye!.credit).toBeCloseTo(20000, 2);
    expect(plan!.totalDebit).toBeCloseTo(plan!.totalCredit, 2);
  });

  it('balances on a cent-level ETI that does not divide evenly', async () => {
    routeFor({ ...HEADER, total_eti: 333.33 });
    const plan = await buildPayrollJournalPlan(COMPANY, RUN);

    const paye = plan!.lines.find((l) => l.accountCode === '2140');
    expect(paye!.credit).toBeCloseTo(19666.67, 2);
    expect(plan!.totalDebit).toBeCloseTo(plan!.totalCredit, 2);
    expect(plan!.blockers.map((b) => b.code)).not.toContain('unbalanced');
  });

  it('balances when ETI exactly equals PAYE, crediting 2140 nothing', async () => {
    routeFor({ ...HEADER, total_eti: 20000 });
    const plan = await buildPayrollJournalPlan(COMPANY, RUN);

    const paye = plan!.lines.find((l) => l.accountCode === '2140');
    expect(paye!.credit).toBeCloseTo(0, 2);
    expect(plan!.totalDebit).toBeCloseTo(plan!.totalCredit, 2);
    expect(plan!.blockers.map((b) => b.code)).not.toContain('eti_exceeds_paye');
  });
});

describe('buildPayrollJournalPlan — CR 2140 agrees with the EMP201 declaration', () => {
  it('credits exactly what EMP201 reports as payePayable', async () => {
    routeFor({ ...HEADER, total_eti: 500 });

    const plan = await buildPayrollJournalPlan(COMPANY, RUN);
    const emp201 = await generateEMP201(COMPANY, '2025-05-01', '2025-05-31');
    const paye = plan!.lines.find((l) => l.accountCode === '2140');

    expect(emp201.totalPAYE).toBeCloseTo(20000, 2);
    expect(emp201.totalETI).toBeCloseTo(500, 2);
    expect(paye!.credit).toBeCloseTo(emp201.payePayable, 2);
  });

  it('agrees again when the run claims no ETI', async () => {
    const plan = await buildPayrollJournalPlan(COMPANY, RUN);
    const emp201 = await generateEMP201(COMPANY, '2025-05-01', '2025-05-31');
    const paye = plan!.lines.find((l) => l.accountCode === '2140');

    expect(paye!.credit).toBeCloseTo(emp201.payePayable, 2);
  });
});

describe('buildPayrollJournalPlan — ETI larger than the PAYE it offsets', () => {
  it('blocks instead of emitting a credit gl_journal_lines would reject', async () => {
    routeFor({ ...HEADER, total_paye: 100, total_eti: 500 });
    const plan = await buildPayrollJournalPlan(COMPANY, RUN);

    const blocker = plan!.blockers.find((b) => b.code === 'eti_exceeds_paye');
    expect(blocker).toBeDefined();
    expect(blocker!.detail).toContain('400.00');
  });

  it('does not block on a rounding-sized excess within half a cent', async () => {
    routeFor({ ...HEADER, total_paye: 500, total_eti: 500.001 });
    const plan = await buildPayrollJournalPlan(COMPANY, RUN);

    expect(plan!.blockers.map((b) => b.code)).not.toContain('eti_exceeds_paye');
  });
});
