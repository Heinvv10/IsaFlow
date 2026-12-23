/**
 * Wave 7 FW2 (review round 3): the directives a line stores. A monthly line names its one as before; a weekly or fortnightly
 * line lists every one it applied in `applied`, and its `id` is a text that is no directive's (APPLIED_PER_PAY_DAY).
 */
import { describe, expect, it } from 'vitest';
import {
  APPLIED_PER_PAY_DAY, appliedDirectiveId, directiveAtFrequency, regularPayDirectivePaye, type RegularPayDirective,
} from '@/modules/accounting/services/payroll/directiveRegularPay';
import { slotDayOf, type AppliedDirective, type PaidRun } from '@/modules/accounting/services/payroll/directiveSlotTaken';
import type { PayFrequency } from '@/modules/accounting/services/payroll/payrollTypes';

const window = { endsOn: '2027-02-28', effectiveDate: '2026-03-02' };
const fixed: RegularPayDirective = { id: 'b', number: 'B2', type: 'fixed_amount', rate: null, fixedAmount: 2500, ...window };
const percent: RegularPayDirective = { id: 'p', number: null, type: 'fixed_percentage', rate: 0.2, fixedAmount: null, ...window };
const stored = (d: RegularPayDirective, frequency: PayFrequency, earlier?: AppliedDirective[]) => {
  const covers = earlier && { units: [{ unit: 1, monthly: 1000 }, { unit: 2, monthly: 2500 }], assumed: [], earlier };
  const at = directiveAtFrequency({ current: d, ended: null }, frequency, '2026-03-08', covers).current!;
  return regularPayDirectivePaye(at, { periodic: 5000, annual: 0, tablesAnnualPayment: 0 }).results[0]!.directive!;
};

describe('the directives a line stores', () => {
  it('a monthly line: its one directive, in the fields it always had', () => {
    expect(stored(fixed, 'monthly')).toEqual({ id: 'b', number: 'B2', type: 'fixed_amount', rate: null, fixedAmount: 2500 });
    expect(stored(percent, 'monthly')).toEqual({ id: 'p', number: null, type: 'fixed_percentage', rate: 0.2, fixedAmount: null });
  });

  it('a weekly or fortnightly line: every directive applied, the pay date\'s own first, and no directive\'s id where one was', () => {
    const a = { id: 'a', number: 'A1', on: '2026-03-01' };
    expect(stored(fixed, 'weekly', [a])).toEqual({
      id: APPLIED_PER_PAY_DAY, applied: [{ id: 'b', number: 'B2', on: '2026-03-08' }, a],
      number: 'B2', type: 'fixed_amount', rate: null, fixedAmount: 807.7, units: [1, 2],
    });
    for (const f of ['weekly', 'fortnightly'] as const) {
      expect(stored(percent, f)).toEqual({
        id: APPLIED_PER_PAY_DAY, applied: [{ id: 'p', number: null, on: '2026-03-08' }], number: null, type: 'fixed_percentage', rate: 0.2, fixedAmount: null,
      });
    }
  });

  it('the directive in force on the pay date is read from either shape', () => {
    expect(appliedDirectiveId(stored(fixed, 'monthly'))).toBe('b');
    expect(appliedDirectiveId(stored(fixed, 'weekly', [{ id: 'a', number: null, on: '2026-03-01' }]))).toBe('b');
    expect(appliedDirectiveId(null)).toBeNull();
  });

  it('the pay day of a unit: the run\'s own, less a period for each slot back', () => {
    const run = (frequency: 'weekly' | 'fortnightly', payDate: string): PaidRun => ({ runId: 'r', frequency, periodStart: payDate, periodEnd: payDate, payDate });
    expect([1, 2].map((u) => slotDayOf(run('weekly', '2026-03-08'), u))).toEqual(['2026-03-01', '2026-03-08']);
    expect([1, 2, 3, 4].map((u) => slotDayOf(run('fortnightly', '2026-03-15'), u))).toEqual(['2026-03-01', '2026-03-01', '2026-03-15', '2026-03-15']);
  });
});
