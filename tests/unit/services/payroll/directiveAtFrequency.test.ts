/**
 * directiveAtFrequency (wave 7 FW2, coordinator ruling (a)): on a weekly or fortnightly line an IRP3(c) fixed amount,
 * stored monthly, is the share of the year of the 52nds the line covers (directiveSlotTaken: C(u) - C(u - 1), C(x) =
 * round2(monthly x 12 x x / 52); weekly slot k is 52nd k, fortnightly slot f 52nds 2f - 1 and 2f; by default its pay
 * date's own slot, rulings of review rounds 1 and 2); a monthly line, an IRP3(b)
 * percentage and no directive are unchanged. G21 (2027) Rev 1 p. 16-17 states no per-period figure: UNVERIFIED, warned.
 */
import { describe, expect, it } from 'vitest';
import {
  capDirectivePaye, directiveAtFrequency, directiveStateResults, regularPayDirectivePaye, type RegularPayDirective,
} from '@/modules/accounting/services/payroll/directiveRegularPay';
import { slotWords, type SlotFrequency } from '@/modules/accounting/services/payroll/directiveSlotTaken';

const fixed = (amount: number): RegularPayDirective => ({ id: 'd', number: '99', type: 'fixed_amount', rate: null, fixedAmount: amount, endsOn: '2027-02-28', effectiveDate: '2026-03-01' });
const pct: RegularPayDirective = { id: 'p', number: null, type: 'fixed_percentage', rate: 0.2, fixedAmount: null, endsOn: '2027-02-28', effectiveDate: '2026-03-01' };

describe('directiveAtFrequency', () => {
  it('weekly: paid Sunday 8 March 2026 is slot 2 of 52; R2 500 a month gives C(2) - C(1) = 1 153.85 - 576.92 = 576.93', () => {
    const d = directiveAtFrequency({ current: fixed(2500), ended: null }, 'weekly', '2026-03-08').current!;
    expect(d.fixedAmount).toBe(576.93);
    expect(d.type === 'fixed_amount' && d.periodValue).toEqual({ monthly: 2500, periodsInYear: 52, slot: 2, units: [{ unit: 2, monthly: 2500 }] });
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
    expect(directiveAtFrequency(rate, 'weekly', '2026-03-08')).toEqual({ ...rate, current: { ...pct, applied: [{ id: 'p', number: null, on: '2026-03-08' }] } });
    expect(directiveAtFrequency(rate, 'monthly', '2026-03-08')).toBe(rate);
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
    expect([warn.severity, warn.message]).toEqual(['warning', expect.stringMatching(/^UNVERIFIED: SARS directive 99 directs R\s?2[\s,]?500\.00 a month\. On a weekly line .* the share of pay-day slot 2 is R\s?576\.93\./)]);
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

describe('the part of the year a weekly or fortnightly IRP3(c) line covers (rulings, review rounds 1 and 2)', () => {
  const at = (payDate: string, units: Array<number | [number, number]>, frequency: SlotFrequency = 'weekly', assumed: number[] = []) =>
    directiveAtFrequency({ current: fixed(2500), ended: null }, frequency, payDate, {
      units: units.map((u) => (Array.isArray(u) ? { unit: u[0], monthly: u[1] } : { unit: u, monthly: 2500 })), assumed,
    }).current!;
  const paid = (d: RegularPayDirective, periodic = 5000) => regularPayDirectivePaye(d, { periodic, annual: 0, tablesAnnualPayment: 0 }).results;
  const said = (d: RegularPayDirective, periodic?: number) => paid(d, periodic).find((r) => r.code === 'DIRECTIVE_FIXED_AMOUNT_PER_PERIOD')!.message;

  it('withholds C(u) - C(u - 1) for each, names the slots, and stores the 52nds on the line', () => {
    const d = at('2027-02-28', [52]); // paid in slot 53: C(52) - C(51) = 30 000 - 29 423.08
    expect(d.fixedAmount).toBe(576.92);
    expect(said(d)).toMatch(/share of pay-day slot 52 is R\s?576\.92\. The pay day or the pay frequency changed since the last period, so slot 52 is counted here: no other run covers it\./);
    const two = at('2026-03-20', [2, 3]); // C(3) - C(1) = 1 730.77 - 576.92
    expect(two.fixedAmount).toBe(1153.85);
    expect(said(two)).toMatch(/slots 2 and 3 is R\s?1[\s,]?153\.85\. The pay day or the pay frequency changed since the last period, so slot 2 is counted here/);
    const apart = at('2026-03-27', [2, 4]); // (C(2) - C(1)) + (C(4) - C(3)) = 576.93 + 576.92: slot 3 is another line's
    expect(apart.fixedAmount).toBe(1153.85);
    expect(said(apart)).toMatch(/slots 2 and 4 is/);
    expect(at('2027-02-28', [51, 52], 'fortnightly').fixedAmount).toBe(1153.85); // 30 000 - 28 846.15
    expect(paid(apart).find((r) => r.code === 'PAYE_OUTSIDE_TABLES')!.directive).toMatchObject({ applied: [{ id: 'd' }], fixedAmount: 1153.85, units: [2, 4] });
  });

  it('a fortnight counts two 52nds, and the first half of one alone is one', () => {
    for (let slot = 1; slot <= 26; slot += 1) { // a whole slot is what C(x) = round2(30 000 x / 26) gives
      const C = (x: number) => Math.round(((2500 * 12 * x) / 26) * 100) / 100;
      expect(at('2026-06-21', [2 * slot - 1, 2 * slot], 'fortnightly').fixedAmount).toBe(Math.round((C(slot) - C(slot - 1)) * 100) / 100);
    }
    const half = at('2026-05-24', [12, 13, 14], 'fortnightly'); // C(14) - C(11) = 8 076.92 - 6 346.15
    expect(half.fixedAmount).toBe(1730.77);
    expect(said(half)).toMatch(/share of pay-day half of slot 6 and slot 7 is .* so half of slot 6 is counted here/);
    expect(slotWords([11, 12, 13, 14], 'fortnightly')).toBe('slots 6 and 7');
  });

  it("a skipped slot is withheld at its own directive's amount, and the message says so", () => {
    const d = at('2026-05-17', [[11, 1000], 12]); // C(11) - C(10) at R1 000 = 2 538.46 - 2 307.69; C(12) - C(11) at R2 500 = 576.93
    expect(d.fixedAmount).toBe(807.7);
    expect(said(d)).toMatch(/Pay-day slot 11 is worked out on R\s?1[\s,]?000\.00 a month, the directive in force on that pay date\./);
    expect(said(at('2026-05-17', [11, 12]))).not.toContain('is worked out on');
  });

  it('without regular pay the message says nothing is withheld; with it, not', () => {
    expect(said(at('2026-03-20', [3]), 0)).toContain('This line pays no regular pay, so nothing is withheld');
    expect(said(at('2026-03-20', [3]))).not.toContain('nothing is withheld');
    expect(said(at('2026-03-20', [3]), 0)).not.toMatch(/carr(y|ies) R/);
  });

  it('a slot another line covers is nil, and the message says which', () => {
    const d = at('2027-02-22', []);
    expect(d.fixedAmount).toBe(0);
    expect(said(d)).toContain('Another run already covers slot 52, so this one carries nil.');
    expect(said(at('2027-02-28', []))).toContain('This is pay day 53 of a year of 52');
    expect(paid(d).find((r) => r.code === 'PAYE_OUTSIDE_TABLES')!.directive).toMatchObject({ units: [] });
  });

  it('a slot left to a line that stored none is named, whether or not this line withholds another', () => {
    const none = said(at('2026-03-20', [], 'weekly', [3]));
    expect(none).toContain("This one carries nil. Another run's line under a fixed-amount directive stored no slots, so slot 3 is taken as withheld there, never twice.");
    expect(none).not.toContain('Another run already covers');
    expect(said(at('2026-03-20', [3], 'weekly', [2]))).toMatch(/slot 3 is .* so slot 2 is taken as withheld there/);
    expect(said(at('2026-03-20', [3]))).not.toContain('stored no slots');
  });

  it('a monthly line and a percentage store no 52nds', () => {
    for (const d of [fixed(2500), pct]) expect(paid(d)[0]!.directive).not.toHaveProperty('units');
  });
});
