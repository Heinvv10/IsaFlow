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
import { leftToFinalLine, slotsToCover, slotWords, type AmountOn, type EmployeeLine, type PaidLine, type PaidRun, type SlotFrequency } from '@/modules/accounting/services/payroll/directiveSlotTaken';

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
    expect(paid(apart).find((r) => r.code === 'PAYE_OUTSIDE_TABLES')!.directive).toMatchObject({ id: 'd', fixedAmount: 1153.85, units: [2, 4] });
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

describe('slotsToCover (rulings, review rounds 1 and 2)', () => {
  const DAY = 86_400_000;
  const plus = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
  const run = (periodEnd: string, payDate = periodEnd, frequency: SlotFrequency = 'weekly'): PaidRun =>
    ({ runId: `${frequency} ${periodEnd}`, frequency, periodStart: plus(periodEnd, frequency === 'weekly' ? -6 : -13), periodEnd, payDate });
  /** A final run's line under an IRP3(c), its own slot stored, unless `over` says otherwise. */
  const line = (periodEnd: string, payDate = periodEnd, over: Partial<PaidLine> & { frequency?: SlotFrequency } = {}): PaidLine => {
    const r = run(periodEnd, payDate, over.frequency);
    return { ...r, final: true, fixed: true, units: slotsToCover(r, [], () => 1).units.map((u) => u.unit), ...over };
  };
  const always: AmountOn = () => 2500;
  const since = (from: string): AmountOn => (day) => (day >= from ? 2500 : null);
  // Saturday 20 to Friday 26 June 2026: paid 26 June it is slot 17, 28 June slot 18.
  const cover = (lines: EmployeeLine[], payDate = '2026-06-26', amountOn = always, periodEnd = '2026-06-26') =>
    slotsToCover(run(periodEnd, payDate), lines, amountOn).units.map((u) => u.unit);

  it("its own slot, and those after the immediately preceding period's, whatever taxed it", () => {
    expect(cover([])).toEqual([17]);
    expect(cover([line('2026-06-19')])).toEqual([17]); // slot 16, the period before
    expect(cover([line('2026-06-19')], '2026-06-28')).toEqual([17, 18]);
    expect(cover([line('2026-06-19', '2026-06-19', { fixed: false, units: null })], '2026-06-28')).toEqual([17, 18]);
    expect(cover([line('2026-06-19', '2026-06-12')])).toEqual([16, 17]); // paid in slot 15
    expect(cover([line('2026-06-12')])).toEqual([17]); // a period without a line between
    expect(cover([line('2026-06-18')], '2026-06-28')).toEqual([18]); // a day between
    expect(cover([line('2026-06-19', '2026-07-03')])).toEqual([17]); // the period before, paid after this one
  });

  it('less every slot another line holds this tax year, at either frequency', () => {
    expect(cover([line('2026-07-03', '2026-06-26')])).toEqual([]);
    expect(cover([line('2026-07-03', '2026-07-03', { units: [17, 18] })])).toEqual([]);
    expect(cover([line('2026-06-19', '2026-06-12'), line('2026-06-05', '2026-06-05', { units: [16] })])).toEqual([17]);
    expect(cover([line('2026-06-19', '2026-06-26', { units: [] })])).toEqual([17]); // it shares slot 17 but covers none
    expect(cover([line('2026-07-10', '2026-06-26', { frequency: 'fortnightly' })])).toEqual([]); // 52nds 17 and 18
    expect(cover([line('2026-07-03', '2026-06-26', { fixed: false })])).toEqual([17]);
    expect(cover([line('2025-06-27', '2025-06-27')])).toEqual([17]); // another tax year
    expect(cover([{ ...line('2026-06-26'), units: [17] }])).toEqual([17]); // this run's own stored line
  });

  it('across a change between weekly and fortnightly', () => {
    const fortnight = (lines: PaidLine[], end: string) => slotsToCover(run(end, end, 'fortnightly'), lines, always).units.map((u) => u.unit);
    expect(fortnight([line('2026-05-03')], '2026-05-17')).toEqual([11, 12]);
    expect(fortnight([line('2026-05-10')], '2026-05-24')).toEqual([12, 13, 14]);
    const weekAfter = (end: string) => cover([line(end, end, { frequency: 'fortnightly' })], plus(end, 7), always, plus(end, 7));
    expect(weekAfter('2026-07-12')).toEqual([21]); // paid in week 20: 52nds 19 and 20
    expect(weekAfter('2026-07-05')).toEqual([]); // paid in week 19: 52nds 19 and 20 already
  });

  it('a slot is withheld at the amount in force on its own pay date, and not covered when none was', () => {
    const amounts: AmountOn = (day) => (day <= '2026-06-21' ? 1000 : day >= '2026-06-27' ? 2500 : null);
    expect(slotsToCover(run('2026-06-26', '2026-06-28'), [line('2026-06-19', '2026-06-14')], amounts).units).toEqual([{ unit: 17, monthly: 1000 }, { unit: 18, monthly: 2500 }]);
    expect(cover([line('2026-06-19', '2026-06-14')], '2026-06-28', since('2026-06-22'))).toEqual([18]);
    expect(cover([line('2026-06-19', '2026-06-14')], '2026-06-28', (day) => (day < '2026-06-22' ? 2500 : null))).toEqual([]); // not under one itself
  });

  it('a pay day past slot 52 or 26 covers none of its own', () => {
    const last = (lines: PaidLine[]) => cover(lines, '2027-02-28', always, '2027-02-22');
    expect(last([])).toEqual([]);
    expect(last([line('2027-02-15')])).toEqual([52]);
    expect(last([line('2027-02-15', '2027-02-22')])).toEqual([]);
    expect(slotsToCover(run('2027-02-28', '2027-02-28', 'fortnightly'), [], always).units).toEqual([]);
  });

  it('a run still open holds only what it could still cover; a final one all it stored', () => {
    const stale = (final: boolean) => line('2026-07-03', '2026-07-03', { units: [17, 18, 19], final });
    expect(cover([stale(true)])).toEqual([]);
    // Open: its own slot is 18, and this run being the period before it, paid in slot 17, it could cover 18 alone.
    expect(cover([stale(false)])).toEqual([17]);
    expect(cover([line('2026-07-03', '2026-06-26', { final: false })])).toEqual([]); // the same slot, still its own
  });

  it('a line without 52nds is taken to hold every one since the line paid before it, and is reported', () => {
    const at17 = (lines: PaidLine[]) => {
      const got = slotsToCover(run('2026-06-26'), lines, always);
      return [got.units.map((u) => u.unit), got.assumed];
    };
    const later = line('2026-07-10', '2026-07-10', { units: null }); // slot 19
    expect(at17([line('2026-06-12', '2026-06-12'), later])).toEqual([[], [17]]);
    expect(at17([later])).toEqual([[17], []]); // no line before it: its own slot alone
    expect(at17([later, line('2026-07-03', '2026-07-03', { units: [17, 18] })])).toEqual([[], []]); // a stored slot is a fact
    expect(at17([line('2026-06-12', '2026-06-12'), { ...later, final: false }])).toEqual([[17], []]); // open: it must be recalculated
  });

  // The first period of 2026/27: Monday 2 to Sunday 8 March, paid 8 March (slot 2) after a period paid on 28 February.
  it('the period before was paid in the previous tax year: from slot 1, where a directive was in force', () => {
    const start = (over: Partial<PaidLine> = {}, payDate = '2026-03-08', from = '2026-03-01') =>
      cover([{ ...line('2026-03-01', '2026-02-28'), ...over }], payDate, since(from), '2026-03-08');
    expect(start()).toEqual([1, 2]);
    expect(start({ fixed: false, units: null })).toEqual([1, 2]);
    expect(start({}, '2026-03-07')).toEqual([1]);
    expect(start({ frequency: 'fortnightly' })).toEqual([1, 2]);
    expect(start({ periodEnd: '2026-02-28' })).toEqual([1, 2]); // a day between, no whole week
    expect(start({}, '2026-03-08', '2026-03-02')).toEqual([2]); // not in force on 1 March, slot 1's pay date
    expect(start({}, '2026-03-15', '2026-03-08')).toEqual([2, 3]); // in force on 8 March, not on 1 March
    expect(start({}, '2026-03-15')).toEqual([1, 2, 3]);
    expect(start({ payDate: '2026-03-01' })).toEqual([2]); // paid this tax year
  });

  it('the last regular line was a monthly one paid in the previous tax year: from slot 1, unless a whole period lies between', () => {
    const february: EmployeeLine = { runId: 'february', frequency: 'monthly', periodStart: '2026-02-01', periodEnd: '2026-02-28', payDate: '2026-02-25' };
    const first = (end: string, payDate = end, over: Partial<typeof february> = {}, amountOn = always, more: EmployeeLine[] = []) =>
      cover([{ ...february, ...over } as EmployeeLine, ...more], payDate, amountOn, end);
    expect(first('2026-03-08')).toEqual([1, 2]);
    expect(first('2026-03-06')).toEqual([1]); // 28 February to Friday 6 March: slot 1 is its own
    expect(first('2026-03-13')).toEqual([1, 2]); // 7 to 13 March: six days between
    expect(first('2026-03-14')).toEqual([2]); // 8 to 14 March: the week of 1 to 7 March was missed
    expect(first('2026-03-08', '2026-03-08', { payDate: '2026-03-01' })).toEqual([2]); // February's pay came in this tax year
    expect(first('2026-03-08', '2026-03-08', {}, since('2026-03-02'))).toEqual([2]);
    expect(first('2026-03-15', '2026-03-22', {}, always, [line('2026-03-08')])).toEqual([3, 4]); // a week since: that one counts
    const fortnight = (end: string) => slotsToCover(run(end, end, 'fortnightly'), [february], always).units.map((u) => u.unit);
    expect([fortnight('2026-03-15'), fortnight('2026-03-27'), fortnight('2026-03-28')]).toEqual([[1, 2, 3, 4], [1, 2, 3, 4], [3, 4]]); // 13 and 14 days between
    // The week of 1 to 7 March, paid this tax year, is the last line; 8 March belongs to no period.
    expect(slotsToCover(run('2026-03-22', '2026-03-22', 'fortnightly'), [february, line('2026-03-07')], always).units.map((u) => u.unit)).toEqual([3, 4]);
    // A monthly line inside the year takes no slot and is not the period before.
    expect(cover([{ ...february, periodStart: '2026-05-20', periodEnd: '2026-06-19', payDate: '2026-06-19' }], '2026-06-28')).toEqual([18]);
  });

  it('leftToFinalLine: what the next final run would cover with this period paid, and nothing otherwise', () => {
    const february = run('2026-03-01', '2026-02-28');
    const left = (march: PaidLine, own = { fixed: false, units: [] as number[] }) => leftToFinalLine(february, own, [march], always)?.units ?? null;
    expect(left(line('2026-03-08'))).toEqual([1]);
    expect(left(line('2026-03-08', '2026-03-08', { units: [1, 2] }))).toBeNull();
    expect(left(line('2026-03-08', '2026-03-08', { final: false }))).toBeNull();
    expect(left(line('2026-03-08', '2026-03-08', { fixed: false }))).toBeNull();
    expect(left(line('2026-03-15'))).toBeNull(); // not the next period
    // The next week paid in slot 13 after this one in slot 11, both under the directive: slot 12.
    expect(leftToFinalLine(run('2026-05-10'), { fixed: true, units: [11] }, [line('2026-05-17', '2026-05-24')], always)?.units).toEqual([12]);
  });

  it('random years: one recalculation of each open run, in any order, settles every one', () => {
    let seed = 7;
    const next = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
    const shuffled = <T>(list: T[]) => list.map((x) => [next(1e6), x] as const).sort((a, b) => a[0] - b[0]).map(([, x]) => x);
    let stale = 0;
    for (let round = 0; round < 2000; round += 1) {
      const gap = plus('2026-03-01', next(80));
      const amountOn: AmountOn = (day) => (day >= gap && day < plus(gap, 6) ? null : 2500);
      const runs: PaidRun[] = [];
      for (let end = '2026-02-22'; runs.length < 9;) {
        const frequency = runs.length < 5 ? 'weekly' : 'fortnightly';
        end = plus(end, frequency === 'weekly' ? 7 : 14);
        if (next(6) > 0) runs.push(run(end, plus(end, next(13) - 6), frequency)); // else a period without a line
      }
      let lines: PaidLine[] = runs.map((r) => ({ ...r, final: next(4) === 0, fixed: true, units: [] }));
      const calc = (l: PaidLine) => slotsToCover(l, lines, amountOn).units.map((u) => u.unit);
      const store = (l: PaidLine, units: number[]) => { lines = lines.map((x) => (x.runId === l.runId ? { ...x, units } : x)); };
      for (const l of shuffled(lines)) store(l, calc(l));
      // A run is corrected: another pay date, or taken away (cancelled); then the open runs are recalculated once each.
      const hit = lines.filter((l) => !l.final)[0];
      if (!hit) continue;
      if (next(2) === 0) lines = lines.filter((l) => l !== hit);
      else lines = lines.map((l) => (l === hit ? { ...l, payDate: plus(l.payDate, 7) } : l));
      const open = () => lines.filter((l) => !l.final);
      stale += open().filter((l) => calc(l).join() !== l.units!.join()).length;
      for (const l of shuffled(open())) store(l, calc(lines.find((x) => x.runId === l.runId)!));
      for (const l of open()) expect(calc(l), `round ${round}`).toEqual(l.units);
      const all = lines.flatMap((l) => l.units!);
      expect(all.length, `round ${round}`).toBe(new Set(all).size);
    }
    expect(stale).toBeGreaterThan(100);
  });
});
