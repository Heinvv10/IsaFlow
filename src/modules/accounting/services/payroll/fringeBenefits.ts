/**
 * Taxable fringe benefits that depend on facts about the employee rather than on a pay component: the company
 * vehicle (SARS 3802) and the travel allowance (3701). Pure: no database, no clock.
 *
 * Sources, each checked against the published text:
 *  - Company vehicle: 3.5% of the vehicle's determined value a month, 3.25% where a maintenance plan was included in
 *    the purchase price. Seventh Schedule para 7; PAYE-GEN-01-G21 (2027 tax year) Rev 1 p. 5 (PDF page 5), "Fringe
 *    benefit: employer - owned provided motor vehicles".
 *  - Travel allowance: 80% of it is remuneration for employees' tax; where the employer is satisfied that at least
 *    80% of the use of the vehicle for the year of assessment will be for business, only 20%. G21 p. 5,
 *    "Travelling allowance"; Fourth Schedule para 7 (the PAYE inclusion rule the guide restates).
 *  - The same 80 / 20 on the vehicle benefit: SARS e@syFile Employer Reconciliation BRS V25.3.0 code 4582, p. 105
 *    ("The portion (80 or 20%) of the allowance and benefit which is subject to PAYE", listing 3802). NAMED LIMIT:
 *    G21 itself states the 80 / 20 rule only for the travel allowance; the vehicle benefit rests on the BRS wording
 *    and the Seventh Schedule, which were not re-fetched in this PR (MEDIUM confidence, the oracle fixture says so).
 *
 * The full benefit is the IRP5 figure (code 3802 / 3701); only the PAYE inclusion is reduced. UIF and SDL on a
 * benefit follow its component's flags, as for any earning (payrollCalculator's non-cash design note).
 *
 * Weekly and fortnightly lines (W22 part 1, wave 7 FW1; engine 23):
 *  - Every benefit is judged on the run's own dates (period.start / end), not its EMP201 month: the row that decides is
 *    the one covering the most of the run's days (selectBenefit), as a month's.
 *  - The vehicle: Seventh Schedule para 7(4)(a) values the private use "as respects each such month" (3.5% / 3.25% of
 *    the determined value; Income Tax Act 58 of 1962 as quoted in SARS Interpretation Note 72 (22 March 2013) p. 27).
 *    SARS PAYE-GEN-01-G02 (Fringe Benefits) Rev 16 (08-04-2026) p. 5-6 and p. 11 says a benefit's cash equivalent is
 *    "apportioned and is deemed to have accrued on a monthly or weekly basis during the year at the same intervals that
 *    the employee receives his/her cash remuneration" (right of use of an asset; accommodation the same), but G02 p. 9
 *    says the vehicle benefit "accrues monthly" and states no weekly figure. So the year's twelve monthly values are
 *    spread over its P pay-day slots (P = 52 or 26), never more than twelve in a tax year (coordinator rulings, #1973):
 *    the pay date's slot k = floor((pay date - 1 March of its tax year) / 7 or 14) + 1 (payDaySlot), and the line
 *    carries C(min(k, P)) - C(min(k - 1, P)), C(x) = round2(monthly x 12 x x / P): cumulative rounding, so 52 weeks
 *    sum to exactly 12 x monthly, and a 53rd weekly (27th fortnightly) slot carries nil. The item keeps the monthly
 *    value and the slot (periodValue) and the line warns FRINGE_PERIOD_VALUE_UNVERIFIED: UNVERIFIED.
 *    ONE SLOT, ONE RUN (round 3 ruling): a slot another non-cancelled run of the same frequency already carries for the
 *    employee is nil on this line, its message naming that run (vehicleSlotHeld; at.slotHeldBy). A pay weekday moved by
 *    even ONE day can give two pay dates one slot (Sundays to 30 Aug 2026, then Saturdays; or a late last-year week
 *    created after a 1 March move), so this check, not the pay-week lock, is what keeps a tax year at or under
 *    12 x monthly. setPayWeekSettings still refuses a move while a final run of this tax year or any open weekly or
 *    fortnightly run exists, so such schedules are rare.
 *    ACCEPTED LIMITS (coordinator ruling B, #1973): the slot is the calendar's, not the employee's, so a starter whose
 *    first pay day is slot 53 (27) gets nil that period (no WEEK_53_PAY_DAY warning: the calendar's slot 53 is not the
 *    employee's 53rd pay day). A move to a LATER weekday can still SKIP a slot (Saturdays to 29 Aug 2026, then Sundays:
 *    slot 27 is never paid), so that year carries less than 12 x monthly, never more. The repeated slot is closed.
 *  - A 3701 or 38xx component row is already the period's amount: an amount entered for a weekly employee is the week's.
 *  - A percent-of-RFI row is a rate, not an amount: rfi.costPercentOfRfi costs it on the line's own RFI (that week's or
 *    fortnight's RFI-flagged earnings), so it follows the period's pay with no conversion here.
 *  - The 80 / 20 inclusion does not depend on the frequency.
 * NAMED LIMIT (para 7(4)(b)): a vehicle used for part of a period is valued for the whole period, as a month is today;
 * para 7(4)(b) apportions a part month by its days. Logged for the coordinator (it moves monthly figures too).
 */
import { normaliseSarsCode } from './payeAnnualPayment';
import { markNonCashEmployerBenefits } from './employerContributions';
import { periodsInYear } from './annualisationFactor';
import { dayNumber, PERIOD_DAYS, taxYearStartOf } from './payFrequencyPeriods';
import type { EmployeeComponent, PayFrequency, PayrollComponent, PayrollPeriod } from './payrollTypes';

/** The run that already carries a vehicle pay-day slot for the employee (vehicleSlotHeld): its id and its label. */
export interface SlotHolder { runId: string; label: string }

/**
 * How a line is paid, for its vehicle (FW1): monthly, or weekly / fortnightly with the run's pay date (payDateOf) and,
 * when another run already carries that pay date's slot for the employee, that run (the vehicle is then nil).
 */
export type FringeCadence = { frequency: 'monthly' }
  | { frequency: Exclude<PayFrequency, 'monthly'>; payDate: string; slotHeldBy?: SlotHolder };

export type FringeKind = 'company_vehicle' | 'travel_allowance' | 'medical_gross_up';

export interface FringeBenefit {
  id: string;
  kind: FringeKind;
  /** The vehicle's determined value (Seventh Schedule para 7); null for a travel allowance. */
  determinedValue: number | null;
  maintenancePlan: boolean;
  /** The employer is satisfied that at least 80% of the use will be for business: PAYE takes 20%, not 80%. */
  businessUseAtLeast80: boolean;
  /** YYYY-MM-DD. */
  effectiveFrom: string;
  effectiveTo: string | null;
}

export const VEHICLE_CODE = '3802';
export const TRAVEL_CODE = '3701';
/** G21 p. 5: the monthly fringe benefit rate of the determined value. */
export const VEHICLE_BENEFIT_RATE = 0.035;
/** G21 p. 5: with a maintenance plan included in the purchase price. */
export const VEHICLE_BENEFIT_RATE_MAINTENANCE_PLAN = 0.0325;
/** G21 p. 5: the share of the allowance or benefit that is remuneration. */
export const PAYE_INCLUSION_DEFAULT = 0.8;
/** G21 p. 5: where the employer is satisfied that at least 80% of the use is business. */
export const PAYE_INCLUSION_BUSINESS_USE = 0.2;

/** A real calendar day, YYYY-MM-DD (2026-02-31 is not). */
export function isRealIsoDay(s: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]);
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

/** The monthly vehicle fringe benefit (the IRP5 figure, code 3802). */
export function vehicleMonthlyBenefit(determinedValue: number, maintenancePlan: boolean): number {
  return round2(determinedValue * (maintenancePlan ? VEHICLE_BENEFIT_RATE_MAINTENANCE_PLAN : VEHICLE_BENEFIT_RATE));
}

/** The line warning on a weekly or fortnightly vehicle value (monthly x 12 / P a slot): SARS states no per-period figure. */
export const FRINGE_PERIOD_VALUE_UNVERIFIED = 'FRINGE_PERIOD_VALUE_UNVERIFIED';

/** The pay date's slot in its tax year (1 March to end February): floor(days since 1 March / 7 or 14) + 1. */
export function payDaySlot(frequency: Exclude<PayFrequency, 'monthly'>, payDate: string): number {
  return Math.floor((dayNumber(payDate) - dayNumber(taxYearStartOf(payDate))) / PERIOD_DAYS[frequency]) + 1;
}

/**
 * A monthly figure's share on the pay-day slot of `payDate` (the vehicle, FW1; an IRP3(c) amount, FW2): slot k of P
 * carries C(min(k, P)) - C(min(p, P)), C(x) = round2(monthly x 12 x x / P), where p (`after`) is the slot the year is
 * already spread to: `lastSlot`, else k - 1. So the year's P slots sum to exactly 12 x monthly and a slot past P (a 53rd
 * weekly / 27th fortnightly pay day) is nil (rulings, #1973). Only the IRP3(c) amount passes a `lastSlot`.
 */
export function monthlyValueAtSlot(
  monthly: number, frequency: Exclude<PayFrequency, 'monthly'>, payDate: string, lastSlot: number | null = null,
): { amount: number; periodsInYear: number; slot: number; after: number } {
  const P = periodsInYear(frequency);
  const slot = payDaySlot(frequency, payDate);
  const after = lastSlot ?? slot - 1;
  const C = (x: number): number => round2((monthly * 12 * Math.min(Math.max(x, 0), P)) / P);
  return { amount: round2(C(slot) - C(after)), periodsInYear: P, slot, after };
}

/** A weekly / fortnightly vehicle value: the monthly value, its slot k and P, and the run already holding k (periodValue on the item). */
export interface VehiclePeriodValue { monthly: number; periodsInYear: number; slot: number; heldBy?: SlotHolder }

/**
 * The vehicle benefit for one pay period. Monthly: the monthly value (para 7(4)(a)). Weekly / fortnightly: slot k of P
 * carries C(min(k, P)) - C(min(k - 1, P)), C(x) = round2(monthly x 12 x x / P): the year sums to 12 x monthly to the
 * cent and a slot past P is nil (rulings, #1973). A slot another run already carries for the employee (`at.slotHeldBy`,
 * vehicleSlotHeld) is nil too, so no tax year passes 12 x monthly. UNVERIFIED off monthly (see the header).
 */
export function vehiclePeriodBenefit(determinedValue: number, maintenancePlan: boolean, at: FringeCadence): { amount: number; periodValue?: VehiclePeriodValue } {
  const monthly = vehicleMonthlyBenefit(determinedValue, maintenancePlan);
  if (at.frequency === 'monthly') return { amount: monthly };
  const { amount, periodsInYear: P, slot } = monthlyValueAtSlot(monthly, at.frequency, at.payDate);
  if (at.slotHeldBy) return { amount: 0, periodValue: { monthly, periodsInYear: P, slot, heldBy: at.slotHeldBy } };
  return { amount, periodValue: { monthly, periodsInYear: P, slot } };
}

export function payeInclusionRate(businessUseAtLeast80: boolean): number {
  return businessUseAtLeast80 ? PAYE_INCLUSION_BUSINESS_USE : PAYE_INCLUSION_DEFAULT;
}

/**
 * The PAYE inclusion of an earning, by its code: an explicit rate wins; a travel allowance (3701) with none is 80%
 * (G21 p. 5, Hein 2026-11-08: every existing 3701 earning); every other code has none (taxed whole). The one place the
 * default lives: the calculator and applyFringeBenefits both read it.
 */
export function effectiveInclusionRate(code: string | null | undefined, given: number | undefined): number | undefined {
  return given ?? (normaliseSarsCode(code) === TRAVEL_CODE ? payeInclusionRate(false) : undefined);
}

/** The part of an amount that is remuneration for PAYE, to the cent. */
export function includedInPaye(amount: number, share: number): number {
  return round2(amount * share);
}

const ymd = (y: number, m: number, d: number): string => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

/** The days a run reads: its own dates (weekly, fortnightly), else its calendar month. */
function periodBounds(period: PayrollPeriod): { first: string; end: string; days: number } {
  if (period.start && period.end) return { first: period.start, end: period.end, days: dayNumber(period.end) - dayNumber(period.start) + 1 };
  const last = new Date(Date.UTC(period.year, period.month, 0)).getUTCDate();
  return { first: ymd(period.year, period.month, 1), end: ymd(period.year, period.month, last), days: last };
}

/** The days of the run's period (a month, or a weekly / fortnightly run's own dates) a benefit's dates cover (both ends inclusive); 0 when they do not touch it. */
export function benefitDaysInPeriod(b: Pick<FringeBenefit, 'effectiveFrom' | 'effectiveTo'>, period: PayrollPeriod): number {
  const { first, end } = periodBounds(period);
  const from = b.effectiveFrom > first ? b.effectiveFrom : first;
  const to = b.effectiveTo !== null && b.effectiveTo < end ? b.effectiveTo : end;
  return from > to ? 0 : dayNumber(to) - dayNumber(from) + 1;
}

/** A benefit counts for the month if its dates touch it (para 7 values the use per month). */
export function benefitActiveInPeriod(b: Pick<FringeBenefit, 'effectiveFrom' | 'effectiveTo'>, period: PayrollPeriod): boolean {
  return benefitDaysInPeriod(b, period) > 0;
}

/** Kinds whose absence is itself a treatment (a travel allowance at 80%, the medical split): they have an implicit default row. */
const HAS_IMPLICIT_DEFAULT: ReadonlySet<FringeKind> = new Set<FringeKind>(['travel_allowance', 'medical_gross_up']);

/**
 * The one row of a kind that decides a month (a weekly or fortnightly run: its own days, FW1): the one covering the most days of it, a tie going to whichever covers the
 * month's last day (for two rows, the later start). For a kind with an implicit default (travel at 80%, the medical
 * split) the days no row covers are the default's own: a row covering fewer days than that does not decide the month
 * (a gross-up recorded from 11-30 leaves November the split; a first business-use travel record from 06-25 leaves June
 * at 80%). A vehicle has no default: any month it touches carries it, even for one day (the Seventh Schedule values the
 * use per month, so a vehicle that covers 1 day of the month is intended to carry it). A mid-month car swap or flag change therefore
 * never counts two benefits and never blocks the run. NAMED LIMIT: the Seventh Schedule values the use per month; the
 * most-days rule is IsaFlow's, not stated in the SARS guide.
 */
export function selectBenefit(benefits: readonly FringeBenefit[], kind: FringeKind, period: PayrollPeriod): FringeBenefit | undefined {
  const { end, days } = periodBounds(period);
  const rows = benefits
    .filter((b) => b.kind === kind && benefitActiveInPeriod(b, period))
    .sort((a, b) => benefitDaysInPeriod(b, period) - benefitDaysInPeriod(a, period) || b.effectiveFrom.localeCompare(a.effectiveFrom));
  const best = rows[0];
  if (!best || !HAS_IMPLICIT_DEFAULT.has(kind)) return best;
  const bestDays = benefitDaysInPeriod(best, period);
  const uncovered = days - rows.reduce((n, r) => n + benefitDaysInPeriod(r, period), 0);
  if (uncovered > bestDays) return undefined;
  const coversLast = best.effectiveTo === null || best.effectiveTo >= end;
  return uncovered === bestDays && !coversLast ? undefined : best;
}

/** A recorded benefit that cannot be put on the payslip: the caller says so on the line, never drops it silently. */
export class FringeBenefitConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FringeBenefitConfigError';
  }
}

type RatedComponent = EmployeeComponent & { payeInclusionRate?: number };

/**
 * The components a run costs with the employee's fringe benefits applied: a non-cash 3802 earning at the monthly
 * vehicle benefit (one per month, selectBenefit), the PAYE inclusion rate on a 3701 travel allowance, and a 3810
 * earning marked non-cash (or, with the explicit medical_gross_up opt-in, kept as the cash it is paid as). Input is not
 * mutated. Throws FringeBenefitConfigError, rather than leaving a benefit off the payslip, when a vehicle is recorded
 * and the company has no 3802 earning to carry it, or the employee already has an assigned 3802 earning.
 */
export function applyFringeBenefits(
  components: readonly EmployeeComponent[],
  benefits: readonly FringeBenefit[],
  vehicleComponent: PayrollComponent | null,
  period: PayrollPeriod,
  /** How the line is paid (FW1): a weekly / fortnightly vehicle is its pay-day slot's share. Required: no silent monthly. */
  at: FringeCadence,
): EmployeeComponent[] {
  const travel = selectBenefit(benefits, 'travel_allowance', period);
  const rated: RatedComponent[] = components.map((c) =>
    travel && c.component.componentType === 'earning' && normaliseSarsCode(c.component.sarsSourceCode) === TRAVEL_CODE
      ? { ...c, payeInclusionRate: payeInclusionRate(travel.businessUseAtLeast80) }
      : c);
  const v = selectBenefit(benefits, 'company_vehicle', period);
  if (v) {
    if (v.determinedValue === null) throw new FringeBenefitConfigError('A company vehicle benefit has no determined value');
    if (!vehicleComponent) {
      throw new FringeBenefitConfigError('A company vehicle is recorded but the company has no active taxable earning coded 3802 to carry the benefit');
    }
    if (rated.some((c) => c.component.componentType === 'earning' && normaliseSarsCode(c.component.sarsSourceCode) === VEHICLE_CODE)) {
      throw new FringeBenefitConfigError('A company vehicle is recorded and a 3802 earning is already assigned: remove one, the benefit would be counted twice');
    }
    const { amount, periodValue } = vehiclePeriodBenefit(v.determinedValue, v.maintenancePlan, at);
    rated.push({
      component: vehicleComponent, amount, isNonCash: true,
      payeInclusionRate: payeInclusionRate(v.businessUseAtLeast80),
      ...(periodValue ? { periodValue } : {}),
    });
  }
  return markNonCashEmployerBenefits(rated, selectBenefit(benefits, 'medical_gross_up', period) !== undefined);
}
