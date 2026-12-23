/**
 * The loan's annual interest rate as the user types it: a percentage (15 = 15% a year). It is stored in
 * `payroll_loans.annual_interest_rate` (NUMERIC(6,4)) and calculated with as a fraction (0.15), so more than two
 * decimals of a percent is refused rather than rounded away on save.
 */
const MAX_PERCENT = 200; // the API refuses a fraction above 2

export type LoanRateParse = { ok: true; rate: number } | { ok: false; error: string };

export function parseLoanRatePercent(text: string): LoanRateParse {
  const value = text.trim().replace(/\s*%$/, '').replace(',', '.');
  if (text.trim() === '') return { ok: true, rate: 0 };
  if (!/^(\d+(\.\d{0,2})?|\.\d{1,2})$/.test(value) || Number(value) > MAX_PERCENT) {
    return { ok: false, error: `Enter the annual rate as a percentage from 0 to ${MAX_PERCENT} with at most 2 decimals, e.g. 15` };
  }
  return { ok: true, rate: Math.round(Number(value) * 100) / 10000 };
}

/** The stored interest fraction as the percentage the user reads (0.0015 -> 0.15). */
export function fractionAsPercent(fraction: number): number {
  return Math.round(fraction * 1_000_000) / 10_000;
}
