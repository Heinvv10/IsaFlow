import { getEtiTable } from './taxTables';
import { getAge } from './payeEngine';
import type { EtiInput, EtiMissingInput, EtiResult } from './payrollTypes';

function monthsBetween(start: Date, end: Date): number {
  return (
    (end.getFullYear() - start.getFullYear()) * 12 +
    (end.getMonth() - start.getMonth())
  );
}

/** SARS reads the ETI table off a 160 ordinary-hour month. */
const ETI_NORMAL_HOURS = 160;

/**
 * The incentive for one employee for one month, per the SARS band table in
 * force on `input.periodDate`.
 *
 * `_taxYear` is retained for the existing call sites and is deliberately
 * unused: the bands changed on 1 April 2025, a month into tax year 2026, so
 * the tax year cannot select the table. See `getEtiTable` in taxTables.ts for
 * the bands and their SARS sources.
 */
export function calculateEti(input: EtiInput, _taxYear?: number): EtiResult {
  const table = getEtiTable(input.periodDate);
  const age = getAge(input.dateOfBirth, input.periodDate);
  const monthsEmployed = monthsBetween(input.employmentStartDate, input.periodDate) + 1;

  // An employee who worked less than a full 160-hour month has remuneration
  // grossed up to 160 hours before the table is read, and the incentive
  // reduced back in the same proportion (SARS PAYE-GEN-01-G05). Nobody is
  // grossed DOWN for working more than 160 hours.
  const hours = input.hoursWorked;
  const hoursFactor =
    hours != null && hours > 0 && hours < ETI_NORMAL_HOURS ? hours / ETI_NORMAL_HOURS : 1;
  const remuneration = input.monthlyRemuneration / hoursFactor;

  if (age < 18 || age > 35) {
    return {
      isEligible: false,
      isDeterminable: true,
      missingInputs: [],
      ineligibilityReason: 'Employee age must be 18–35',
      monthsEmployed,
      employmentYear: null,
      monthlyEti: 0,
    };
  }
  if (input.isUifExcluded) {
    return {
      isEligible: false,
      isDeterminable: true,
      missingInputs: [],
      ineligibilityReason: 'UIF-excluded employees do not qualify',
      monthsEmployed,
      employmentYear: null,
      monthlyEti: 0,
    };
  }
  if (remuneration >= table.ceiling) {
    return {
      isEligible: false,
      isDeterminable: true,
      missingInputs: [],
      ineligibilityReason: `Wage reaches the ETI wage ceiling of R${table.ceiling.toLocaleString()}`,
      monthsEmployed,
      employmentYear: null,
      monthlyEti: 0,
    };
  }
  if (monthsEmployed > 24) {
    return {
      isEligible: false,
      isDeterminable: true,
      missingInputs: [],
      ineligibilityReason: 'ETI window (24 months) expired',
      monthsEmployed,
      employmentYear: null,
      monthlyEti: 0,
    };
  }

  const employmentYear: 1 | 2 = monthsEmployed <= 12 ? 1 : 2;
  // The second 12 months are half the first throughout the table.
  const yearFactor = employmentYear === 1 ? 1 : 0.5;

  let normalisedEti: number;
  if (remuneration < table.minimumWage) {
    // Below the minimum wage the incentive is a share of remuneration, not nil.
    normalisedEti = remuneration * table.belowMinimumShare * yearFactor;
  } else if (remuneration <= table.flatUpTo) {
    normalisedEti = table.yearOneMax * yearFactor;
  } else {
    normalisedEti =
      (table.yearOneMax - table.taperRate * (remuneration - table.flatUpTo)) * yearFactor;
  }
  const monthlyEti = normalisedEti * hoursFactor;

  return {
    isEligible: true,
    isDeterminable: true,
    missingInputs: [],
    monthsEmployed,
    employmentYear,
    monthlyEti: Math.round(Math.max(0, monthlyEti) * 100) / 100,
  };
}

/**
 * Resolve ETI for an employee whose date of birth or start date may be absent.
 *
 * `calculateEti` requires both dates; without them age and months-employed are
 * unknowable, so eligibility cannot be assessed at all. Before this existed,
 * payrollCalculator guarded the call and substituted a hardcoded
 * `{ isEligible: false, monthlyEti: 0 }` — a fabricated determination that read
 * as "not eligible" and silently forfeited the credit. Every production run has
 * taken that branch: all 11 payroll_employees rows have a NULL date_of_birth.
 *
 * No ETI is claimed on unknown data and no date is invented. The gap is
 * reported instead, via `isDeterminable` / `missingInputs`, and
 * `validateEti` turns it into a warning on the run.
 */
export function resolveEtiForEmployee(
  input: Omit<EtiInput, 'dateOfBirth' | 'employmentStartDate'> & {
    dateOfBirth?: Date | null;
    employmentStartDate?: Date | null;
  },
  _taxYear?: number,
): EtiResult {
  const missingInputs: EtiMissingInput[] = [];
  if (!input.dateOfBirth) missingInputs.push('date_of_birth');
  if (!input.employmentStartDate) missingInputs.push('employment_start_date');

  if (missingInputs.length > 0) {
    return {
      isEligible: false,
      // Deliberately NO ineligibilityReason: nothing was determined.
      isDeterminable: false,
      missingInputs,
      monthsEmployed: 0,
      employmentYear: null,
      monthlyEti: 0,
    };
  }

  return calculateEti(
    {
      ...input,
      dateOfBirth: input.dateOfBirth as Date,
      employmentStartDate: input.employmentStartDate as Date,
    },
  );
}
