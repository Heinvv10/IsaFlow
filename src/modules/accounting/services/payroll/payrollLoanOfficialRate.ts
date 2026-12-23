/**
 * The SARS "official rate of interest" (Seventh Schedule para 1) by the month it took effect, used for the
 * low-interest loan benefit. Source: SARS PAYE-GEN-01-G02 rev 16 §4.8, interest table 3 (Oct 2026). Every change
 * falls on the 1st of a month, so a pay period's month decides it. The last row holds until a new one is added here;
 * no environment value overrides it.
 */
const OFFICIAL_RATES: ReadonlyArray<readonly [from: string, rate: number]> = [
  ['2024-12', 0.0875],
  ['2025-02', 0.085],
  ['2025-06', 0.0825],
  ['2025-09', 0.08],
  ['2025-12', 0.0775],
  ['2026-06', 0.08],
  ['2026-10', 0.0825],
];

/** The rate for a pay period. A period before the first row takes the first row's rate. */
export function officialRateFor(periodYear: number, periodMonth: number): number {
  const month = `${periodYear}-${String(periodMonth).padStart(2, '0')}`;
  return (OFFICIAL_RATES.filter(([from]) => from <= month).at(-1) ?? OFFICIAL_RATES[0]!)[1];
}
