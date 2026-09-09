/**
 * K-080 adjacent cases — band edges, the 12/13-month change, the 160-hour
 * normalisation, and the date on which the table itself changes.
 *
 * Every expected figure below is computed by hand from the SARS tables quoted
 * in etiEngine-k080-sars-tables.test.ts, not read back off the implementation.
 */
import { describe, it, expect } from 'vitest';

import { calculateEti } from '@/modules/accounting/services/payroll/etiEngine';
import type { EtiInput } from '@/modules/accounting/services/payroll/payrollTypes';

const DOB = new Date('1998-06-15');

function input(
  monthlyRemuneration: number,
  periodDate: string,
  employmentStartDate: string,
  hoursWorked?: number,
): EtiInput {
  return {
    dateOfBirth: DOB,
    employmentStartDate: new Date(employmentStartDate),
    periodDate: new Date(periodDate),
    monthlyRemuneration,
    isUifExcluded: false,
    ...(hoursWorked === undefined ? {} : { hoursWorked }),
  };
}

const eti = (i: EtiInput) => calculateEti(i).monthlyEti;

describe('calculateEti — band edges of the 1 March 2022 table', () => {
  const feb2025 = (rem: number) => input(rem, '2025-02-28', '2024-12-01');

  it('pays the flat R1,500 at exactly the R2,000 minimum wage', () => {
    expect(eti(feb2025(2_000))).toBeCloseTo(1_500, 2);
  });

  it('pays 75% one cent below the minimum wage', () => {
    // 0.75 × 1999.99 = 1499.9925
    expect(eti(feb2025(1_999.99))).toBeCloseTo(1_499.99, 2);
  });

  it('still pays the flat R1,500 at the top of the flat band', () => {
    expect(eti(feb2025(4_499.99))).toBeCloseTo(1_500, 2);
  });

  it('pays almost nothing one cent below the R6,500 ceiling', () => {
    // 1500 − 0.75 × (6499.99 − 4500) = 0.0075
    expect(eti(feb2025(6_499.99))).toBeCloseTo(0.01, 2);
  });

  it('is ineligible at the ceiling itself, not merely paid zero', () => {
    const r = calculateEti(feb2025(6_500));
    expect(r.isEligible).toBe(false);
    expect(r.monthlyEti).toBe(0);
  });
});

describe('calculateEti — band edges of the 1 April 2025 table', () => {
  const may2025 = (rem: number) => input(rem, '2025-05-31', '2025-03-01');

  it('pays the flat R1,500 at exactly the R2,500 minimum wage', () => {
    expect(eti(may2025(2_500))).toBeCloseTo(1_500, 2);
  });

  it('pays 60% one cent below the minimum wage', () => {
    // 0.60 × 2499.99 = 1499.994
    expect(eti(may2025(2_499.99))).toBeCloseTo(1_499.99, 2);
  });

  it('still pays the flat R1,500 at the top of the flat band', () => {
    expect(eti(may2025(5_499.99))).toBeCloseTo(1_500, 2);
  });

  it('is ineligible at the R7,500 ceiling', () => {
    expect(calculateEti(may2025(7_500)).isEligible).toBe(false);
  });

  it('is still eligible one cent below it', () => {
    const r = calculateEti(may2025(7_499.99));
    expect(r.isEligible).toBe(true);
    expect(r.monthlyEti).toBeCloseTo(0.01, 2);
  });
});

describe('calculateEti — the 12th and 13th months', () => {
  // monthsBetween(start, period) + 1, so a 1 June 2024 start is month 12 in
  // May 2025 and month 13 in June 2025.
  it('is still first-year in month 12 and pays the full R1,500', () => {
    const r = calculateEti(input(5_000, '2025-05-31', '2024-06-01'));
    expect(r.monthsEmployed).toBe(12);
    expect(r.employmentYear).toBe(1);
    expect(r.monthlyEti).toBeCloseTo(1_500, 2);
  });

  it('drops to the second-year R750 in month 13', () => {
    const r = calculateEti(input(5_000, '2025-06-30', '2024-06-01'));
    expect(r.monthsEmployed).toBe(13);
    expect(r.employmentYear).toBe(2);
    expect(r.monthlyEti).toBeCloseTo(750, 2);
  });

  it('is still claimable in month 24 and gone in month 25', () => {
    expect(calculateEti(input(5_000, '2025-05-31', '2023-06-01')).monthsEmployed).toBe(24);
    expect(calculateEti(input(5_000, '2025-05-31', '2023-06-01')).isEligible).toBe(true);
    expect(calculateEti(input(5_000, '2025-06-30', '2023-06-01')).isEligible).toBe(false);
  });
});

describe('calculateEti — the 160-hour normalisation', () => {
  it('grosses a half-month up to 160 hours and prorates the incentive back', () => {
    // 80 hours at R2,500 → R5,000 for 160 hours → flat R1,500 → × 80/160 = R750.
    // Without the normalisation R2,500 sits in the flat band and pays R1,500.
    expect(eti(input(2_500, '2025-05-31', '2025-03-01', 80))).toBeCloseTo(750, 2);
  });

  it('disqualifies a part-month employee whose full-month rate is over the ceiling', () => {
    // 80 hours at R4,000 → R8,000 for 160 hours, past the R7,500 ceiling.
    // Unnormalised, R4,000 would have drawn the full R1,500.
    const r = calculateEti(input(4_000, '2025-05-31', '2025-03-01', 80));
    expect(r.isEligible).toBe(false);
    expect(r.monthlyEti).toBe(0);
  });

  it('lifts a very low part-month wage into the flat band', () => {
    // 40 hours at R700 → R2,800 for 160 hours → flat R1,500 → × 40/160 = R375.
    // Unnormalised, R700 would pay 60% = R420.
    expect(eti(input(700, '2025-05-31', '2025-03-01', 40))).toBeCloseTo(375, 2);
  });

  it('never grosses down an employee who worked more than 160 hours', () => {
    expect(eti(input(5_000, '2025-05-31', '2025-03-01', 200))).toBeCloseTo(1_500, 2);
    expect(eti(input(5_000, '2025-05-31', '2025-03-01', 160))).toBeCloseTo(1_500, 2);
  });

  it('ignores absent and zero hours rather than dividing by them', () => {
    expect(eti(input(5_000, '2025-05-31', '2025-03-01'))).toBeCloseTo(1_500, 2);
    expect(eti(input(5_000, '2025-05-31', '2025-03-01', 0))).toBeCloseTo(1_500, 2);
  });
});

describe('calculateEti — the day the table changed', () => {
  it('reads the old table on 31 March 2025 and the new one on 1 April 2025', () => {
    // R5,000: old table tapers from R4,500 → R1,125; new table is flat → R1,500.
    expect(eti(input(5_000, '2025-03-31', '2025-03-01'))).toBeCloseTo(1_125, 2);
    expect(eti(input(5_000, '2025-04-01', '2025-03-01'))).toBeCloseTo(1_500, 2);
  });

  it('reads the 1 March 2022 table for any earlier period', () => {
    expect(eti(input(1_500, '2022-03-31', '2022-03-01'))).toBeCloseTo(1_125, 2);
    expect(eti(input(1_500, '2019-08-31', '2019-06-01'))).toBeCloseTo(1_125, 2);
  });
});

describe('calculateEti — eligibility still gates the new bands', () => {
  it('pays a below-minimum-wage employee nothing when UIF-excluded', () => {
    const r = calculateEti({ ...input(1_000, '2025-05-31', '2025-03-01'), isUifExcluded: true });
    expect(r.isEligible).toBe(false);
    expect(r.monthlyEti).toBe(0);
  });

  it('pays a below-minimum-wage employee nothing when out of the age band', () => {
    const r = calculateEti({
      ...input(1_000, '2025-05-31', '2025-03-01'),
      dateOfBirth: new Date('1980-06-15'),
    });
    expect(r.isEligible).toBe(false);
    expect(r.monthlyEti).toBe(0);
  });
});
