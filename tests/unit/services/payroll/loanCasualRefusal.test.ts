// What the refusal of a casual loan says, and in which month the limit is passed.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sql } from '@/lib/neon';
import { assertCasualRoomForNewLoan } from '@/modules/accounting/services/payroll/payrollLoanExemption';
import { monthOf, monthOverLimit, type CasualLoan } from '@/modules/accounting/services/payroll/payrollCasualLimit';

vi.mock('@/lib/neon', () => ({ sql: vi.fn() }));
vi.mock('@/modules/accounting/services/core/auditTrailService', () => ({ logAuditOrThrow: vi.fn() }));

const nov = monthOf(2026, 11);
const loan = (principal: number, starts: number, repaid: CasualLoan['repaid'] = [], ends: number | null = null): CasualLoan =>
  ({ id: `${principal}-${starts}`, employeeId: 'e1', principal, starts, ends, repaid });
const refusal = async (owed: number, principal: number) => {
  vi.mocked(sql).mockResolvedValueOnce((owed ? [{ id: 'a', employee_id: 'e1', principal: owed, starts: nov, ends: null, repaid: [] }] : []) as never);
  const err = await assertCasualRoomForNewLoan('c1', 'e1', principal, nov).then(() => null, (e: Error) => e);
  return err?.message.replace(/\s/g, ' ');
};

beforeEach(() => { vi.mocked(sql).mockReset(); });

describe('a new casual loan over the limit', () => {
  it('with nothing else owed, says the loan itself is more than the limit', async () => {
    expect(await refusal(0, 3500)).toBe('A casual loan is exempt only up to R 3 000.00 owed at any time. This loan of R 3 500.00 is more than that.');
  });

  it('with something owed, says in which month and how much that would be', async () => {
    expect(await refusal(100, 2900.01)).toBe('A casual loan is exempt only while the employee owes no more than R 3 000.00 on such loans. '
      + 'In November 2026 that would be R 3 000.01.');
  });
});

describe('the month in which casual loans pass the limit', () => {
  it('a repayment before the month lowers what is owed; one in the month does not', () => {
    expect(monthOverLimit(loan(2900, nov), [loan(2900, nov - 2, [{ month: nov - 1, amount: 2800 }])])).toBeNull();
    expect(monthOverLimit(loan(2900, nov), [loan(2900, nov - 2, [{ month: nov, amount: 2800 }])])).toEqual({ month: nov, owed: 5800 });
  });

  it('a later loan is judged in its own start month against an earlier subject', () => {
    expect(monthOverLimit(loan(2000, nov - 3), [loan(1500, nov)])).toEqual({ month: nov, owed: 3500 });
    expect(monthOverLimit(loan(2000, nov - 3, [], nov - 1), [loan(1500, nov)])).toBeNull();
  });

  it('two loans that each run beside a long one but not beside each other are allowed', () => {
    const long = loan(1000, nov - 6);
    expect(monthOverLimit(long, [loan(2000, nov - 5, [], nov - 4), loan(2000, nov - 2)])).toBeNull();
  });
});
