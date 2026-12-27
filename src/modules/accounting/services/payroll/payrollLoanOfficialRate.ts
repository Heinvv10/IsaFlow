import { formatDisplayDate } from '@/utils/dateFormat';

/**
 * The SARS "official rate of interest" (Seventh Schedule para 1) by the month it took effect, used for the
 * low-interest loan benefit. The rule: the repo rate plus 1%, from the first day of the month after the repo rate
 * changes, so a pay period's month decides it. Source: SARS PAYE-GEN-01-G02 §4.8, interest table 3 (Oct 2026).
 *
 * ADD A ROW after every repo rate change. The last row holds until then, and a stale last row is how 8.5% stayed in
 * use after the rate had moved. No environment value overrides the table.
 */
const OFFICIAL_RATES: ReadonlyArray<readonly [from: string, rate: number]> = [
  ['2023-06', 0.0925],
  ['2024-10', 0.09],
  ['2024-12', 0.0875],
  ['2025-02', 0.085],
  ['2025-06', 0.0825],
  ['2025-09', 0.08],
  ['2025-12', 0.0775],
  ['2026-06', 0.08],
  ['2026-10', 0.0825],
];

/**
 * After this many months without a new row, the run says so. The rate is set every two months, and the warning has to be able
 * to appear on a run the tax tables can calculate: a longer wait first fired after their last month.
 */
const STALE_AFTER_MONTHS = 3;

const monthOf = (periodYear: number, periodMonth: number) => `${periodYear}-${String(periodMonth).padStart(2, '0')}`;

/** A loan needs the official rate of a period the table does not cover. */
export class NoOfficialRateError extends Error {
  readonly code = 'NO_OFFICIAL_RATE';

  constructor(periodYear: number, periodMonth: number) {
    super(`No official rate on file for ${monthOf(periodYear, periodMonth)}, so the low-interest loan benefit cannot be worked out.`);
    this.name = 'NoOfficialRateError';
  }
}

/** The rate for a pay period; null before the first row. */
export function officialRateFor(periodYear: number, periodMonth: number): number | null {
  const month = monthOf(periodYear, periodMonth);
  return OFFICIAL_RATES.filter(([from]) => from <= month).at(-1)?.[1] ?? null;
}

/** Whether the newest row is more than STALE_AFTER_MONTHS older than the pay period. */
export function officialRateIsStale(periodYear: number, periodMonth: number): boolean {
  const [year, month] = OFFICIAL_RATES.at(-1)![0].split('-').map(Number) as [number, number];
  return (periodYear - year) * 12 + (periodMonth - month) > STALE_AFTER_MONTHS;
}

/** The warning on a line whose loan was costed at a rate that may be out of date. */
export const STALE_OFFICIAL_RATE_WARNING = {
  code: 'LOAN_OFFICIAL_RATE_STALE',
  severity: 'warning' as const,
  message: `The last SARS rate in IsaFlow is from ${formatDisplayDate(`${OFFICIAL_RATES.at(-1)![0]}-01`)}. `
    + 'Check whether SARS has published a new one.',
};
