/**
 * Payroll oracle (wave-4 spec §4 O): every case in tests/fixtures/payroll-oracle is costed by the
 * pure calculatePayrollLine and compared to the cent with figures from an outside source
 * (Sage, SimplePay, a SARS guide or rate table, a client register), never from the engine itself.
 *
 * knownGaps.json is a ratchet, never a mask. Per case (caseProblems):
 * - a case not on the list must match every asserted field (only a documented tolerance of at
 *   most 5c, with its reason, is allowed);
 * - a listed case must miss exactly its listed fields, each at exactly its pinned `engineActual`,
 *   so the engine moving inside a known gap is red too;
 * - a listed field that starts matching is red until the entry is removed (the W3 PR that closes
 *   it removes the line in the same commit).
 *
 * Gate for W3 (spec §4 O exit rule): W3 PRs stay out until every case not on the gap list
 * passes and Hein has named the tax-table owner (see taxTableHash.test.ts).
 */
import { describe, expect, it } from 'vitest';
import { readdirSync } from 'node:fs';
import { vehicleMonthlyBenefit, vehiclePeriodBenefit } from '@/modules/accounting/services/payroll/fringeBenefits';
import { directiveAtFrequency } from '@/modules/accounting/services/payroll/directiveRegularPay';
import {
  caseProblems, failingFields, gapListProblems, LIST_FILES, runCase, loadCases, loadKnownGaps, loadUnverified, ORACLE_DIR,
} from '../../../fixtures/payroll-oracle/oracle';

const cases = loadCases();
const gaps = loadKnownGaps();
const unverified = loadUnverified();
const gapFor = (id: string) => gaps.find(g => g.case === id);

/** Every case, pinned: deleting or renaming a fixture is red. */
const EXPECTED_CASE_IDS = [
  'db-fund-12d-category-factor',
  'db-fund-12d-s11f-cap-binds',
  'director-uif-on-remuneration',
  'eti-below-minimum-wage-4000',
  'eti-min-wage-1c-below-4606-39',
  'eti-min-wage-exactly-at-minimum-4606-40',
  'eti-year1-120h-5000-apportioned',
  'eti-year1-taper-6000',
  'eti-year2-flat-5000',
  'fb-medical-3810-employer-contribution-taxable',
  'fb-travel-3701-20pct-taxed',
  'fb-travel-3701-80pct-taxed',
  'fb-vehicle-3802-325pct-maintenance-plan-20pct-taxed',
  'fb-vehicle-3802-35pct-80pct-taxed',
  'fixed-amount-directive-2500',
  'fixed-rate-directive-20pct',
  'fixed-rate-directive-20pct-with-ra',
  'fortnightly-2500-below-threshold',
  // FW1 (wave 7): a weekly and a fortnightly case per fringe kind, hand-computed (oracle-w7-fw1-diff.md).
  'fw1-fortnightly-medical-3810-employer-contribution',
  'fw1-fortnightly-rf-employer-10pct-rfi',
  'fw1-fortnightly-travel-3701-20pct-taxed',
  'fw1-fortnightly-vehicle-3802-325pct-20pct-taxed',
  'fw1-fortnightly-vehicle-slot-27-nil', // #1973 rulings: the 27th fortnightly pay day carries no vehicle value
  'fw1-weekly-medical-3810-employer-contribution',
  'fw1-weekly-rf-employer-15pct-rfi',
  'fw1-weekly-travel-3701-80pct-taxed',
  'fw1-weekly-vehicle-3802-35pct-80pct-taxed',
  'fw1-weekly-vehicle-slot-53-nil', // #1973 rulings: the 53rd weekly pay day carries no vehicle value
  // FW2 (wave 7): regular-pay directives on weekly / fortnightly lines, hand-computed (oracle-w7-fw2-diff.md).
  'fw2-fortnightly-irp3b-27th',
  'fw2-fortnightly-irp3b-30pct-with-ra',
  'fw2-fortnightly-irp3c-2500-slot-2',
  'fw2-fortnightly-irp3c-slot-27-nil', // ruling (a): the 27th fortnightly pay day carries no IRP3(c) amount
  'fw2-weekly-irp3b-20pct',
  'fw2-weekly-irp3b-week-53',
  'fw2-weekly-irp3c-2500-slot-2',
  'fw2-weekly-irp3c-slot-53-nil', // ruling (a): the 53rd weekly pay day carries no IRP3(c) amount
  'g21-annual-bonus-statutory-table',
  'ga-emolument-attachment-capped-25pct',
  'ga-maintenance-outside-cap',
  'leaver-mid-month-full-salary', // W29 (wave 7 PRA): ruling 19 pinned
  'leaver-raise-mid-month-sums-to-window', // W29 review #1901 H1
  'leaver-row-after-end-not-paid', // W29 review round 3
  'leaver-row-ends-on-end-date-mid-month-full', // W29 review R2-M1
  'monthly-raise-averaged-with-priors',
  'offcycle-bonus-after-regular-g21',
  'offcycle-termination-leave-after-regular',
  'psp-company-27pct',
  'psp-trust-45pct',
  'ra-annual-cap-binds-2027',
  'recurring-end-mid-month-monthly', // W29 (wave 7 PRA)
  'recurring-start-mid-month-monthly', // W29
  'recurring-start-mid-week-weekly', // W29
  'rf-employer-contribution-15pct-rfi-cap-binds-on-total',
  'ri-eti-hourly-overtime-counted-once',
  'ri-overtime-10h-at-1-5x',
  'ri-reimbursive-1000km-at-prescribed-3703',
  'ri-reimbursive-above-prescribed-3702-3722',
  'ri-sunday-8h-at-2x',
  'sage-2027-03-david',
  'sage-2027-03-janneman',
  'sage-2027-03-kesh',
  'sage-2027-03-kesh-bonus-40000',
  'sage-2027-03-kg',
  'sage-2027-03-lungi',
  'sage-2027-03-marco',
  'sage-2027-03-phekis',
  'sage-2027-03-qdk',
  'sage-2027-03-rassie',
  'sage-2027-03-rassie-contractor-setup',
  'sage-2027-03-tabraiz',
  'sage-2027-03-temba',
  'sdl-after-para-2-4-deductions',
  'starter-mid-month-full-salary', // W29: ruling 19 pinned
  'starter-raise-mid-month-sums-to-window', // W29 review H1
  'statutory-2027-bracket-31pct-35000',
  'statutory-2027-bracket-36pct-55000',
  'statutory-2027-bracket-39pct-60000',
  'statutory-2027-bracket-41pct-100000',
  'three-rows-one-amount-sums-to-month', // W29 review R2-L1
  'ts-deemed-standard-tables-not-flat-25pct',
  'ts-non-standard-5h-day-over-394-flat-25pct',
  'ts-non-standard-5h-day-under-394-nil-paye',
  'ts-non-standard-under-5h-day-flat-25pct',
  'ts-standard-22h-boundary-tables-not-flat-25pct',
  'ts-standard-below-threshold-nil-paye',
  'uif-ceiling-20000',
  'uif-clawback-larger-than-pay-nil',
  'weekly-1250-below-threshold',
  'weekly-6000-fourth-week-month-uif-ceiling',
  'weekly-6000-third-week-month-uif-ceiling',
  'weekly-split-same-amount-sums-to-whole', // W29 review M1
  'weekly-starter-fourth-week-averaged',
  'weekly-starter-g21-3-of-7-days',
  'weekly-week-52-pay-friday', // W1 (wave 7 W53): the WEEK_53_PAY_DAY control
  'weekly-week-53-medical-retirement',
  'weekly-week-53-pay-sunday',
];

describe('payroll oracle fixtures', () => {
  it('holds exactly the pinned set of cases', () => {
    expect(cases.map(c => c.id).sort()).toEqual([...EXPECTED_CASE_IDS].sort());
  });

  it('the lists are well formed: real cases and fields, numeric engineActual, a reason and a closer; UNVERIFIED on exactly one list', () => {
    expect(gapListProblems(cases, gaps, unverified)).toEqual([]);
  });

  it('F22: the list files are never loaded as cases, and every other JSON file is', () => {
    const json = readdirSync(ORACLE_DIR).filter(f => f.endsWith('.json'));
    expect(LIST_FILES.every(f => json.includes(f))).toBe(true);
    const ids = cases.map(c => `${c.id}.json`);
    expect(ids.filter(f => (LIST_FILES as readonly string[]).includes(f))).toEqual([]);
    expect(json.filter(f => !(LIST_FILES as readonly string[]).includes(f)).sort()).toEqual([...ids].sort());
  });

  it('O3: every gap is pinned to its closing PR (or parity), and unverified.json holds exactly its signed entries (DBF moved the cap case there)', () => {
    const closers = Object.fromEntries(gaps.map(g => [g.case, g.parity ? 'PARITY' : g.closedBy.split(' ')[0]]));
    expect(closers).toEqual({
    'sage-2027-03-marco': 'PARITY',
    });
    // PSP closed its two gaps: the engine gives the A06 row 6 hand figure, UNVERIFIED only for the A06 edition (2025).
    // FQc: week 53 (UNVERIFIED, x52 over n = 53) equals its hand figure, so it moves to unverified.json.
    expect(unverified.map(u => u.case).sort()).toEqual([
      // DBF: the s11F cap case now matches its hand figure; UNVERIFIED for the para 12D(3) formula's form only (adversarial payroll sign-off).
      'db-fund-12d-category-factor', 'db-fund-12d-s11f-cap-binds', 'director-uif-on-remuneration',
      // FW1: the weekly / fortnightly vehicle value (monthly x 12 / P) is stated by no SARS text; the engine equals the hand figure.
      'fw1-fortnightly-vehicle-3802-325pct-20pct-taxed', 'fw1-fortnightly-vehicle-slot-27-nil',
      'fw1-weekly-vehicle-3802-35pct-80pct-taxed', 'fw1-weekly-vehicle-slot-53-nil',
      // FW2: the weekly / fortnightly IRP3(c) amount (the monthly amount spread like the vehicle) is stated by no SARS text.
      'fw2-fortnightly-irp3c-2500-slot-2', 'fw2-fortnightly-irp3c-slot-27-nil', 'fw2-weekly-irp3c-2500-slot-2', 'fw2-weekly-irp3c-slot-53-nil',
      // GA (wave 6): the s65J(1A)(a) limit and maintenance outside it; statutes read, no SARS guide or vendor figure.
      'ga-emolument-attachment-capped-25pct', 'ga-maintenance-outside-cap',
      'psp-company-27pct', 'psp-trust-45pct',
      // RI: the BCEA-multiplier cases match the engine (adversarial payroll signed them; no current BCEA consolidation read).
      'ri-eti-hourly-overtime-counted-once', 'ri-overtime-10h-at-1-5x', 'ri-sunday-8h-at-2x',
      'weekly-week-53-medical-retirement', 'weekly-week-53-pay-sunday',
    ]);
  });

  it('#1142 is merged: SDL after para 2(4) deductions is not a known gap; Phekis and David are not gaps', () => {
    expect(gaps.map(g => g.case)).not.toContain('sdl-after-para-2-4-deductions');
    expect(gaps.map(g => g.case)).not.toContain('sage-2027-03-phekis');
    expect(gaps.map(g => g.case)).not.toContain('sage-2027-03-david');
  });

  it('AN: Sage\'s days annualisation closes Phekis and David to the cent, with no tolerance left on any vendor case', () => {
    for (const id of ['sage-2027-03-phekis', 'sage-2027-03-david']) {
      const c = cases.find(x => x.id === id)!;
      expect(c.tolerance, id).toBeUndefined();
      expect(failingFields(c, runCase(c)), id).toEqual([]);
    }
    expect(cases.filter(c => /^(sage|simplepay|both)$/.test(c.source) && c.tolerance).map(c => c.id)).toEqual([]);
  });

  it('AN: every remaining tolerance is the ruled ×12 departure on a SARS or UNVERIFIED hand figure, at most 5c', () => {
    const tolerated = cases.flatMap(c => Object.entries(c.tolerance ?? {}).map(([f, t]) => ({ id: c.id, f, source: c.source, ...t })));
    expect(tolerated.length).toBeGreaterThan(0);
    for (const t of tolerated) {
      expect(t.reason, `${t.id}.${t.f}`).toBe('ruling 5: AN 365/30.4166 over G21 p. 8 ×12');
      expect(/^(sars-guide:|UNVERIFIED$)/.test(t.source), `${t.id}`).toBe(true);
    }
  });
});

describe('payroll oracle: calculatePayrollLine against the outside figures, to the cent', () => {
  it.each(cases.map(c => [c.id, c] as const))('%s', (_id, c) => {
    expect(caseProblems(c, gapFor(c.id))).toEqual([]);
  });

  it('the failing set equals knownGaps.json exactly, at the pinned amounts', () => {
    const problems = cases.flatMap(c => caseProblems(c, gapFor(c.id)));
    expect(problems).toEqual([]);
  });
});

describe('payroll oracle: a weekly / fortnightly vehicle case\'s whole tax year is twelve monthly values (FW1, #1973 rulings)', () => {
  const DAY = 86_400_000;
  const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
  const vehicleCases = cases.filter(c => typeof c.input.unmodelled?.vehicleDeterminedValue === 'number'
    && (c.input.period.frequency === 'weekly' || c.input.period.frequency === 'fortnightly'));

  it('there are four such cases (weekly and fortnightly, an ordinary slot and the slot past P)', () => {
    expect(vehicleCases.map(c => c.id).sort()).toEqual(['fw1-fortnightly-vehicle-3802-325pct-20pct-taxed', 'fw1-fortnightly-vehicle-slot-27-nil',
      'fw1-weekly-vehicle-3802-35pct-80pct-taxed', 'fw1-weekly-vehicle-slot-53-nil']);
  });

  it.each(vehicleCases.map(c => [c.id, c] as const))('%s: every pay day of its tax year at its weekday sums to 12 x monthly; its own slot is its 3802', (_id, c) => {
    const frequency = c.input.period.frequency as 'weekly' | 'fortnightly';
    const step = frequency === 'weekly' ? 7 : 14;
    const payDate = c.input.period.periodEnd!;
    const yearStart = Date.parse(`${c.input.taxYear - 1}-03-01T00:00:00Z`);
    const yearEnd = Date.parse(`${c.input.taxYear}-03-01T00:00:00Z`) - DAY;
    const value = Number(c.input.unmodelled!.vehicleDeterminedValue);
    const plan = c.input.unmodelled!.maintenancePlanIncluded === true;
    const first = yearStart + (((Date.parse(`${payDate}T00:00:00Z`) - yearStart) / DAY) % step) * DAY;
    const year: number[] = [];
    for (let t = first; t <= yearEnd; t += step * DAY) year.push(vehiclePeriodBenefit(value, plan, { frequency, payDate: iso(t) }).amount);
    expect(Math.round(year.reduce((a, b) => a + b, 0) * 100) / 100).toBe(12 * vehicleMonthlyBenefit(value, plan));
    const own = c.input.components.find(k => k.code === '3802')!.amount;
    expect(vehiclePeriodBenefit(value, plan, { frequency, payDate }).amount).toBe(own);
  });
});

describe('payroll oracle: a weekly / fortnightly IRP3(c) case\'s whole tax year is twelve monthly amounts (FW2, ruling (a))', () => {
  const DAY = 86_400_000;
  const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
  const fixed = cases.filter(c => typeof c.input.unmodelled?.fixedAmountDirective === 'number'
    && (c.input.period.frequency === 'weekly' || c.input.period.frequency === 'fortnightly'));

  it('there are four such cases (weekly and fortnightly, an ordinary slot and the slot past P)', () => {
    expect(fixed.map(c => c.id).sort()).toEqual(['fw2-fortnightly-irp3c-2500-slot-2', 'fw2-fortnightly-irp3c-slot-27-nil',
      'fw2-weekly-irp3c-2500-slot-2', 'fw2-weekly-irp3c-slot-53-nil']);
  });

  it.each(fixed.map(c => [c.id, c] as const))('%s: every pay day of its tax year at its weekday sums to 12 x monthly; its own slot is its PAYE', (_id, c) => {
    const frequency = c.input.period.frequency as 'weekly' | 'fortnightly';
    const step = frequency === 'weekly' ? 7 : 14;
    const payDate = c.input.period.periodEnd!;
    const yearStart = Date.parse(`${c.input.taxYear - 1}-03-01T00:00:00Z`);
    const yearEnd = Date.parse(`${c.input.taxYear}-03-01T00:00:00Z`) - DAY;
    const monthly = Number(c.input.unmodelled!.fixedAmountDirective);
    const at = (d: string) => {
      const state = directiveAtFrequency({ current: { id: 'd', number: null, type: 'fixed_amount', rate: null, fixedAmount: monthly,
        endsOn: `${c.input.taxYear}-02-28`, effectiveDate: `${c.input.taxYear - 1}-03-01` }, ended: null }, frequency, d);
      return state.current!.fixedAmount!;
    };
    const first = yearStart + (((Date.parse(`${payDate}T00:00:00Z`) - yearStart) / DAY) % step) * DAY;
    const year: number[] = [];
    for (let t = first; t <= yearEnd; t += step * DAY) year.push(at(iso(t)));
    expect(Math.round(year.reduce((a, b) => a + b, 0) * 100) / 100).toBe(12 * monthly);
    expect(at(payDate)).toBe(c.expected.paye);
  });
});
