/**
 * Overtime hours and reimbursive travel km on a pay run (wave 6 RI, migration 1017). Pure.
 *
 * OVERTIME. An hours row carrying `rateMultiplier` is overtime: amount = hours x the hourly rate x the multiplier, priced on
 * the server in whole cents (overtimeAmountCents) and stored, so the line costs what was entered. The multiplier is 1.5
 * (BCEA 75 of 1997 s10(2): "at least one and one-half times the employee's wage for overtime worked") or 2.0 (s16(1):
 * Sunday work, "double the employee's wage for each hour worked" unless the employee ordinarily works on a Sunday;
 * s18(2)(b)(i): public-holiday work, "at least double"). G21 (2027) p. 33: overtime is taxed with the period's pay (3607).
 * The hourly rate is the employee's, or for a monthly employee their basic pay / (hours a week x 52 / 12).
 * BCEA s6(3): the Minister's earnings-threshold determination takes employees above it out of the overtime sections, so an
 * employee earning above it gets a multiplier only by contract: warned OVERTIME_ABOVE_BCEA_THRESHOLD, never refused.
 *
 * TRAVEL. A km row is a reimbursive travel allowance at amount / km a km. SARS "Guide for employers in respect of
 * allowances" (Travel Allowance, from 1 March 2018) and the SARS travel FAQ:
 *   - the part within the prescribed rate a km (taxTables.reimbursiveRatePerKm) is not subject to employees' tax: code
 *     3703 when nothing above the rate and no other travel compensation (a 3701 allowance) is paid, else code 3702;
 *   - the part above the rate, "irrespective of the kilometers travelled", is remuneration: code 3722, PAYE, UIF and SDL.
 * There is no distance threshold (coordinator ruling 2026-11-16: the 8 000 / 12 000 km limits were removed from 1 March
 * 2018), so km to date never change the figure (the oracle's ri-reimbursive-above-prescribed-3702-3722 states 8 000 prior km).
 */
import { formatMoney } from '@/lib/money/formatMoney';
import { normaliseSarsCode, payeTreatment } from './payeAnnualPayment';
import { TRAVEL_CODE } from './fringeBenefits';
import { getTaxYearConfig } from './taxTables';
import type { EmployeeComponent, PayrollEmployee, ValidationResult } from './payrollTypes';

export const OVERTIME_MULTIPLIERS: readonly number[] = [1.5, 2];
export const TRAVEL_WITHIN_RATE_CODE = '3702';
export const TRAVEL_NOT_TAXABLE_CODE = '3703';
export const TRAVEL_EXCESS_CODE = '3722';
export const OVERTIME_ABOVE_BCEA_THRESHOLD = 'OVERTIME_ABOVE_BCEA_THRESHOLD';

/**
 * BCEA s6(3) earnings thresholds a year, by the date each took effect, checked against the Gazette text. Both notices exclude
 * employees above the figure from ss9, 10, 11, 12, 14, 15, 16, 17(2) and 18(3) (not s18(2)). "Earnings" is regular annual
 * remuneration before deductions, without employer contributions, subsistence and transport allowances, achievement awards
 * and overtime pay. The warnings are advice: a caution, never a refusal.
 */
const BCEA_THRESHOLDS: ReadonlyArray<{ from: string; annual: number; source: string }> = [
  { from: '2025-04-01', annual: 261_748.45, source: 'GN R.5970, Government Gazette 52232, 7 March 2025' },
  { from: '2026-05-01', annual: 269_600.9, source: 'GN 7384, Government Gazette 54544, 17 April 2026' },
];

/** The notice in force on a date: its figure and where it was gazetted; null before the first one held here. */
export function bceaThresholdNoticeAt(dateIso: string): { annual: number; source: string } | null {
  return [...BCEA_THRESHOLDS].reverse().find((t) => t.from <= dateIso) ?? null;
}

export const bceaThresholdAt = (dateIso: string): number | null => bceaThresholdNoticeAt(dateIso)?.annual ?? null;

const cents = (n: number) => Math.round(n * 100);
// A public holiday row (payrollHolidayPay) carries a multiplier too, but is not overtime at a multiplier.
const isOvertime = (c: EmployeeComponent) => c.rateMultiplier != null && c.quantityUnit === 'hour' && !c.holiday;
const isTravel = (c: EmployeeComponent) => c.quantityUnit === 'km' && c.component.componentType === 'earning';

/** Rows the hours-and-days machinery (payrollRunHours, the grid's hours cell) must leave alone: overtime and km. */
export const isRunInputUnitRow = (c: Pick<EmployeeComponent, 'rateMultiplier' | 'quantityUnit'>): boolean =>
  c.rateMultiplier != null || c.quantityUnit === 'km';

/** hours x rate x multiplier in cents: hours and rate to hundredths first, the multiplier (1.5 or 2) exact. */
export const overtimeAmountCents = (hours: number, hourlyRate: number, multiplier: number): number =>
  Math.round((Math.round(hours * 100) * Math.round(hourlyRate * 100) * multiplier) / 100);

/**
 * The ordinary hourly rate, unrounded; null when it cannot be told (the write refuses, naming what is missing). A salaried
 * employee's rate is the period's basic over the period's hours: hours a week x 52 / the periods a year (12 monthly,
 * 26 fortnightly, 52 weekly; FQc), so a weekly basic is not divided as if it were a month's.
 */
export function exactHourlyRate(
  employee: Pick<PayrollEmployee, 'payBasis' | 'hourlyRate' | 'dailyRate' | 'hoursPerDay' | 'hoursPerWeek'> & { payFrequency?: string }, periodBasic: number,
): number | null {
  const periods = PERIODS_A_YEAR[employee.payFrequency ?? 'monthly'];
  // Fail closed (review of #1580 L1): a frequency this release does not know is never priced as if it were monthly.
  if (periods == null) throw new Error(`Overtime cannot be priced for pay frequency '${String(employee.payFrequency)}'.`);
  const weeksPerPeriod = 52 / periods;
  const rate = employee.payBasis === 'hourly' ? employee.hourlyRate
    : employee.payBasis === 'daily' ? (employee.dailyRate != null && employee.hoursPerDay ? employee.dailyRate / employee.hoursPerDay : null)
      : employee.hoursPerWeek && periodBasic > 0 ? periodBasic / (employee.hoursPerWeek * weeksPerPeriod) : null;
  return rate == null || !(rate > 0) ? null : rate;
}

/** The hourly rate overtime is priced at: the ordinary rate to the cent. */
export function overtimeHourlyRate(employee: Parameters<typeof exactHourlyRate>[0], periodBasic: number): number | null {
  const rate = exactHourlyRate(employee, periodBasic);
  return rate == null ? null : cents(rate) / 100;
}

/**
 * The line's components with each km row split as SARS treats it: the part within the prescribed rate (3702 / 3703, not
 * taxed, not UIF or SDL remuneration) and the excess (3722, taxed with periodic pay, UIF and SDL). Other rows unchanged.
 */
export function splitTravelRows(components: EmployeeComponent[], taxYear: number): EmployeeComponent[] {
  if (!components.some(isTravel)) return components;
  const prescribed = getTaxYearConfig(taxYear).reimbursiveRatePerKm;
  const otherCompensation = components.some((c) => c.component.componentType === 'earning' && c.amount !== 0
    && normaliseSarsCode(c.component.sarsSourceCode) === TRAVEL_CODE);
  return components.flatMap((c): EmployeeComponent[] => {
    if (!isTravel(c)) return [c];
    const km = Number(c.quantity ?? 0);
    const withinCents = Math.min(cents(c.amount), Math.round(Math.round(km * 100) * Math.round(prescribed * 100) / 100));
    const excess = (cents(c.amount) - withinCents) / 100;
    const within = withinCents / 100;
    const code = excess > 0 || otherCompensation ? TRAVEL_WITHIN_RATE_CODE : TRAVEL_NOT_TAXABLE_CODE;
    const rows: EmployeeComponent[] = [];
    if (within !== 0 || excess === 0) {
      rows.push({ ...c, amount: within, reimbursiveTravel: true, component: { ...c.component, sarsSourceCode: code, isTaxable: false, isUifApplicable: false, isSdlApplicable: false,
        name: `${c.component.name}: ${km} km within the prescribed ${formatMoney(prescribed)} a km` } });
    }
    if (excess !== 0) {
      rows.push({ ...c, amount: excess, quantity: null, quantityUnit: null, reimbursiveTravel: true, component: { ...c.component, sarsSourceCode: TRAVEL_EXCESS_CODE,
        isTaxable: true, isUifApplicable: true, isSdlApplicable: true, name: `${c.component.name}: above the prescribed rate a km (taxed)` } });
    }
    return rows;
  });
}

/** Periods a year of each pay frequency; a run pays only employees of its own frequency, so the employee's is the run's. */
export const PERIODS_A_YEAR: Record<string, number> = { monthly: 12, fortnightly: 26, weekly: 52 };

// GN R.5970 and GN 7384, "earnings": subsistence and transport allowances and payments for overtime worked are not
// remuneration. SARS codes (999m_sars_source_codes, local and foreign twin): travel and reimbursive travel, subsistence,
// overtime. An allowance captured under another code (3713, 3714) is counted: nothing says what it is for.
const NOT_EARNINGS_CODES = new Set(['3701', '3751', '3702', '3752', '3703', '3753', '3722', '3772',
  '3704', '3754', '3705', '3755', '3715', '3765', '3716', '3766', '3607', '3657',
  // The employer's medical and retirement fund contributions: GN "earnings" leaves them out.
  '3810', '3860', '3817', '3867', '3825', '3875', '3828', '3878']);

/**
 * A year of the line's regular earnings, for the s6(3) threshold: periodic earnings, leaving out overtime, holiday work,
 * travel and the codes above.
 */
export function regularAnnualEarnings(components: EmployeeComponent[], periodsInYear: number): number {
  return components.filter((c) => c.component.componentType === 'earning' && !isOvertime(c) && !c.holiday && !isTravel(c)
    && !NOT_EARNINGS_CODES.has(normaliseSarsCode(c.component.sarsSourceCode)) && payeTreatment(c.component.sarsSourceCode) === 'periodic')
    .reduce((t, c) => t + c.amount, 0) * periodsInYear;
}

/**
 * OVERTIME_ABOVE_BCEA_THRESHOLD: overtime at a multiplier for an employee whose regular earnings, a year, pass the s6(3)
 * threshold. Regular = periodic earnings: an annual payment (3605 bonus) or a lump sum is not annualised (review #1580 L2).
 */
export function overtimeThresholdWarnings(components: EmployeeComponent[], periodEndIso: string, periodsInYear: number): ValidationResult[] {
  const overtime = components.filter(isOvertime);
  const notice = bceaThresholdNoticeAt(periodEndIso);
  if (overtime.length === 0 || notice == null) return [];
  const annual = regularAnnualEarnings(components, periodsInYear);
  if (annual <= notice.annual) return [];
  return [{ code: OVERTIME_ABOVE_BCEA_THRESHOLD, severity: 'warning',
    message: `Overtime is paid at ${overtime.map((c) => `${c.rateMultiplier}x`).join(' and ')}, but this employee earns about ${formatMoney(annual)} a year, `
      + `above the BCEA earnings threshold of ${formatMoney(notice.annual)} (${notice.source}). `
      + 'The BCEA overtime rates do not bind above it: pay a multiplier only if the contract says so.' }];
}
