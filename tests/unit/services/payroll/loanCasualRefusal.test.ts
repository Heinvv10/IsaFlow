// What the refusal of a new casual loan says: what is still owed, only when something is.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sql } from '@/lib/neon';
import { assertCasualRoomForNewLoan } from '@/modules/accounting/services/payroll/payrollLoanExemption';

vi.mock('@/lib/neon', () => ({ sql: vi.fn() }));
vi.mock('@/modules/accounting/services/core/auditTrailService', () => ({ logAuditOrThrow: vi.fn() }));

const refusal = async (owed: number, principal: number) => {
  vi.mocked(sql).mockResolvedValueOnce([{ total: owed }] as never);
  const err = await assertCasualRoomForNewLoan('c1', 'e1', principal).then(() => null, (e: Error) => e);
  return err?.message.replace(/\s/g, ' ');
};

beforeEach(() => { vi.mocked(sql).mockReset(); });

describe('a new casual loan over the limit', () => {
  it('with nothing owed, says the loan itself is more than the limit', async () => {
    expect(await refusal(0, 3500)).toBe('A casual loan is exempt only up to R 3 000.00 owed at any time. This loan of R 3 500.00 is more than that.');
  });

  it('with something owed, says how much', async () => {
    expect(await refusal(100, 2900.01)).toBe('A casual loan is exempt only while the employee owes no more than R 3 000.00 on such loans. '
      + 'R 100.00 is still owed, so this loan of R 2 900.01 is too much.');
  });
});
