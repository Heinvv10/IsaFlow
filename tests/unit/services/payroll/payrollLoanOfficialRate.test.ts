import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import { officialRateFor, officialRateIsStale, STALE_OFFICIAL_RATE_WARNING } from '@/modules/accounting/services/payroll/payrollLoanOfficialRate';

afterEach(() => { vi.unstubAllEnvs(); });

describe('the SARS official rate of a pay period', () => {
  it.each([
    [2023, 6, 0.0925], [2024, 9, 0.0925], [2024, 10, 0.09], [2024, 11, 0.09],
    [2024, 12, 0.0875], [2025, 1, 0.0875], [2025, 2, 0.085], [2025, 5, 0.085], [2025, 6, 0.0825], [2025, 8, 0.0825],
    [2025, 9, 0.08], [2025, 11, 0.08], [2025, 12, 0.0775], [2026, 5, 0.0775], [2026, 6, 0.08], [2026, 9, 0.08],
    [2026, 10, 0.0825], [2027, 3, 0.0825],
  ])('%i-%i is %f', (year, month, rate) => {
    expect(officialRateFor(year, month)).toBe(rate);
  });

  it('has no rate for a period before 1 June 2023', () => {
    expect(officialRateFor(2023, 5)).toBeNull();
  });

  it('is not overridden by the environment', () => {
    vi.stubEnv('SARS_OFFICIAL_RATE', '0.2');
    expect(officialRateFor(2026, 10)).toBe(0.0825);
  });
});

describe('a table nobody has added a row to', () => {
  // The newest row is from 1 October 2026.
  it.each([[2026, 10, false], [2027, 1, false], [2027, 2, true], [2028, 1, true]])('%i-%i stale: %s', (year, month, stale) => {
    expect(officialRateIsStale(year, month)).toBe(stale);
  });
});

// A rate can rightly stay the same for longer, so the notice names the date and asks for a check; it never says the rate is wrong.
describe('the notice about an old rate', () => {
  it('says which date the last rate is from, asks for a check and blocks nothing', () => {
    expect(STALE_OFFICIAL_RATE_WARNING).toEqual({
      code: 'LOAN_OFFICIAL_RATE_STALE', severity: 'warning',
      message: 'The last SARS rate in IsaFlow is from 01 Oct 2026. Check whether SARS has published a new one.',
    });
  });
});

describe('who asks for the rate', () => {
  // Only a calculation: a payslip or certificate shows the stored benefit, so viewing one is never refused.
  it('is only the pay run calculation and its dry run report', () => {
    const files = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (
      e.isDirectory() ? files(path.join(dir, e.name)) : /\.tsx?$/.test(e.name) ? [path.join(dir, e.name)] : []));
    const askers = ['src', 'pages'].flatMap(files)
      .filter((f) => !f.endsWith('payrollLoanOfficialRate.ts') && /officialRateFor\(/.test(fs.readFileSync(f, 'utf8')))
      .map((f) => path.basename(f)).sort();
    expect(askers).toEqual(['payrollLoanWithholding.ts', 'payrollRunService.ts']);
  });
});
