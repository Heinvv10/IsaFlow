/**
 * Wave 6 FQc (review #1575 L1), narrowed by wave 7 FW1 (W22 part 1): what an assignment to a weekly or fortnightly
 * employee refuses. Only a 3801 (the low-interest loan benefit, refused with loans: Hein ruling C, wave 7 FW2) is refused; every other 38xx, a
 * 3701 and a percent-of-RFI row are costed per period (fringeBenefits.ts). A monthly employee is never refused. The SQL
 * runs for real in w7-fw1-fringe-frequency.int.test.ts.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/neon', () => ({ sql: Object.assign(vi.fn(), { unsafe: (t: string) => t }) }));

import { assertComponentAssignableAtFrequency } from '@/modules/accounting/services/payroll/payrollFrequencyGuard';

/** A db that answers the component's code, then the employee's frequency. */
const db = (code: string, frequency: string) => {
  const answers = [[{ code }], [{ employee_number: 'E1', pay_frequency: frequency }]];
  return vi.fn(async () => answers.shift() ?? []) as never;
};
const outcome = (code: string, frequency: string) =>
  assertComponentAssignableAtFrequency('c', 'e', 'k', db(code, frequency)).then(() => 'ok', (e: { code?: string }) => e.code);

describe('assertComponentAssignableAtFrequency', () => {
  it('3801 (the loan benefit) on a weekly or fortnightly employee is refused with loans (ruling C)', async () => {
    expect(await outcome('3801', 'weekly')).toBe('PAY_FREQUENCY_REFUSED');
    expect(await outcome('3801', 'fortnightly')).toBe('PAY_FREQUENCY_REFUSED');
  });
  it.each(['3802', '3810', '3817', '3825', '3828', '3701', '3601', '3606', '4001', '4005'])('%s on a weekly employee is assignable (FW1)', async (code) => {
    expect(await outcome(code, 'weekly')).toBe('ok');
  });
  it('a monthly employee is never refused, a 3801 included', async () => {
    expect(await outcome('3801', 'monthly')).toBe('ok');
  });
});
