/**
 * termsReasons (wave 7 FW2): what calculate says about the terms a weekly or fortnightly run cannot cost. A benefit that is due
 * only because the old frequency's run that paid it is reopened names that run and what to do with it, never "end it"; the SQL
 * that tells the two apart runs in w7-fw2-guard-period and w7-fw2-left-out-rows.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/neon', () => ({ sql: Object.assign(vi.fn(), { unsafe: (t: string) => t }) }));

import { termsReasons } from '@/modules/accounting/services/payroll/payrollFrequencyTerms';

const february = { pay_frequency: 'monthly', period_year: 2026, period_month: 2, period_start: '2026-02-01', period_end: '2026-02-28' };
const week = (period_start: string, period_end: string) => ({ pay_frequency: 'weekly', period_year: 2026, period_month: 2, period_start, period_end });
const said = (row: Record<string, unknown>) => termsReasons(row, '2026-02-28').map((r) => r.detail);

describe('termsReasons', () => {
  it('a benefit due only because February is reopened: back to monthly pay, approve that run again, and move once more', () => {
    expect(said({ awaiting: [{ employee: 'E1', component: 'Meals', runs: [february] }] })).toEqual([
      "employee E1's Meals was paid by the monthly run for 2026-02 until that run was reopened: change the employee back to monthly pay, "
      + 'approve that run again, then change the pay frequency once more and calculate this run',
    ]);
  });

  it('on a run that already pays the employee: that run is cancelled first, since they cannot change frequency on it', () => {
    expect(said({ awaiting: [{ employee: 'E1', component: 'Meals', runs: [february], calculated: true }] })).toEqual([
      "employee E1's Meals was paid by the monthly run for 2026-02 until that run was reopened: cancel this run, change the employee back to "
      + 'monthly pay, approve that run again, then change the pay frequency once more and create and calculate this run again',
    ]);
  });

  it('two reopened weeks are named by their days', () => {
    const [only, ...rest] = said({ awaiting: [{ employee: 'E1', component: 'Meals', runs: [week('2026-02-15', '2026-02-21'), week('2026-02-22', '2026-02-28')] }] });
    expect(rest).toEqual([]);
    expect(only).toContain('was paid by the weekly runs for 15\u201321 Feb 2026 and 22\u201328 Feb 2026 until those runs were reopened: change the employee back to weekly pay, approve those runs again');
  });

  it('any other such benefit is still ended, beside one that waits for its run', () => {
    const all = said({ awaiting: [{ employee: 'E1', component: 'Meals', runs: [february] }], cash_benefit: ['E2'], paid_to: { E2: '2026-02-28' } });
    expect(all).toHaveLength(2);
    expect(all[1]).toContain('employees E2 have a hand-entered fringe benefit');
    expect(all[1]).toContain('end it before this pay period starts on 28 Feb 2026 (E2: on 28 Feb 2026, the last day already paid)');
    expect(said({ awaiting: null })).toEqual([]);
  });
});
