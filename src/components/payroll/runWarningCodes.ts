/**
 * The run page's knowledge of line result codes (PayrollRunWarnings), in a module of its own so a
 * census can hold BLOCKING_LINE_CODES to what the approval gate actually refuses on
 * (tests/integration/payrun-line-codes-census.int.test.ts).
 */

/** The group heading per code. An unknown code is headed "Other (CODE)", never one employee's message. */
export const GROUP_LABEL: Record<string, string> = {
  ETI_INDETERMINATE: 'ETI eligibility could not be determined — no ETI claimed',
  ETI_HOURS_UNKNOWN: 'Hours worked not recorded — ETI not apportioned by hours (or none claimed for hourly and daily staff)',
  ETI_MINIMUM_WAGE_UNKNOWN: 'No national minimum wage loaded for the period — ETI claimed without the minimum-wage test',
  ETI_MINIMUM_WAGE_FAILED: 'Basic pay below the national minimum wage — no ETI claimed',
  ETI_ID_DOB_MISMATCH: 'ID number and date of birth disagree — no ETI claimed',
  ETI_CONNECTED_OR_DOMESTIC_UNCHECKED: 'ETI claimed — confirm the employee is not a connected person or a domestic worker (not recorded)',
  // No longer raised (ET: Act 3 of 2026 made the April 2025 table law); kept so a line costed before still reads.
  ETI_TABLE_UNCONFIRMED: 'ETI claimed on a table that was unconfirmed for pay periods after 31 March 2026 (since confirmed by Act 3 of 2026)',
  PAYE_ZERO_ON_TAXABLE_INCOME: 'Taxable income above the threshold but zero PAYE — verify tax number and directive',
  MISSING_TAX_NUMBER: 'No SARS tax number — PAYE cannot be calculated',
  INVALID_TAX_NUMBER_FORMAT: 'Tax number invalid — must be 10 digits',
  DUPLICATE_TAX_NUMBER: 'Tax number already used by another employee',
  INVALID_ID_NUMBER: 'ID number must be 13 digits',
  MISSING_BANK_DETAILS: 'No bank details — EFT payment will fail',
  DEDUCTIONS_EXCEED_PAY: 'Deductions and tax exceed pay — reduce the deductions, then recalculate',
  LOAN_INSTALMENT_EXCEEDS_PAY: 'Loan instalment exceeds available pay. Payslip blocked for manual review',
  LOAN_DEDUCTION_MISSING: 'Loan instalment not taken — no active LOAN deduction; add it under Setup → Pay Components, then recalculate',
  LOAN_FRINGE_NOT_RECORDED: 'Loan fringe benefit not recorded — add the 3801 earning under Setup → Pay Components, then recalculate',
  UIF_CLAWBACK: 'A clawback reduced this month\'s UIF pay: check the earlier month\'s UI-19 / EMP201 for an over-declaration',
  OVERTIME_ABOVE_BCEA_THRESHOLD: 'Overtime multiplier paid above the BCEA earnings threshold — the BCEA rates do not bind; check the contract',
  DOUBLE_TIME_IN_HOLIDAY_PERIOD: 'Hours at 2x in a period with a public holiday: 2x is for Sunday work; holiday work of salaried staff goes under Public holiday work, or the day is paid three times',
  HOLIDAY_ABOVE_BCEA_THRESHOLD: 'Public holiday pay for a day not ordinarily worked, above the BCEA earnings threshold: s18(3) does not apply; check the contract',
  HOLIDAY_ON_SUNDAY: 'A public holiday on a Sunday not ordinarily worked: Sunday pay (BCEA s16) may be higher than the public holiday pay',
  HOLIDAY_TERMS_CHANGED: 'Public holiday work no longer fits how the employee is employed or how the earning is taxed',
  OVERTIME_SPLIT_NEEDED: 'Overtime hours do not fit a basic salary that starts, ends or changes in the pay period: enter them again on the pay run',
  HOLIDAY_SALARY_EARNING: 'Public holiday work priced on an earning not called "Basic Salary": check that it is the salary',
  OVERTIME_SALARY_EARNING: 'Overtime priced on an earning not called "Basic Salary": check that it is the salary',
  // W22 (wave 7 FW1): Seventh Schedule para 7(4) values the vehicle per month; SARS G02 Rev 16 states no weekly figure. Not blocking.
  // A 53rd weekly / 27th fortnightly pay day carries nil (twelve monthly values a year, #1973 rulings); its line message says so.
  FRINGE_PERIOD_VALUE_UNVERIFIED: 'A company vehicle on a weekly or fortnightly line: its twelve monthly values are spread over the year\'s 52 (or 26) pay days, so a 53rd (or 27th) pay day, or a pay day another run already carries, carries none. SARS states no per-period figure, so the conversion is unverified',
  // W1 (wave 7 W53): SARS's guide is silent on an extra pay day (PAYE-GEN-01-G21 (2027) Rev 1 p. 9); not blocking.
  WEEK_53_PAY_DAY: 'A 53rd weekly or 27th fortnightly pay day in the tax year — PAYE kept at ×52 / ×26 a period (SARS\'s guide is silent); an alternate tax period avoids it',
  RECURRING_NEEDS_PRO_RATA: 'A recurring component starts after the 27th or ends before month end — needs a manual pro-rata: use Edit dates on the employee\'s Pay Components, then recalculate',
};

/** Codes whose message carries the employee's own figures (a loan, an amount): shown per employee. */
export const OWN_FIGURES: ReadonlySet<string> = new Set([
  'DEDUCTIONS_EXCEED_PAY', 'LOAN_INSTALMENT_EXCEEDS_PAY', 'LOAN_DEDUCTION_MISSING', 'LOAN_FRINGE_NOT_RECORDED',
  'RECURRING_NEEDS_PRO_RATA', // the component and its dates
  'UIF_CLAWBACK', // the clawback and the UIF pay left
  'OVERTIME_ABOVE_BCEA_THRESHOLD', // the employee's earnings a year
  'HOLIDAY_ABOVE_BCEA_THRESHOLD', // the employee's earnings a year
  'DOUBLE_TIME_IN_HOLIDAY_PERIOD', // the period's holidays
  'HOLIDAY_ON_SUNDAY', // the date
  'HOLIDAY_TERMS_CHANGED', // the date and what to switch on or correct
  'OVERTIME_SPLIT_NEEDED', // the employee, the rate and what to enter
  'HOLIDAY_SALARY_EARNING', // the dates and the earning
  'OVERTIME_SALARY_EARNING', // the earning
  'FRINGE_PERIOD_VALUE_UNVERIFIED', // the vehicle's monthly and period values
]);

/** Line results the approval gate refuses on (payrollLineBlockers, payrollRecurringProRata): blocking, not warnings. */
export const BLOCKING_LINE_CODES: ReadonlySet<string> = new Set([
  'DEDUCTIONS_EXCEED_PAY', 'LOAN_DEDUCTION_MISSING', 'LOAN_INSTALMENT_EXCEEDS_PAY', 'LOAN_FRINGE_NOT_RECORDED',
  // payrollRecurringProRata.runProRataBlocker (the gate refuses a line carrying it, even once the row is fixed: recalculate).
  'RECURRING_NEEDS_PRO_RATA',
  // payrollRunHolidayGate
  'HOLIDAY_TERMS_CHANGED',
  // payrollRunOvertimeGate
  'OVERTIME_SPLIT_NEEDED',
]);

/** Every code the page labels or treats specially. */
export const KNOWN_LINE_CODES: readonly string[] = [...new Set([...Object.keys(GROUP_LABEL), ...OWN_FIGURES, ...BLOCKING_LINE_CODES])];
