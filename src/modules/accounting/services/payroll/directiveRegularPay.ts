/**
 * PAYE on regular pay under an IRP3(b) fixed-percentage or IRP3(c) fixed-amount SARS directive (wave 5 DR). Pure.
 *
 * Sources, all PAYE-GEN-01-G21 (2027 tax year) Rev 1:
 * - p. 15 "Rules related to tax directives": a directive "is only valid for the tax year or period stated thereon";
 *   "Employers may under no circumstances deviate from the instructions of the directive"; "Employers must apply the
 *   percentage of employees' tax as indicated on the directive prior to considering allowable deductions for employees'
 *   tax purposes (e.g. pension, retirement annuity fund contributions, etc.)". So the rate is on the month's whole
 *   remuneration, an annual payment (3605) included and a 3605 clawback netted in, BEFORE the retirement and donation
 *   deductions: the RA does not reduce the base.
 * - p. 16: IRP3(b) "Employees' tax to be deducted at a fixed percentage (e.g. commission agents/personal service
 *   provider)"; IRP3(c) "Employees' Tax to be deducted at a fixed amount (e.g. Paragraph 11 of the Fourth Schedule
 *   (hardship) / assessed loss carried forward)".
 * - p. 17 (Fourth Schedule para 11): the Commissioner may direct the employer to "deduct a specified amount of employees'
 *   tax from the remuneration of an employee" or "an amount ... determined in accordance with a specified rate". Tax is
 *   deducted FROM the remuneration, so what is withheld is capped at the cash the line pays (capDirectivePaye).
 * - p. 28 (non-standard employment): "Where the employer is in possession of a tax directive in respect of an employee who
 *   is in non-standard employment, employees' tax must be deducted in accordance with the directive"; p. 29 (commission):
 *   the employer "MUST deduct employees' tax according to the instructions on the tax directive" and it reflects as PAYE.
 *   So a directive overrides the tax-status treatment (taxStatusTreatment: the flat 25%, and the tables).
 *
 * UNVERIFIED (each carries a warning on the line; G21 is silent):
 * - whether an IRP3(c) amount is per payment or per year: read as per monthly period; on a weekly or fortnightly line
 *   (wave 7 FW2, coordinator ruling (a)) the monthly amount is spread over the tax year's pay-day slots as a vehicle
 *   is, by directiveAtFrequency: a line withholds the 52nds of the year it covers (directiveSlotTaken: its pay date's slot
 *   and any the pay day jumped over since the period before, less those another line holds). A tax year whose lines cover
 *   all 52 totals twelve monthly amounts, never more. It totals less when a slot is left out: a period without a line is not
 *   caught up, so an employee whose first period starts after 1 March and is paid in slot 2 or later has slot 1 left out;
 *   and when a pay-day or frequency change at 1 March moves the last period's pay date into the next tax year, the old year
 *   has one slot fewer (the pay date decides the tax year, and the old year has no later line to withhold it);
 * - an annual payment (3605) paid under a FIXED-AMOUNT directive: the tables tax it, on this period alone;
 * - the first table month after a directive ends: its months stay out of the year to date (payrollYearToDate, as a flat
 *   month), so the tables restart on the months they taxed;
 * - a directive whose window starts or ends inside the period: it applies to the whole period when in force on the pay
 *   date, else not at all (DIRECTIVE_PARTIAL_PERIOD, payrollRunRegularDirective).
 * What does not change: UIF, SDL (on remuneration after the para 2(4) deductions, G21 p. 12) and ETI.
 */
import { formatMoney } from '@/lib/money/formatMoney';
import { PAYE_OUTSIDE_TABLES } from './taxStatusTreatment';
import { payDaySlot } from './fringeBenefits';
import { periodsInYear } from './annualisationFactor';
import { amountOfUnits, ownSlot, slotWords, unitsPerSlot, type AppliedDirective, type CoveredUnit, type SlotFrequency, type SlotsCovered } from './directiveSlotTaken';
import type { PayFrequency, ValidationResult } from './payrollTypes';

interface DirectiveIdentity {
  id: string;
  number: string | null;
  /** The last day it is in force, YYYY-MM-DD: its expiry date, else the end of its tax year (G21 p. 15). */
  endsOn: string;
  /** YYYY-MM-DD. */
  effectiveDate: string;
  /** A weekly or fortnightly line only (FW2): every directive it applies, this one first (directiveAtFrequency). */
  applied?: readonly AppliedDirective[];
}
/** A figure-less row never reaches here: the loader reports it as invalid (payrollRunRegularDirective). */
export type RegularPayDirective = DirectiveIdentity & (
  | { type: 'fixed_percentage'; /** The fraction of remuneration (0.2 = 20%), above 0. */ rate: number; fixedAmount: null }
  | { type: 'fixed_amount'; rate: null; /** Rands of PAYE a period: above 0, or nil on a slot past P (FW2). */ fixedAmount: number;
      /** A weekly or fortnightly line's slot share (FW2): the monthly amount stored and the slot; `fixedAmount` is the period's. */
      periodValue?: DirectivePeriodValue }
);

/** The monthly IRP3(c) amount the directive states, the pay-day slot k of P a weekly or fortnightly line falls in, the 52nds of the year it covers (directiveSlotTaken), and those left to a line that stored none (FW2). */
export interface DirectivePeriodValue { monthly: number; periodsInYear: number; slot: number; units: readonly CoveredUnit[]; assumed?: readonly number[] }

/** What the run reads for one employee (payrollRunRegularDirective.loadRegularPayDirectives). */
export interface RegularPayDirectiveState {
  /** In force on the judge date (the run's pay date, else the period's last day). */
  current: RegularPayDirective | null;
  /** In force on the previous period's last day and not on this judge date: the first month back on the tables. */
  ended: RegularPayDirective | null;
  /** Windows that start or end inside the period (applied or not): warned, never silent. */
  partial?: Array<{ directive: RegularPayDirective; applied: boolean }>;
  /** Two or more in force: none applies and approval refuses (`regular_directive_overlap`). */
  overlapping?: string[];
  /** In force but carrying no usable rate or amount (written outside the route): none applies, approval refuses. */
  invalid?: string[];
}

const round2 = (n: number): number => Math.round(n * 100) / 100;
const pct = (rate: number): string => `${round2(rate * 100)}%`;
/** Its number when one was captured, else a plain name: never the row id. */
const label = (d: { number: string | null }): string => (d.number?.trim() ? `SARS directive ${d.number.trim()}` : 'the SARS directive');

/**
 * Stored as `directive.id` on a weekly or fortnightly line, whose directives are in `applied` (FW2). The release before
 * calculation version 24 accepts a higher version and knows no pay-day slots, so it must not approve such a line: it compares
 * this field with the directive in force, and a text no directive has as its id is refused there whether one is in force or not
 * ("recalculate this run"); its recalculation then refuses the directive at these frequencies. Never leave the field out:
 * it would pass there once the directive is cancelled.
 */
export const APPLIED_PER_PAY_DAY = 'see applied';

/** The id of the directive in force on the pay date a stored line was calculated under, or null. */
export const appliedDirectiveId = (stored: { id?: string; applied?: readonly AppliedDirective[] } | null): string | null =>
  stored?.applied?.[0]?.id ?? stored?.id ?? null;

/** The figures of a directive as stored on the line's result (the approval gate and the year to date read the code; directiveSlotLoad the units). */
const recorded = (d: RegularPayDirective): NonNullable<ValidationResult['directive']> => ({
  ...(d.applied ? { id: APPLIED_PER_PAY_DAY, applied: [...d.applied] } : { id: d.id }), number: d.number, type: d.type, rate: d.rate, fixedAmount: d.fixedAmount,
  ...(d.type === 'fixed_amount' && d.periodValue ? { units: d.periodValue.units.map((u) => u.unit) } : {}),
});

export function regularPayDirectivePaye(d: RegularPayDirective, line: {
  /** Periodic remuneration before any deduction, signed as costed (payrollLineAccumulate). */
  periodic: number;
  /** Taxable annual payments (3605) before any deduction, signed: a clawback is negative. */
  annual: number;
  /** The tables' PAYE on positive annual payments, costed as a first period (fixed-amount directive only). */
  tablesAnnualPayment: number;
}): { regular: number; annualPayment: number; results: ValidationResult[]; base: number; annualBase: number } {
  const periodic = Math.max(0, line.periodic);
  // A clawback reduces the month's remuneration: netted into the base, never below nil.
  const base = Math.max(0, line.periodic + line.annual);
  let regular: number;
  let annualPayment: number;
  let how: string;
  // Regular pay for a fixed amount to come off: a period with no periodic remuneration (a bonus alone) deducts none.
  const paysRegular = periodic > 0 && base > 0;
  if (d.type === 'fixed_percentage') {
    annualPayment = line.annual > 0 ? round2(d.rate * line.annual) : 0;
    regular = line.annual > 0 ? round2(d.rate * periodic) : round2(d.rate * base);
    how = `${pct(d.rate)} of ${formatMoney(base)} remuneration before deductions (IRP3(b); G21 p. 15: the percentage applies before retirement fund `
      + 'and other allowable deductions, annual payments included)';
  } else {
    regular = paysRegular ? d.fixedAmount : 0;
    annualPayment = line.annual > 0 ? round2(line.tablesAnnualPayment) : 0;
    how = !paysRegular ? 'nil: no regular remuneration was paid this period to deduct the fixed amount from'
      : d.periodValue ? `${formatMoney(d.fixedAmount)}, ${slotShare(d.periodValue)} of the fixed `
        + `${formatMoney(d.periodValue.monthly)} a month it directs (IRP3(c), G21 p. 16-17)`
      : `the fixed ${formatMoney(d.fixedAmount)} it directs (IRP3(c), G21 p. 16-17)`;
  }
  const results: ValidationResult[] = [{
    code: PAYE_OUTSIDE_TABLES, severity: 'info', treatment: 'directive', directive: recorded(d),
    message: `PAYE on regular pay is ${label(d)}: ${how}, not the tables (G21 p. 15: employers may not deviate from a directive). `
      + 'This period stays out of the year to date the tables true up.',
  }];
  if (d.type === 'fixed_amount') {
    results.push({
      code: 'DIRECTIVE_FIXED_AMOUNT_PER_PERIOD', severity: 'warning',
      message: d.periodValue ? fixedAmountPeriodMessage(d, d.periodValue, paysRegular)
        : `UNVERIFIED: ${label(d)} is applied as ${formatMoney(d.fixedAmount)} every monthly period. The SARS guide (G21 p. 16-17) does not say `
          + 'whether a fixed-amount directive is per payment or for the year: check the directive\'s wording.',
    });
    if (line.annual > 0) {
      results.push({
        code: 'DIRECTIVE_ANNUAL_PAYMENT_ON_TABLES', severity: 'warning',
        message: `UNVERIFIED: the ${formatMoney(line.annual)} annual payment (3605) is taxed by the tables (${formatMoney(line.tablesAnnualPayment)}) beside `
          + `the fixed amount of ${label(d)}: the SARS guide (G21) does not say how a fixed-amount directive treats a bonus. Check the directive's wording.`,
      });
    }
  }
  // The base the rule was applied to (for a fixed amount: nil when no regular pay was paid), for the explanation.
  // A percentage with a positive 3605: regular pay is the periodic part alone (the 3605 is its own base, annualBase).
  const appliedBase = d.type === 'fixed_amount' ? (paysRegular ? base : 0) : line.annual > 0 ? periodic : base;
  return { regular, annualPayment, results, base: appliedBase, annualBase: Math.max(0, line.annual) };
}

/**
 * The directive a weekly or fortnightly line applies (FW2, coordinator ruling (a)): an IRP3(c)'s monthly amount becomes
 * the share of the year of what the line `covers` (directiveSlotTaken.slotsToCover; by default its pay date's own slot),
 * the monthly amount and units kept on `periodValue`. An IRP3(b) percentage stays as it is (applied to the period's own
 * remuneration, G21 p. 15). Both carry every directive they apply (`applied`), which approval records. A monthly line and no
 * directive are unchanged.
 */
export function directiveAtFrequency(
  state: RegularPayDirectiveState, frequency: PayFrequency, payDate: string | null, covers?: SlotsCovered,
): RegularPayDirectiveState {
  const d = state.current;
  if (frequency === 'monthly' || !d) return state;
  if (!payDate) throw new Error(`A ${frequency} line has no pay date: its directive's pay day cannot be placed`);
  const own = { id: d.id, number: d.number, on: payDate };
  if (d.type !== 'fixed_amount') return { ...state, current: { ...d, applied: [own] } };
  const { units, assumed, earlier = [] } = covers ?? ownSlot(frequency, payDate, d.fixedAmount);
  const periodValue = { monthly: d.fixedAmount, periodsInYear: periodsInYear(frequency), slot: payDaySlot(frequency, payDate), units, ...(assumed.length > 0 ? { assumed } : {}) };
  return { ...state, current: { ...d, fixedAmount: amountOfUnits(units), periodValue, applied: [own, ...earlier] } };
}

/** The frequency of a period value: P is 52 or 26. */
export const slotFrequency = (v: DirectivePeriodValue): SlotFrequency => (v.periodsInYear === 52 ? 'weekly' : 'fortnightly');
const words = (v: DirectivePeriodValue, units: readonly CoveredUnit[]): string => slotWords(units.map((u) => u.unit), slotFrequency(v));
/** A list of slots as a sentence's subject: 'slot 6 is', 'slots 6 and 7 are', 'half of slot 6 and slot 7 are'. */
const isAre = (list: string): string => `${list} ${list.startsWith('slots') || list.includes(' and ') ? 'are' : 'is'}`;

/** What a line's fixed amount is a share of: "pay-day slot 15 of 52's share", or none of them. */
export function slotShare(v: DirectivePeriodValue): string {
  return v.units.length > 0 ? `pay-day ${words(v, v.units)} of ${v.periodsInYear}'s share` : `none of the year's ${v.periodsInYear} pay-day slots' share`;
}

/** Why a slot was left out although no line says it withheld it (directiveSlotTaken `assumed`), or ''. */
export function assumedNote(v: DirectivePeriodValue): string {
  if (!v.assumed?.length) return '';
  return ` Another run's line under a fixed-amount directive stored no slots, so ${isAre(slotWords(v.assumed, slotFrequency(v)))} taken as withheld there, never twice.`;
}

/** The slots a line covers at another directive's monthly amount: ' Slot 11 is worked out on R2 500.00 a month, ...', or ''. */
export function otherAmountsNote(v: DirectivePeriodValue): string {
  return [...new Set(v.units.map((u) => u.monthly))].filter((m) => m !== v.monthly).map((m) =>
    ` Pay-day ${isAre(words(v, v.units.filter((u) => u.monthly === m)))} worked out on ${formatMoney(m)} a month, the directive in force on that pay date.`).join('');
}

/** DIRECTIVE_FIXED_AMOUNT_PER_PERIOD on a weekly or fortnightly line (FW2): the slots, the year's spread, and why it is nil or not its own slot alone. */
function fixedAmountPeriodMessage(d: RegularPayDirective, v: DirectivePeriodValue, paysRegular: boolean): string {
  const P = v.periodsInYear;
  const jumped = v.units.filter((u) => Math.ceil(u.unit / unitsPerSlot(slotFrequency(v))) !== v.slot);
  let what: string;
  if (v.units.length === 0) {
    what = v.slot > P ? `This is pay day ${v.slot} of a year of ${P}: the twelve months are spread over the first ${P}, so it carries nil.`
      : v.assumed?.length ? 'This one carries nil.' : `Another run already covers slot ${v.slot}, so this one carries nil.`;
  } else {
    // The share the directive asks for: what is withheld can be less (no regular pay, or DIRECTIVE_PAYE_CAPPED).
    what = `Here the share of pay-day ${words(v, v.units)} is ${formatMoney(d.fixedAmount ?? 0)}.`;
    if (jumped.length > 0) what += ` The pay day or the pay frequency changed since the last period, so ${isAre(words(v, jumped))} counted here: no other run covers ${jumped.length > 1 ? 'them' : 'it'}.`;
    what += otherAmountsNote(v);
    if (!paysRegular) what += ' This line pays no regular pay, so nothing is withheld, and it is not caught up later.';
  }
  return `UNVERIFIED: ${label(d)} directs ${formatMoney(v.monthly)} a month. On a ${slotFrequency(v)} line it is spread over the tax `
    + `year's ${P} pay-day slots by pay date, each withheld once; a period that was not paid is not caught up. ${what}${assumedNote(v)} `
    + 'The SARS guide (G21 p. 16-17) states no per-period figure for a fixed-amount directive: check the directive\'s wording.';
}

/** On an independent contractor's line, a regular-pay directive is not applied (Hein's ruling, #1266 round 2): an error the approval gate refuses. */
export const DIRECTIVE_FOR_CONTRACTOR = 'DIRECTIVE_FOR_CONTRACTOR';
export function contractorDirectiveResult(d: RegularPayDirective): ValidationResult {
  return {
    code: DIRECTIVE_FOR_CONTRACTOR, severity: 'error',
    message: `This employee's tax status is independent contractor, but ${label(d)} is approved for them, so it was not applied and the run `
      + 'cannot be approved. A directive means SARS treats the payments as remuneration: change the tax status first, or cancel the directive.',
  };
}

/**
 * Tax is deducted FROM the remuneration (G21 p. 17; Fourth Schedule para 2): a directive's PAYE above the cash the line
 * pays (gross cash less employee UIF and any lump-sum directive PAYE) is withheld only up to it, regular pay first, and
 * the shortfall is named. Other deductions rank after PAYE (DEDUCTIONS_EXCEED_PAY still judges them).
 */
export function capDirectivePaye(
  split: { regular: number; annualPayment: number }, available: number, d: RegularPayDirective,
): { regular: number; annualPayment: number; result: ValidationResult | null; capRoom: number | null } {
  const room = Math.max(0, round2(available));
  const shortfall = round2(split.regular + split.annualPayment - room);
  if (shortfall <= 0) return { regular: split.regular, annualPayment: split.annualPayment, result: null, capRoom: null };
  const regular = Math.min(split.regular, room);
  const annualPayment = round2(Math.min(split.annualPayment, room - regular));
  return {
    regular: round2(regular), annualPayment, capRoom: room,
    result: {
      code: 'DIRECTIVE_PAYE_CAPPED', severity: 'warning',
      message: `${label(d)} directs ${formatMoney(split.regular + split.annualPayment)} of PAYE, but the period pays only ${formatMoney(room)} of cash `
        + `after UIF, so ${formatMoney(room)} was withheld and ${formatMoney(shortfall)} was not (tax is deducted from the remuneration, `
        + 'G21 p. 17). Ask SARS whether the shortfall carries forward, and check the directive.',
    },
  };
}

/** The warnings the run's reading of the directives adds to a line (ended, partial month, overlap, unusable). */
export function directiveStateResults(state: RegularPayDirectiveState | undefined): ValidationResult[] {
  if (!state) return [];
  const out: ValidationResult[] = [];
  if (state.ended && !state.current) {
    out.push({
      code: 'DIRECTIVE_ENDED', severity: 'warning',
      message: `UNVERIFIED: ${label(state.ended)} ended on ${state.ended.endsOn} (a directive is valid only for the period stated on it, G21 p. 15), so the tables apply `
        + 'from this period. The periods it covered stay out of the year to date, so the tables do not true them up; the SARS guide does not say '
        + 'how the tables restart after a directive. Check with SARS whether a new directive applies.',
    });
  }
  for (const { directive: d, applied } of state.partial ?? []) {
    out.push({
      code: 'DIRECTIVE_PARTIAL_PERIOD', severity: 'warning',
      message: `UNVERIFIED: ${label(d)} runs from ${d.effectiveDate} to ${d.endsOn}, which starts or ends inside this period. `
        + (applied ? 'It is in force on the pay date, so it taxes the whole period. ' : 'It is not in force on the pay date, so the period is on the tables. ')
        + 'The SARS guide does not say how a directive applies to part of a period: check the directive\'s wording.',
    });
  }
  if ((state.overlapping?.length ?? 0) > 1) {
    out.push({
      code: 'DIRECTIVE_OVERLAP', severity: 'error',
      message: `Two approved regular-pay directives are in force this period (${state.overlapping!.join(', ')}), so neither was applied and the run `
        + 'cannot be approved. Cancel one, or give it an expiry date, then recalculate.',
    });
  }
  if ((state.invalid?.length ?? 0) > 0) {
    out.push({
      code: 'DIRECTIVE_INVALID', severity: 'error',
      message: `Approved regular-pay directive ${state.invalid!.join(', ')} carries no rate or amount above nil, so it was not applied and the run `
        + 'cannot be approved. Cancel it and capture the directive again.',
    });
  }
  return out;
}
