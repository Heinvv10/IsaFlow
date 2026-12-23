import { afterEach, describe, expect, it, vi } from 'vitest';
import { officialRateFor } from '@/modules/accounting/services/payroll/payrollLoanOfficialRate';

afterEach(() => { vi.unstubAllEnvs(); });

describe('the SARS official rate of a pay period', () => {
  it.each([
    [2024, 12, 0.0875], [2025, 1, 0.0875], [2025, 2, 0.085], [2025, 5, 0.085], [2025, 6, 0.0825], [2025, 8, 0.0825],
    [2025, 9, 0.08], [2025, 11, 0.08], [2025, 12, 0.0775], [2026, 5, 0.0775], [2026, 6, 0.08], [2026, 9, 0.08],
    [2026, 10, 0.0825], [2027, 3, 0.0825],
  ])('%i-%i is %f', (year, month, rate) => {
    expect(officialRateFor(year, month)).toBe(rate);
  });

  it('takes the earliest rate in the table for a period before it', () => {
    expect(officialRateFor(2023, 1)).toBe(0.0875);
  });

  it('is not overridden by the environment', () => {
    vi.stubEnv('SARS_OFFICIAL_RATE', '0.2');
    expect(officialRateFor(2026, 10)).toBe(0.0825);
  });
});
