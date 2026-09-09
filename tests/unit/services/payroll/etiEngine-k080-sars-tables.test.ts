/**
 * K-080 RED — the ETI engine matches neither SARS table.
 *
 * Official SARS tables (Employment Tax Incentive, sars.gov.za):
 *
 *   1 March 2022 – 31 March 2025   (min wage R2,000 for 160 hours)
 *     R0        – R1,999.99   75% of remuneration        (37.5% in year 2)
 *     R2,000    – R4,499.99   R1,500                     (R750)
 *     R4,500    – R6,499.99   R1,500 − 75%×(rem−4,500)   (R750 − 37.5%×(rem−4,500))
 *     R6,500+                 nil
 *
 *   From 1 April 2025            (min wage R2,500 for 160 hours)
 *     R0        – R2,499.99   60% of remuneration        (30% in year 2)
 *     R2,500    – R5,499.99   R1,500                     (R750)
 *     R5,500    – R7,499.99   R1,500 − 75%×(rem−5,500)   (R750 − 37.5%×(rem−5,500))
 *     R7,500+                 nil
 *
 * taxTables.ts carries ONE config — floor 2,000, ceiling 7,500, taper anchored
 * at 4,500 — which is the old floor and taper start bolted to the new ceiling.
 * It matches neither table, and three things follow:
 *
 *  1. Below the floor the engine returns R0 instead of the 75%/60% share, so
 *     the lowest-paid qualifying employees are silently paid nothing.
 *  2. The taper slope is 1,500/3,000 = 0.50 where SARS specifies 0.75, so
 *     mid-band employees are under-claimed.
 *  3. Before April 2025 the ceiling is 1,000 too high, so the engine claims ETI
 *     for employees who did not qualify — an overclaim to SARS, not a shortfall.
 *
 * The last group of tests is the design defect underneath all three: the table
 * changed on 1 April 2025, mid-way through tax year 2026 (Mar 2025–Feb 2026).
 * A config keyed on the tax year cannot express that, so the engine must select
 * on the PERIOD date.
 */
import { describe, it, expect } from 'vitest';

import { calculateEti } from '@/modules/accounting/services/payroll/etiEngine';
import type { EtiInput } from '@/modules/accounting/services/payroll/payrollTypes';

/** 27 years old, well inside the 18–35 band, on both period dates below. */
const DOB = new Date('1998-06-15');

function input(
  monthlyRemuneration: number,
  periodDate: string,
  employmentStartDate: string,
): EtiInput {
  return {
    dateOfBirth: DOB,
    employmentStartDate: new Date(employmentStartDate),
    periodDate: new Date(periodDate),
    monthlyRemuneration,
    isUifExcluded: false,
  };
}

/** First 12 months, period May 2025 → the 1 April 2025 table. */
const yearOneMay2025 = (rem: number) => input(rem, '2025-05-31', '2025-03-01');
/** Second 12 months, period May 2025. */
const yearTwoMay2025 = (rem: number) => input(rem, '2025-05-31', '2024-01-01');
/** First 12 months, period February 2025 → the 1 March 2022 table. */
const yearOneFeb2025 = (rem: number) => input(rem, '2025-02-28', '2024-12-01');

describe('calculateEti — 1 April 2025 table, first 12 months', () => {
  it('pays R1,500 for the R5,000 employee in the flat band', () => {
    // R2,500–R5,499.99 → R1,500. The engine tapers from R4,500 instead.
    expect(calculateEti(yearOneMay2025(5_000), 2026).monthlyEti).toBeCloseTo(1_500, 2);
  });

  it('pays 60% of remuneration below the R2,500 minimum wage', () => {
    expect(calculateEti(yearOneMay2025(2_000), 2026).monthlyEti).toBeCloseTo(1_200, 2);
  });

  it('pays 60% for a very low wage rather than nothing', () => {
    expect(calculateEti(yearOneMay2025(1_000), 2026).monthlyEti).toBeCloseTo(600, 2);
  });

  it('tapers at 75c in the rand from R5,500', () => {
    // 1500 − 0.75 × (6000 − 5500) = 1125
    expect(calculateEti(yearOneMay2025(6_000), 2026).monthlyEti).toBeCloseTo(1_125, 2);
  });

  it('pays nothing at the R7,500 ceiling', () => {
    expect(calculateEti(yearOneMay2025(7_500), 2026).monthlyEti).toBeCloseTo(0, 2);
  });
});

describe('calculateEti — 1 April 2025 table, second 12 months', () => {
  it('pays R750 for the R5,000 employee in the flat band', () => {
    expect(calculateEti(yearTwoMay2025(5_000), 2026).monthlyEti).toBeCloseTo(750, 2);
  });

  it('pays 30% of remuneration below R2,500', () => {
    expect(calculateEti(yearTwoMay2025(2_000), 2026).monthlyEti).toBeCloseTo(600, 2);
  });
});

describe('calculateEti — 1 March 2022 table still applies before April 2025', () => {
  it('pays 75% of remuneration below the R2,000 minimum wage', () => {
    expect(calculateEti(yearOneFeb2025(1_500), 2025).monthlyEti).toBeCloseTo(1_125, 2);
  });

  it('claims nothing at R6,500, which was the ceiling then', () => {
    // The engine claims R500 here against a ceiling that did not yet exist.
    expect(calculateEti(yearOneFeb2025(6_500), 2025).monthlyEti).toBeCloseTo(0, 2);
  });

  it('tapers from R4,500 at 75c in the rand', () => {
    // 1500 − 0.75 × (5000 − 4500) = 1125
    expect(calculateEti(yearOneFeb2025(5_000), 2025).monthlyEti).toBeCloseTo(1_125, 2);
  });
});

describe('calculateEti — the table changed mid-tax-year', () => {
  it('gives different answers for March and May 2025, both inside tax year 2026', () => {
    // March 2025 is the last month of the old table; May 2025 is on the new one.
    const march = calculateEti(input(5_000, '2025-03-31', '2025-03-01'), 2026).monthlyEti;
    const may = calculateEti(yearOneMay2025(5_000), 2026).monthlyEti;

    expect(march).toBeCloseTo(1_125, 2);
    expect(may).toBeCloseTo(1_500, 2);
    expect(march).not.toBeCloseTo(may, 2);
  });
});
