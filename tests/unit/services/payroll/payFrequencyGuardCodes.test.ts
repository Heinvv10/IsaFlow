/**
 * Wave 6 FQc (review #1575 L1), narrowed by wave 7 FW1 (W22 part 1): what an assignment to a weekly or fortnightly
 * employee refuses: a 3801 (the low-interest loan benefit, refused with loans: Hein ruling C, wave 7 FW2) and, since FW2,
 * every other hand-assigned 38xx earning outside NON_CASH_WHEN_ASSIGNED. What stays assignable (3810, 3817, 3825, 3828) is
 * exactly what the engine marks non-cash: checked here code by code against the engine itself. A 3701 and a percent-of-RFI
 * row are costed per period (fringeBenefits.ts). A monthly employee is never refused. The SQL runs for real in
 * w7-fw1-fringe-frequency.int.test.ts and w7-fw2-cash-fringe-frequency.int.test.ts.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/neon', () => ({ sql: Object.assign(vi.fn(), { unsafe: (t: string) => t }) }));

import { assertComponentAssignableAtFrequency } from '@/modules/accounting/services/payroll/payrollFrequencyGuard';
import { applyFringeBenefits } from '@/modules/accounting/services/payroll/fringeBenefits';
import type { EmployeeComponent } from '@/modules/accounting/services/payroll/payrollTypes';

/** A db that answers the component's code and type, then the employee's frequency. */
const db = (code: string, frequency: string, type = 'earning') => {
  const answers = [[{ code, component_type: type }], [{ employee_number: 'E1', pay_frequency: frequency }]];
  return vi.fn(async () => answers.shift() ?? []) as never;
};
const outcome = (code: string, frequency: string, type?: string) =>
  assertComponentAssignableAtFrequency('c', 'e', 'k', db(code, frequency, type)).then(() => 'ok', (e: { code?: string }) => e.code);

/** Whether a weekly run pays a hand-assigned earning of this code in cash: it reaches the calculator without isNonCash. */
const paidInCash = (code: string): boolean => {
  const row = { component: { id: code, name: code, sarsSourceCode: code, componentType: 'earning', isTaxable: true, isUifApplicable: true, isSdlApplicable: true }, amount: 100 } as EmployeeComponent;
  return applyFringeBenefits([row], [], null, { year: 2026, month: 6, start: '2026-06-06', end: '2026-06-12' },
    { frequency: 'weekly', payDate: '2026-06-12' })[0]!.isNonCash !== true;
};

describe('assertComponentAssignableAtFrequency', () => {
  it('3801 (the loan benefit) on a weekly or fortnightly employee is refused with loans (ruling C)', async () => {
    expect(await outcome('3801', 'weekly')).toBe('PAY_FREQUENCY_REFUSED');
    expect(await outcome('3801', 'fortnightly')).toBe('PAY_FREQUENCY_REFUSED');
  });
  it.each(['3810', '3817', '3825', '3828', '3701', '3601', '3606', '4001', '4005'])('%s on a weekly employee is assignable (FW1)', async (code) => {
    expect(await outcome(code, 'weekly')).toBe('ok');
  });
  it('every 38xx earning the engine does not mark non-cash is refused, and only those (FW2)', async () => {
    const codes = Array.from({ length: 100 }, (_, i) => `38${String(i).padStart(2, '0')}`);
    const cash = codes.filter(paidInCash);
    expect(cash).toEqual(expect.arrayContaining(['3801', '3802', '3803', '3804', '3805', '3806', '3813', '3816']));
    for (const frequency of ['weekly', 'fortnightly']) {
      const refused = [] as string[];
      for (const code of codes) if (await outcome(code, frequency) !== 'ok') refused.push(code);
      expect(refused, frequency).toEqual(cash);
    }
  });
  it('says why, and for a 3802 where the vehicle belongs', async () => {
    const says = (code: string) => assertComponentAssignableAtFrequency('c', 'e', 'k', db(code, 'weekly')).then(() => '', (e: Error) => e.message);
    expect(await says('3804')).toBe("Employee E1 is paid weekly, and a hand-entered fringe benefit (code 3804) would be paid out as cash, so it can't be given on weekly or fortnightly pay yet.");
    expect(await says('3802')).toContain('Record the vehicle on the employee profile instead.');
    expect(await says('3801')).toBe("Employee E1 is paid weekly, and loans aren't supported for weekly or fortnightly pay yet, a 3801 low-interest loan benefit included.");
  });
  it('a 38xx deduction pays nothing out, so it is not refused', async () => {
    expect(await outcome('3804', 'weekly', 'deduction')).toBe('ok');
  });
  it('a monthly employee is never refused, a 3801 included', async () => {
    expect(await outcome('3801', 'monthly')).toBe('ok');
    expect(await outcome('3804', 'monthly')).toBe('ok');
  });
});
