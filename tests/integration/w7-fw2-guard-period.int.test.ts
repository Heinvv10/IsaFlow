/**
 * Wave 7 FW2 (review round 2), through the real routes: what the pay-frequency guard asks for can always be done, and a
 * component row is judged on the days the run would really pay.
 *  - a hand-entered 3804 on the line of a run approved before this version: the next week is refused naming the day, the
 *    row is ended on that day (the paid week's own last day, not its month's), and the week is calculated and approved;
 *    fortnightly too. That paid week, reopened, is recalculated and approved while later weeks stay as they are;
 *  - a move from monthly to weekly pay on 1 March, February approved, weeks from Saturday: the writer names a day that works,
 *    and the week of 28 February pays nothing of the rows February already paid to their last day, saying so on the line; to
 *    fortnightly pay too, with and without a fortnight start; February reopened after it, the week says to approve it again;
 *  - a move inside a month (10 June): the writer and the week it falls in ask for the same day.
 * The pay-frequency route reads today's date, so the clock alone is set for that call.
 */
import { describe, expect, it } from 'vitest';
import {
  acknowledge, create, end, february, fixture, lineOf, move, ok, paidBefore, payWeek, result, said, week,
} from './w7-fw2-guard-period.helpers';

describe('FW2: a hand-entered fringe benefit on a run approved before', () => {
  it.each([
    ['weekly', { frequency: 'weekly', periodStart: '2026-06-06' }, { frequency: 'weekly', periodStart: '2026-06-13' }, '13 Jun 2026', '2026-06-12'],
    ['fortnightly', { frequency: 'fortnightly', periodStart: '2026-06-06' }, { frequency: 'fortnightly', periodStart: '2026-06-20' }, '20 Jun 2026', '2026-06-19'],
  ])('%s: the next period is refused, the row ended as told, and the period calculated and approved', async (frequency, first, next, day, last) => {
    const f = await fixture(`fw2-paid-${frequency}`, frequency, 6000);
    ok(await payWeek(f.r, { payWeekStartDow: 6, payWeekday: 5, fortnightAnchor: frequency === 'fortnightly' ? '2026-06-06' : null }));
    const benefit = await f.row('3804', 200, '2026-01-01');
    const paid = await paidBefore(f, first, benefit);
    expect((await lineOf(f, paid)).gross).toBe(6200);
    const run = await create(f.r, next);
    const refused = await f.r.api.calculate(run);
    expect(refused.statusCode).toBe(400);
    expect(said(refused)).toContain(`end it before this pay period starts on ${day}`);
    ok(await end(f, benefit, last));
    ok(await f.r.api.calculate(run));
    expect((await lineOf(f, run)).gross).toBe(6000);
    ok(await f.r.api.approve(run));
  }, 180_000);

  it('a day inside the paid week is still refused as the end', async () => {
    const f = await fixture('fw2-paid-inside', 'weekly', 6000);
    ok(await payWeek(f.r, { payWeekStartDow: 6, payWeekday: 5, fortnightAnchor: null }));
    const benefit = await f.row('3804', 200, '2026-01-01');
    await paidBefore(f, { frequency: 'weekly', periodStart: '2026-06-06' }, benefit);
    expect((await end(f, benefit, '2026-06-11')).statusCode).toBe(400);
    expect((await end(f, benefit, '2026-06-05')).statusCode).toBe(400);
  }, 180_000);

  it('that week reopened: recalculated and approved with the later months left as they are; a week never approved stays refused', async () => {
    const f = await fixture('fw2-paid-reopened', 'weekly', 6000);
    ok(await payWeek(f.r, { payWeekStartDow: 6, payWeekday: 5, fortnightAnchor: null }));
    const benefit = await f.row('3804', 200, '2026-01-01');
    const one = await paidBefore(f, { frequency: 'weekly', periodStart: '2026-06-06' }, benefit);
    const two = await paidBefore(f, { frequency: 'weekly', periodStart: '2026-06-13' }, benefit);
    const july = await paidBefore(f, { frequency: 'weekly', periodStart: '2026-06-27' }, benefit);
    ok(await f.r.api.reopen(one));
    // The same amount only: raised since, it is refused with both amounts and nothing is written; put back, it is paid.
    const raise = (amount: number) => f.r.pool.query('UPDATE payroll_employee_components SET amount = $2 WHERE id = $1', [benefit, amount]);
    await raise(250);
    const moved = await f.r.api.calculate(one);
    expect(moved.statusCode, JSON.stringify(moved.body)).toBe(400);
    expect(said(moved)).toMatch(/BRK-1 has Component 3804.*R\s?200[.,]00 when it was approved and would now pay at R\s?250[.,]00/);
    expect((await lineOf(f, one)).gross).toBe(6200);
    await raise(200);
    for (let i = 0; i < 2; i += 1) ok(await f.r.api.calculate(one)); // the second time from the line this version wrote
    const line = await lineOf(f, one);
    expect(line.gross).toBe(6200);
    expect(result(line, 'FRINGE_BENEFIT_PAID_AS_CASH')).toMatch(/Component 3804.*paid as cash/);
    // The same month's later week is reopened with it (payrollMonthOrderGate: one UIF ceiling a month), next month's is not.
    const order = await f.r.api.approve(one);
    expect([order.statusCode, said(order)]).toEqual([400, expect.stringContaining('A later run of this month')]);
    ok(await f.r.api.reopen(two));
    for (const run of [one, two]) {
      ok(await f.r.api.calculate(run));
      ok(await f.r.api.approve(run));
      expect((await lineOf(f, run)).gross).toBe(6200);
    }
    expect((await f.r.header(july)).status).toBe('approved');
    // Never approved: it declared nothing, so it is refused as a new one is.
    const three = await paidBefore(f, { frequency: 'weekly', periodStart: '2026-06-20' }, benefit, false);
    expect((await f.r.api.calculate(three)).statusCode).toBe(400);
  }, 180_000);
});

describe('FW2: a move from monthly to weekly pay', () => {
  // `component` is ended as the writer says, on the last day February paid; the week of 28 February to 6 March follows.
  // Fortnightly is asked for before the fortnight start is set, and after it.
  it.each([
    ['3804', 'weekly', null, 'a hand-entered fringe benefit'], ['3801', 'weekly', null, 'a 3801 loan benefit'],
    ['3804', 'fortnightly', null, 'a hand-entered fringe benefit'], ['3801', 'fortnightly', '2026-02-28', 'a 3801 loan benefit'],
  ])(
    'on 1 March with a %s row, to %s pay (fortnight start %s): the day the writer names works, and the period that starts on 28 February is approved', async (code, frequency, anchor, what) => {
      const f = await fixture(`fw2-move-${code}-${frequency}`, 'monthly', 20000);
      const benefit = await f.row(code, 300, '2025-03-01');
      const medical = await f.row('4005', 50, '2025-03-01');
      ok(await payWeek(f.r, { payWeekStartDow: 6, payWeekday: 5, fortnightAnchor: anchor }));
      await february(f);
      const refused = await move(f, '2026-03-01', frequency);
      expect(refused.statusCode).toBe(400);
      expect(said(refused)).toMatch(new RegExp(`${what}.*End it first \\(its last day no later than 28 Feb 2026\\)`));
      for (const row of [benefit, medical]) ok(await end(f, row, '2026-02-28'));
      ok(await move(f, '2026-03-01', frequency));
      if (frequency === 'fortnightly') ok(await payWeek(f.r, { payWeekStartDow: 6, payWeekday: 5, fortnightAnchor: '2026-02-28' }));
      await f.r.pool.query('UPDATE payroll_employee_components SET amount = 5000 WHERE id = $1', [f.salaryRow]);
      const run = await create(f.r, { frequency, periodStart: '2026-02-28' });
      const straddle = await f.r.api.calculate(run); // 28 February is on both runs
      expect([straddle.statusCode, said(straddle)]).toEqual([409, expect.stringContaining('28 Feb 2026')]);
      ok(await acknowledge(f, run));
      if (code === '3804') { // running again: the run names the day February paid it to
        await f.r.pool.query('UPDATE payroll_employee_components SET effective_to = NULL WHERE id = $1', [benefit]);
        const running = await f.r.api.calculate(run);
        expect([running.statusCode, said(running)]).toEqual([400, expect.stringContaining('on 28 Feb 2026, the last day already paid')]);
        ok(await end(f, benefit, '2026-02-28'));
      }
      ok(await f.r.api.calculate(run));
      const line = await lineOf(f, run);
      expect(line.gross).toBe(5000);
      expect(line.items.map((i) => i.sarsSourceCode)).toEqual(['3601']);
      const note = result(line, 'COMPONENT_PAID_AT_OLD_FREQUENCY');
      expect(note).toContain(`Component ${code}`);
      expect(note).toContain('Component 4005');
      expect(note).toMatch(/28 Feb 2026.*monthly/);
      expect(line.results.filter((x) => x.severity === 'error')).toEqual([]);
      ok(await f.r.api.approve(run));
    }, 240_000);

  it('February reopened after the move: the week says how to approve it again, not to end the benefit, and what it says works', async () => {
    const f = await fixture('fw2-move-reopened', 'monthly', 20000);
    ok(await payWeek(f.r, { payWeekStartDow: 6, payWeekday: 5, fortnightAnchor: null }));
    const benefit = await f.row('3804', 300, '2026-01-01');
    const feb = await february(f);
    ok(await end(f, benefit, '2026-02-28'));
    ok(await move(f, '2026-03-01'));
    const run = await week(f.r);
    ok(await f.r.api.reopen(feb));
    const refused = await f.r.api.calculate(run);
    expect([refused.statusCode, said(refused)]).toEqual([400, expect.stringContaining("Component 3804 was paid by the monthly run for 2026-02 until that run was reopened: change the employee back to monthly pay, approve that run again")]);
    expect(said(refused)).not.toContain('end it');
    // February is not approved while the employee is paid weekly.
    const moved = await f.r.api.preview(feb);
    expect([moved.statusCode, said(moved)]).toEqual([409, expect.stringContaining("not paid at the run's frequency")]);
    ok(await move(f, '2026-03-01', 'monthly'));
    // Its own refusal says the rest: the benefit's end date was set after it was calculated.
    expect(JSON.stringify((await f.r.api.preview(feb)).body.data)).toContain('Recalculate this run, then approve it.');
    // Still monthly, February still reopened: the writer says the same.
    const early = await move(f, '2026-03-01');
    expect([early.statusCode, said(early)]).toEqual([400, expect.stringMatching(/Component 3804 was paid by the monthly run for 2026-02 until that run was reopened\. Approve it again first/)]);
    ok(await f.r.api.calculate(feb));
    expect((await lineOf(f, feb)).gross).toBe(20300);
    ok(await f.r.api.approve(feb));
    ok(await move(f, '2026-03-01'));
    ok(await acknowledge(f, run));
    ok(await f.r.api.calculate(run));
    const line = await lineOf(f, run);
    expect(line.items.map((i) => i.sarsSourceCode)).toEqual(['3601']);
    expect(result(line, 'COMPONENT_PAID_AT_OLD_FREQUENCY')).toContain('Component 3804');
  }, 240_000);

  it('a salary row February paid to its last day is not paid again; one still running is, and is refused if it is a cash benefit', async () => {
    const f = await fixture('fw2-move-salary', 'monthly', 20000);
    ok(await payWeek(f.r, { payWeekStartDow: 6, payWeekday: 5, fortnightAnchor: null }));
    await february(f);
    ok(await end(f, f.salaryRow, '2026-02-28'));
    ok(await move(f, '2026-03-01'));
    await f.r.pool.query(
      `INSERT INTO payroll_employee_components (employee_id, component_id, amount, effective_from)
       SELECT employee_id, component_id, 5000, '2026-03-01' FROM payroll_employee_components WHERE id = $1`, [f.salaryRow]);
    const run = await week(f.r);
    ok(await acknowledge(f, run));
    ok(await f.r.api.calculate(run));
    expect((await lineOf(f, run)).gross).toBe(4285.71); // 6 of 7 days of R5 000 from 1 March; none of the old R20 000
    const benefit = await f.row('3804', 300, '2026-03-01');
    const refused = await f.r.api.calculate(run);
    expect([refused.statusCode, said(refused)]).toEqual([400, expect.stringContaining('end it before this pay period starts on 28 Feb 2026')]);
    expect(said(refused)).not.toContain('already paid'); // February did not pay this one
    ok(await end(f, benefit, '2026-02-28')); // never paid: this voids it
    ok(await f.r.api.calculate(run));
  }, 240_000);

  it('a row of February that February\'s line did not pay is paid by the week, not left out', async () => {
    const f = await fixture('fw2-move-unpaid', 'monthly', 20000);
    ok(await payWeek(f.r, { payWeekStartDow: 6, payWeekday: 5, fortnightAnchor: null }));
    const paid = await f.row('3713', 700, '2026-02-01');
    await february(f);
    const added = await f.row('3714', 700, '2026-02-01'); // after February was approved
    await f.r.pool.query("UPDATE payroll_employee_components SET effective_to = '2026-02-28' WHERE id = ANY($1::uuid[])", [[paid, added]]);
    ok(await move(f, '2026-03-01'));
    const run = await week(f.r);
    ok(await acknowledge(f, run));
    ok(await f.r.api.calculate(run));
    const line = await lineOf(f, run);
    expect(line.items.filter((i) => /^371[34]$/.test(i.sarsSourceCode)).map((i) => [i.sarsSourceCode, i.amount])).toEqual([['3714', 100]]); // 1 of 7 days
    const note = result(line, 'COMPONENT_PAID_AT_OLD_FREQUENCY');
    expect(note).toContain('Component 3713');
    expect(note).not.toContain('Component 3714');
  }, 240_000);

  it('on 10 June, inside a week, with no run yet: the writer and the week ask for the same day', async () => {
    const f = await fixture('fw2-move-june', 'monthly', 20000);
    const benefit = await f.row('3804', 300, '2026-01-01');
    ok(await payWeek(f.r, { payWeekStartDow: 6, payWeekday: 5, fortnightAnchor: null }));
    ok(await end(f, benefit, '2026-06-09'));
    const refused = await move(f, '2026-06-10');
    expect([refused.statusCode, said(refused)]).toEqual([400, expect.stringContaining('no later than 5 Jun 2026')]);
    ok(await end(f, benefit, '2026-06-05'));
    ok(await move(f, '2026-06-10'));
    const run = await create(f.r, { frequency: 'weekly', periodStart: '2026-06-06' });
    ok(await f.r.api.calculate(run));
    ok(await f.r.api.approve(run));
  }, 240_000);
});

describe('FW2: a change of pay frequency on 1 July, after approved runs of the tax year', () => {
  it.each([
    ['monthly', { month: 6, year: 2026 }, 'weekly', { frequency: 'weekly', periodStart: '2026-07-04' }],
    ['monthly', { month: 6, year: 2026 }, 'fortnightly', { frequency: 'fortnightly', periodStart: '2026-07-04' }],
    ['weekly', { frequency: 'weekly', periodStart: '2026-06-20' }, 'monthly', { month: 7, year: 2026 }],
    ['fortnightly', { frequency: 'fortnightly', periodStart: '2026-06-06' }, 'monthly', { month: 7, year: 2026 }],
  ])('from %s (%o) to %s: refused on the employee and at calculate', async (from, june, to, july) => {
    const f = await fixture(`fw2-july-${from}-${to}`, from, 6000);
    ok(await payWeek(f.r, { payWeekStartDow: 6, payWeekday: 5, fortnightAnchor: '2026-06-06' }));
    const before = await create(f.r, june);
    ok(await f.r.api.calculate(before));
    ok(await f.r.api.approve(before));
    const refused = await move(f, '2026-07-01', to);
    expect([refused.statusCode, said(refused)]).toEqual([409, expect.stringContaining('tax year')]);
    expect((await f.r.pool.query('SELECT pay_frequency AS p FROM payroll_employees WHERE id = $1', [f.employee])).rows[0]!.p).toBe(from);
    await f.r.pool.query('UPDATE payroll_employees SET pay_frequency = $2 WHERE id = $1', [f.employee, to]); // past the writer
    const run = await create(f.r, july);
    const calculated = await f.r.api.calculate(run);
    expect([calculated.statusCode, said(calculated)]).toEqual([409, expect.stringContaining('tax year')]);
    expect((await f.r.pool.query('SELECT 1 FROM payroll_run_lines WHERE run_id = $1', [run])).rowCount).toBe(0);
  }, 240_000);
});
