/**
 * directiveAtFrequency (wave 7 FW2, coordinator ruling (a)): on a weekly or fortnightly line an IRP3(c) fixed amount,
 * stored monthly, is its pay date's slot share of the year (fringeBenefits.monthlyValueAtSlot, the FW1 vehicle's spread:
 * slot s of P carries C(s) - C(s - 1), C(x) = round2(monthly x 12 x x / P), for each slot the line covers: its own unless
 * directiveSlotTaken.slotsToCover says otherwise, round 1 ruling as revised); a monthly line, an IRP3(b)
 * percentage and no directive are unchanged. G21 (2027) Rev 1 p. 16-17 states no per-period figure: UNVERIFIED, warned.
 */
import { describe, expect, it } from 'vitest';
import {
  capDirectivePaye, directiveAtFrequency, directiveStateResults, regularPayDirectivePaye, type RegularPayDirective,
} from '@/modules/accounting/services/payroll/directiveRegularPay';
import { slotsToCover, type DirectiveLineElsewhere } from '@/modules/accounting/services/payroll/directiveSlotTaken';

const fixed = (amount: number): RegularPayDirective => ({ id: 'd', number: '99', type: 'fixed_amount', rate: null, fixedAmount: amount, endsOn: '2027-02-28', effectiveDate: '2026-03-01' });
const pct: RegularPayDirective = { id: 'p', number: null, type: 'fixed_percentage', rate: 0.2, fixedAmount: null, endsOn: '2027-02-28', effectiveDate: '2026-03-01' };

describe('directiveAtFrequency', () => {
  it('weekly: paid Sunday 8 March 2026 is slot 2 of 52; R2 500 a month gives C(2) - C(1) = 1 153.85 - 576.92 = 576.93', () => {
    const d = directiveAtFrequency({ current: fixed(2500), ended: null }, 'weekly', '2026-03-08').current!;
    expect(d.fixedAmount).toBe(576.93);
    expect(d.type === 'fixed_amount' && d.periodValue).toEqual({ monthly: 2500, periodsInYear: 52, slot: 2, slots: [2] });
  });

  it('fortnightly: paid 15 March 2026 is slot 2 of 26: 2 307.69 - 1 153.85 = 1 153.84', () => {
    expect(directiveAtFrequency({ current: fixed(2500), ended: null }, 'fortnightly', '2026-03-15').current!.fixedAmount).toBe(1153.84);
  });

  it('a slot past P (the 53rd weekly, 27th fortnightly pay day) carries nil', () => {
    expect(directiveAtFrequency({ current: fixed(2500), ended: null }, 'weekly', '2027-02-28').current!.fixedAmount).toBe(0);
    expect(directiveAtFrequency({ current: fixed(2500), ended: null }, 'fortnightly', '2027-02-28').current!.fixedAmount).toBe(0);
  });

  it('every weekly pay day of a year sums to twelve monthly amounts', () => {
    let total = 0;
    for (let t = Date.parse('2026-03-01T00:00:00Z'); t <= Date.parse('2027-02-28T00:00:00Z'); t += 7 * 86_400_000) {
      total += directiveAtFrequency({ current: fixed(1234.57), ended: null }, 'weekly', new Date(t).toISOString().slice(0, 10)).current!.fixedAmount!;
    }
    expect(Math.round(total * 100) / 100).toBe(12 * 1234.57);
  });

  it('a monthly line, an IRP3(b) percentage and no directive are returned as they came', () => {
    const monthly = { current: fixed(2500), ended: null };
    expect(directiveAtFrequency(monthly, 'monthly', null)).toBe(monthly);
    const rate = { current: pct, ended: null };
    expect(directiveAtFrequency(rate, 'weekly', '2026-03-08')).toBe(rate);
    const none = { current: null, ended: null };
    expect(directiveAtFrequency(none, 'weekly', '2026-03-08')).toBe(none);
  });

  it('refuses to place a weekly IRP3(c) with no pay date', () => {
    expect(() => directiveAtFrequency({ current: fixed(2500), ended: null }, 'weekly', null)).toThrow(/pay date/);
  });

  it('the line deducts the period amount and its warning names the monthly amount, the slot and, past P, why nil', () => {
    const at = (payDate: string) => regularPayDirectivePaye(directiveAtFrequency({ current: fixed(2500), ended: null }, 'weekly', payDate).current!,
      { periodic: 5000, annual: 0, tablesAnnualPayment: 0 });
    const slot2 = at('2026-03-08');
    expect(slot2.regular).toBe(576.93);
    const warn = slot2.results.find((r) => r.code === 'DIRECTIVE_FIXED_AMOUNT_PER_PERIOD')!;
    expect([warn.severity, warn.message]).toEqual(['warning', expect.stringMatching(/^UNVERIFIED: SARS directive 99 directs R\s?2[\s,]?500\.00 a month\. On a weekly line .* slot 2 carries R\s?576\.93\./)]);
    expect(slot2.results.find((r) => r.code === 'PAYE_OUTSIDE_TABLES')!.message).toContain('This period stays out of the year to date');
    const slot53 = at('2027-02-28');
    expect(slot53.regular).toBe(0);
    expect(slot53.results.find((r) => r.code === 'DIRECTIVE_FIXED_AMOUNT_PER_PERIOD')!.message).toContain('This is pay day 53 of a year of 52');
  });

  it('a slot past P withholds nil on the pay that was paid: the explanation keeps the R5 000 base, not nil', () => {
    const slot53 = directiveAtFrequency({ current: fixed(2500), ended: null }, 'weekly', '2027-02-28').current!;
    expect(regularPayDirectivePaye(slot53, { periodic: 5000, annual: 0, tablesAnnualPayment: 0 })).toMatchObject({ regular: 0, base: 5000 });
    // No regular pay (a bonus alone): nothing for the fixed amount to come off, so the base is nil.
    expect(regularPayDirectivePaye(slot53, { periodic: 0, annual: 900, tablesAnnualPayment: 90 })).toMatchObject({ regular: 0, base: 0 });
  });

  it('what a weekly line says about its period never calls it a month (IRP3(b), a part window, an ended one, the cash cap)', () => {
    const said = [
      ...regularPayDirectivePaye(pct, { periodic: 5000, annual: 0, tablesAnnualPayment: 0 }).results,
      ...directiveStateResults({ current: pct, ended: null, partial: [{ directive: pct, applied: true }, { directive: pct, applied: false }] }),
      ...directiveStateResults({ current: null, ended: pct }),
      capDirectivePaye({ regular: 900, annualPayment: 0 }, 500, pct).result!,
    ];
    expect(said.map((r) => r.code)).toEqual(['PAYE_OUTSIDE_TABLES', 'DIRECTIVE_PARTIAL_PERIOD', 'DIRECTIVE_PARTIAL_PERIOD', 'DIRECTIVE_ENDED', 'DIRECTIVE_PAYE_CAPPED']);
    for (const r of said) expect(r.message, r.code).not.toMatch(/month/);
  });
});

describe('the slots a weekly or fortnightly IRP3(c) line covers (round 1 ruling, revised)', () => {
  const at = (payDate: string, slots: number[], frequency: 'weekly' | 'fortnightly' = 'weekly', assumed: number[] = []) =>
    directiveAtFrequency({ current: fixed(2500), ended: null }, frequency, payDate, { slots, assumed }).current!;
  const paid = (d: RegularPayDirective) => regularPayDirectivePaye(d, { periodic: 5000, annual: 0, tablesAnnualPayment: 0 }).results;
  const said = (d: RegularPayDirective) => paid(d).find((r) => r.code === 'DIRECTIVE_FIXED_AMOUNT_PER_PERIOD')!.message;

  it('withholds C(s) - C(s - 1) for each slot, names them, and stores them on the line', () => {
    const d = at('2027-02-28', [52]); // paid in slot 53: C(52) - C(51) = 30 000 - 29 423.08
    expect(d.fixedAmount).toBe(576.92);
    expect(said(d)).toMatch(/slot 52 carries R\s?576\.92\. The pay day moved since the last period, so slot 52, which no other run covers, is withheld here\./);
    const two = at('2026-03-20', [2, 3]); // C(3) - C(1) = 1 730.77 - 576.92
    expect(two.fixedAmount).toBe(1153.85);
    expect(said(two)).toMatch(/slots 2 and 3 carry R\s?1[\s,]?153\.85\. The pay day moved since the last period, so slot 2, which/);
    const apart = at('2026-03-27', [2, 4]); // (C(2) - C(1)) + (C(4) - C(3)) = 576.93 + 576.92: slot 3 is another line's
    expect(apart.fixedAmount).toBe(1153.85);
    expect(said(apart)).toMatch(/slots 2 and 4 carry/);
    expect(at('2027-02-28', [26], 'fortnightly').fixedAmount).toBe(1153.85); // 30 000 - 28 846.15
    expect(paid(apart).find((r) => r.code === 'PAYE_OUTSIDE_TABLES')!.directive).toMatchObject({ id: 'd', fixedAmount: 1153.85, slots: [2, 4] });
  });

  it('a slot another line covers is nil, and the message says which', () => {
    const d = at('2027-02-22', []);
    expect(d.fixedAmount).toBe(0);
    expect(said(d)).toContain('Another run already covers slot 52, so this one carries nil.');
    expect(said(at('2027-02-28', []))).toContain('This is pay day 53 of a year of 52');
    expect(paid(d).find((r) => r.code === 'PAYE_OUTSIDE_TABLES')!.directive).toMatchObject({ slots: [] });
  });

  it('a slot left to a line that stored none is named, whether or not this line withholds another', () => {
    const none = said(at('2026-03-20', [], 'weekly', [3]));
    expect(none).toContain("This one carries nil. Another run's line under this directive stored no slots, so slot 3 is taken as withheld there, never twice.");
    expect(none).not.toContain('Another run already covers');
    expect(said(at('2026-03-20', [3], 'weekly', [2]))).toMatch(/slot 3 carries .* so slot 2 is taken as withheld there/);
    expect(said(at('2026-03-20', [3]))).not.toContain('stored no slots');
  });

  it('a monthly line and a percentage store no slots', () => {
    for (const d of [fixed(2500), pct]) expect(paid(d)[0]!.directive).not.toHaveProperty('slots');
  });

  const line = (periodEnd: string, payDate = periodEnd, over: Partial<DirectiveLineElsewhere> = {}): DirectiveLineElsewhere =>
    ({ employeeId: 'e', directiveId: 'd', frequency: 'weekly', payDate, periodEnd, slots: null, ...over });
  // Saturday 20 to Friday 26 June 2026: paid 26 June it is slot 17, 28 June slot 18.
  const d = { id: 'd', effectiveDate: '2026-03-01' };
  const cover = (lines: DirectiveLineElsewhere[], payDate = '2026-06-26', periodStart = '2026-06-20') =>
    slotsToCover(lines, d, 'weekly', { payDate, periodStart }).slots;

  it('slotsToCover: its own slot, and those after the immediately preceding period\'s', () => {
    expect(cover([])).toEqual([17]);
    expect(cover([line('2026-06-19')])).toEqual([17]); // slot 16, the period before
    expect(cover([line('2026-06-19')], '2026-06-28')).toEqual([17, 18]);
    expect(cover([line('2026-06-19', '2026-06-12')])).toEqual([16, 17]); // paid in slot 15
    expect(cover([line('2026-06-12')])).toEqual([17]); // a period without a line between
    expect(cover([line('2026-06-18')], '2026-06-28')).toEqual([18]); // a day between
    expect(cover([line('2026-06-19', '2026-07-03')])).toEqual([17]); // the period before, paid after this one
  });

  it('slotsToCover: less every slot another line covers, earlier or later', () => {
    expect(cover([line('2026-07-03', '2026-06-26')])).toEqual([]); // a later line's own slot, none stored
    expect(cover([line('2026-07-03', '2026-07-03', { slots: [17, 18] })])).toEqual([]);
    expect(cover([line('2026-06-19', '2026-06-12'), line('2026-06-05', '2026-06-05', { slots: [16] })])).toEqual([17]);
    expect(cover([line('2026-06-19', '2026-06-26', { slots: [] })])).toEqual([17]); // it shares slot 17 but covers none
    expect(cover([line('2026-07-03', '2026-06-26', { directiveId: 'x' })])).toEqual([17]);
    expect(cover([line('2026-07-03', '2026-06-26', { frequency: 'fortnightly' })])).toEqual([17]);
    expect(cover([line('2025-06-27', '2025-06-27', { slots: [17] })])).toEqual([17]); // another tax year
  });

  it('slotsToCover: a pay day past slot 52 or 26 covers none of its own', () => {
    const last = (lines: DirectiveLineElsewhere[]) => cover(lines, '2027-02-28', '2027-02-16');
    expect(last([])).toEqual([]);
    expect(last([line('2027-02-15')])).toEqual([52]);
    expect(last([line('2027-02-15', '2027-02-22')])).toEqual([]);
    expect(slotsToCover([], d, 'fortnightly', { payDate: '2027-02-28', periodStart: '2027-02-15' }).slots).toEqual([]);
  });

  it('slotsToCover: a line without slots is taken to cover every slot since the line paid before it, and is reported', () => {
    const at17 = (lines: DirectiveLineElsewhere[]) => slotsToCover(lines, d, 'weekly', { payDate: '2026-06-26', periodStart: '2026-06-20' });
    const later = line('2026-07-10'); // slot 19
    expect(at17([line('2026-06-12', '2026-06-12', { slots: [15] }), later])).toEqual({ slots: [], assumed: [17] });
    expect(at17([later])).toEqual({ slots: [17], assumed: [] }); // no line before it: its own slot alone
    expect(at17([later, line('2026-07-03', '2026-07-03', { slots: [17, 18] })])).toEqual({ slots: [], assumed: [] }); // a stored slot is a fact
  });

  // The first period of 2026/27: Monday 2 to Sunday 8 March, paid 8 March (slot 2) after a period paid on 28 February.
  const start = (over: Partial<DirectiveLineElsewhere> = {}, payDate = '2026-03-08', effectiveDate = '2026-03-01') =>
    slotsToCover([line('2026-03-01', '2026-02-28', over)], { id: 'd', effectiveDate }, 'weekly', { payDate, periodStart: '2026-03-02' }).slots;

  it('slotsToCover: the period before was paid in the previous tax year: from slot 1, where the directive was in force', () => {
    expect(start()).toEqual([1, 2]);
    expect(start({ directiveId: 'x' })).toEqual([1, 2]);
    expect(start({ directiveId: null })).toEqual([1, 2]);
    expect(start({}, '2026-03-07')).toEqual([1]);
    expect(start({ frequency: 'fortnightly' })).toEqual([2]);
    expect(start({ periodEnd: '2026-02-28' })).toEqual([2]);
    expect(start({}, '2026-03-08', '2026-03-02')).toEqual([2]); // not in force on 1 March, slot 1's pay date
    expect(start({}, '2026-03-15', '2026-03-08')).toEqual([2, 3]); // in force on 8 March, not on 1 March
    expect(start({}, '2026-03-15')).toEqual([1, 2, 3]);
    expect(start({ payDate: '2026-03-01', directiveId: 'x' })).toEqual([2]); // paid this tax year under another directive
  });
});
