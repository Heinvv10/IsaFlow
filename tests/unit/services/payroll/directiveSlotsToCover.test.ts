/**
 * slotsToCover and leftToFinalLine (wave 7 FW2, directiveSlotTaken.ts; split from directiveAtFrequency.test, file-size cap):
 * which 52nds of the year a weekly or fortnightly IRP3(c) line covers, beside the employee's other lines (rulings of review
 * rounds 1 and 2), and that one recalculation of each open run, in any order, settles random years.
 */
import { describe, expect, it } from 'vitest';
import { leftToFinalLine, slotsToCover, type AmountOn, type EmployeeLine, type PaidLine, type PaidRun, type SlotFrequency } from '@/modules/accounting/services/payroll/directiveSlotTaken';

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

  it('a skipped slot another run holds is withheld once over both, and is back when that run is gone', () => {
    const before = line('2026-05-10'); // slot 11
    const skipped = run('2026-05-17', '2026-05-24'); // slot 13, after slot 11
    const early = run('2026-05-24', '2026-05-17'); // the week after it, paid in slot 12
    const units = (r: PaidRun, lines: EmployeeLine[]) => slotsToCover(r, lines, always).units.map((u) => u.unit);
    const other = { ...early, final: false, fixed: true, units: units(early, [before]) };
    expect(other.units).toEqual([12]);
    const own = units(skipped, [before, other]);
    expect(own).toEqual([13]);
    expect(units(early, [before, { ...skipped, final: false, fixed: true, units: own }])).toEqual([12]); // it stays there when recalculated
    expect(units(skipped, [before])).toEqual([12, 13]); // cancelled: the loader leaves it out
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
    const left = (march: PaidLine, own = { fixed: false, units: [] as number[] }) => leftToFinalLine(february, own, [march], always)?.units.map((u) => u.unit) ?? null;
    expect(left(line('2026-03-08'))).toEqual([1]);
    expect(left(line('2026-03-08', '2026-03-08', { units: [1, 2] }))).toBeNull();
    expect(left(line('2026-03-08', '2026-03-08', { final: false }))).toBeNull();
    expect(left(line('2026-03-08', '2026-03-08', { fixed: false }))).toBeNull();
    expect(left(line('2026-03-15'))).toBeNull(); // not the next period
    // The next week paid in slot 13 after this one in slot 11, both under the directive: slot 12.
    expect(leftToFinalLine(run('2026-05-10'), { fixed: true, units: [11] }, [line('2026-05-17', '2026-05-24')], always)?.units).toEqual([{ unit: 12, monthly: 2500 }]);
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
