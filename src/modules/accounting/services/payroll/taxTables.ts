export interface TaxBracket {
  from: number;
  to: number;
  baseTax: number;
  rate: number;
}

export interface TaxYearConfig {
  year: number;
  brackets: TaxBracket[];
  primaryRebate: number;
  secondaryRebate: number;
  tertiaryRebate: number;
  thresholdBelow65: number;
  threshold65to74: number;
  threshold75plus: number;
  medicalCreditMainAndFirst: number;
  medicalCreditAdditional: number;
  uifCeiling: number;
  sdlThresholdAnnual: number;
}

/**
 * One ETI band table, effective from a period date.
 *
 * The incentive is NOT a function of the tax year: the table changed on
 * 1 April 2025, a month into tax year 2026 (Mar 2025 – Feb 2026), so a config
 * keyed on the tax year cannot express it. Selection is on the period date.
 *
 * Sources — SARS, *Employment Tax Incentive (ETI)*; SARS, *ETI changes with
 * effect from 1 April 2025*; SARS *Guide for Employers in respect of the
 * Employment Tax Incentive* (PAYE-GEN-01-G05). Second-12-months figures are
 * half the first-12-months figures throughout, per the same tables.
 */
export interface EtiTable {
  /** First period date on which this table applies, inclusive (yyyy-mm-dd). */
  from: string;
  /** Monthly minimum wage for 160 ordinary hours. */
  minimumWage: number;
  /** Share of remuneration payable below `minimumWage`, first 12 months. */
  belowMinimumShare: number;
  /** Upper bound of the flat band; `yearOneMax` is payable up to here. */
  flatUpTo: number;
  /** Maximum monthly incentive, first 12 months. */
  yearOneMax: number;
  /** Cents lost per rand of remuneration above `flatUpTo`, first 12 months. */
  taperRate: number;
  /** Remuneration at or above which nothing is claimable. */
  ceiling: number;
}

/** Ascending by `from`; `getEtiTable` picks the last one that has taken effect. */
const ETI_TABLES: EtiTable[] = [
  // 1 Mar 2022 – 31 Mar 2025: R0–R1,999.99 → 75%; R2,000–R4,499.99 → R1,500;
  // R4,500–R6,499.99 → R1,500 − 75%×(rem − 4,500); R6,500+ → nil.
  {
    from: '2022-03-01',
    minimumWage: 2_000,
    belowMinimumShare: 0.75,
    flatUpTo: 4_500,
    yearOneMax: 1_500,
    taperRate: 0.75,
    ceiling: 6_500,
  },
  // From 1 Apr 2025: R0–R2,499.99 → 60%; R2,500–R5,499.99 → R1,500;
  // R5,500–R7,499.99 → R1,500 − 75%×(rem − 5,500); R7,500+ → nil.
  {
    from: '2025-04-01',
    minimumWage: 2_500,
    belowMinimumShare: 0.60,
    flatUpTo: 5_500,
    yearOneMax: 1_500,
    taperRate: 0.75,
    ceiling: 7_500,
  },
];

/** Local-calendar yyyy-mm-dd; the period date is a calendar date, not an instant. */
function toIsoDate(date: Date): string {
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${mm}-${dd}`;
}

/** The ETI table in force on `periodDate`. */
export function getEtiTable(periodDate: Date): EtiTable {
  const iso = toIsoDate(periodDate);
  let selected = ETI_TABLES[0] as EtiTable;
  for (const table of ETI_TABLES) {
    if (table.from <= iso) selected = table;
  }
  return selected;
}

const TAX_2025: TaxYearConfig = {
  year: 2025,
  brackets: [
    { from: 0,         to: 237_100,   baseTax: 0,       rate: 0.18 },
    { from: 237_101,   to: 370_500,   baseTax: 42_678,  rate: 0.26 },
    { from: 370_501,   to: 512_800,   baseTax: 77_362,  rate: 0.31 },
    { from: 512_801,   to: 673_000,   baseTax: 121_475, rate: 0.36 },
    { from: 673_001,   to: 857_900,   baseTax: 179_147, rate: 0.39 },
    { from: 857_901,   to: 1_817_000, baseTax: 251_258, rate: 0.41 },
    { from: 1_817_001, to: Infinity,  baseTax: 644_489, rate: 0.45 },
  ],
  primaryRebate:   17_235,
  secondaryRebate:  9_444,
  tertiaryRebate:   3_145,
  thresholdBelow65:  95_750,
  threshold65to74:  148_217,
  threshold75plus:  165_689,
  medicalCreditMainAndFirst: 364,
  medicalCreditAdditional:   246,
  uifCeiling:      17_712,
  sdlThresholdAnnual: 500_000,
};

const TAX_2026: TaxYearConfig = {
  ...TAX_2025,
  year: 2026,
};

const TAX_TABLE_REGISTRY: Record<number, TaxYearConfig> = {
  2025: TAX_2025,
  2026: TAX_2026,
};

export function getTaxYear(periodMonth: number, periodYear: number): number {
  // SA tax year ends in February; March starts the new year.
  // periodMonth 3 (March) of periodYear 2024 → taxYear 2025 (ends Feb 2025)
  return periodMonth >= 3 ? periodYear + 1 : periodYear;
}

export function getTaxYearConfig(taxYear: number): TaxYearConfig {
  const config = TAX_TABLE_REGISTRY[taxYear];
  if (!config) {
    const latestYear = Math.max(...Object.keys(TAX_TABLE_REGISTRY).map(Number));
    const fallback = TAX_TABLE_REGISTRY[latestYear];
    if (!fallback) {
      throw new Error(`No tax configuration found for year ${taxYear}`);
    }
    return fallback;
  }
  return config;
}

export function computeAnnualTax(annualIncome: number, brackets: TaxBracket[]): number {
  for (const bracket of brackets) {
    if (annualIncome <= bracket.to) {
      return bracket.baseTax + bracket.rate * (annualIncome - bracket.from + 1);
    }
  }
  const last = brackets[brackets.length - 1];
  if (!last) {
    throw new Error('No tax brackets provided');
  }
  return last.baseTax + last.rate * (annualIncome - last.from + 1);
}
