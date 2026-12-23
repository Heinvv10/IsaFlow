/**
 * Wave 7 FW2 (review round 2, coordinator ruling), through the real routes: February's approved monthly run and the first
 * weekly or fortnightly run after it share 28 February. What that first run does with a row that ended on 28 February follows
 * what February's stored line PAID for the row's component (payrollPaidAtOldFrequency):
 *  - nothing (the run skipped it): the row is still due, and the new run pays its day;
 *  - something else than its rows come to (changed since, or two rows of which one was paid): left out, with both amounts, and
 *    the way to pay the rest the warning names works: a once-off dated the day after February, calculated and approved;
 *  - a fringe benefit that cannot be given at these frequencies: the warning says so, and the once-off is refused.
 * Then a move from weekly to fortnightly pay (review round 3): two approved weeks lie in the first fortnight, and only together
 * cover a benefit's days in it. The writer and the run judge them together: the move is made and the fortnight leaves the benefit
 * out; not when a day lies between the weeks, or one of them is not approved.
 * Last, February reopened once the week that left its row out is calculated: that week is not approved until February is again.
 */
import { describe, expect, it } from 'vitest';
import type { Route } from './brkr.helpers';
import cancelRoute from '../../pages/api/payroll/runs/[id]/cancel';
import componentsRoute from '../../pages/api/payroll/employees/[id]/components';
import {
  acknowledge, create, end, february, fixture, lineOf, move, ok, paidBefore, payWeek, result, said, type Fixture,
} from './w7-fw2-guard-period.helpers';

const PAID = 'COMPONENT_PAID_AT_OLD_FREQUENCY';
const PART = 'COMPONENT_PART_PAID_AT_OLD_FREQUENCY';

const monthly = async (label: string): Promise<Fixture> => {
  const f = await fixture(label, 'monthly', 20000);
  ok(await payWeek(f.r, { payWeekStartDow: 6, payWeekday: 5, fortnightAnchor: '2026-02-28' }));
  return f;
};
/** The move on 1 March and the first run at `frequency`, from 28 February, calculated. */
async function firstRun(f: Fixture, frequency: string): Promise<string> {
  ok(await move(f, '2026-03-01', frequency));
  const run = await create(f.r, { frequency, periodStart: '2026-02-28' });
  ok(await acknowledge(f, run));
  ok(await f.r.api.calculate(run));
  return run;
}
const set = (f: Fixture, row: string, amount: number) => f.r.pool.query('UPDATE payroll_employee_components SET amount = $2 WHERE id = $1', [row, amount]);
const componentOf = async (f: Fixture, row: string) =>
  String((await f.r.pool.query('SELECT component_id FROM payroll_employee_components WHERE id = $1', [row])).rows[0]!.component_id);
const onceOff = async (f: Fixture, row: string, amount: number, day: string) => f.r.call(
  componentsRoute as Route, 'POST', `/api/payroll/employees/${f.employee}/components`, f.employee,
  { body: { componentId: await componentOf(f, row), amount, effectiveFrom: day, effectiveTo: day, isRecurring: false } });
const amounts = async (f: Fixture, run: string, code: string) => (await lineOf(f, run)).items.filter((i) => i.sarsSourceCode === code).map((i) => i.amount);

describe.each([['weekly', 100], ['fortnightly', 50]] as const)('FW2: rows ended on 28 February, on the first %s run', (frequency, oneDay) => {
  it('a row February skipped is still due: its day is paid', async () => {
    const f = await monthly(`fw2-skipped-${frequency}`);
    const row = await f.row('3713', 700, '2026-01-01');
    const active = async (on: boolean) => f.r.pool.query('UPDATE payroll_components SET is_active = $2 WHERE id = $1', [await componentOf(f, row), on]);
    await active(false);
    await february(f);
    await active(true);
    await f.r.pool.query("UPDATE payroll_employee_components SET effective_to = '2026-02-28' WHERE id = $1", [row]);
    const run = await firstRun(f, frequency);
    expect(await amounts(f, run, '3713')).toEqual([oneDay]); // one day of 7 or 14 of R700
    const line = await lineOf(f, run);
    expect([result(line, PAID), result(line, PART)]).toEqual([null, null]);
  }, 240_000);

  it('a row February paid in part is left out with both amounts, and the once-off the warning names pays the rest', async () => {
    const f = await monthly(`fw2-part-${frequency}`);
    const row = await f.row('3713', 500, '2026-01-01');
    await february(f);
    await set(f, row, 800);
    ok(await end(f, row, '2026-02-28'));
    const run = await firstRun(f, frequency);
    expect(await amounts(f, run, '3713')).toEqual([]);
    const line = await lineOf(f, run);
    expect(result(line, PAID)).toBeNull();
    expect(result(line, PART)).toMatch(/Component 3713 \(ended 28 Feb 2026\).*paid R\s?500[.,]00.*come to R\s?800[.,]00.*R\s?300[.,]00 difference is owed.*once-off.*dated 1 Mar 2026/);
    expect(result(line, PART)).not.toContain('to the last day');
    const added = await onceOff(f, row, 300, '2026-03-01');
    expect(added.statusCode, JSON.stringify(added.body)).toBe(201);
    ok(await f.r.api.calculate(run));
    expect(await amounts(f, run, '3713')).toEqual([300]);
    ok(await f.r.api.approve(run));
  }, 240_000);

  it('two rows of one component, one of them paid: both left out, with what was paid and what both come to, and approved', async () => {
    const f = await monthly(`fw2-two-rows-${frequency}`);
    const row = await f.row('3713', 500, '2026-01-01');
    await february(f);
    ok(await end(f, row, '2026-02-28'));
    await f.r.pool.query(
      `INSERT INTO payroll_employee_components (employee_id, component_id, amount, effective_from, effective_to)
       SELECT employee_id, component_id, 300, '2026-02-01', '2026-02-28' FROM payroll_employee_components WHERE id = $1`, [row]);
    const run = await firstRun(f, frequency);
    expect(await amounts(f, run, '3713')).toEqual([]);
    expect(result(await lineOf(f, run), PART)).toMatch(/Component 3713.*Component 3713.* are not on this line.*paid R\s?500[.,]00.*come to R\s?800[.,]00/);
    ok(await f.r.api.approve(run));
  }, 240_000);
});

describe('FW2: a cash fringe benefit February paid in part', () => {
  it('is left out, and the warning does not name a once-off: that is refused', async () => {
    const f = await monthly('fw2-part-3804');
    const row = await f.row('3804', 300, '2026-01-01');
    await february(f);
    await set(f, row, 500);
    ok(await end(f, row, '2026-02-28'));
    const run = await firstRun(f, 'weekly');
    const note = result(await lineOf(f, run), PART);
    expect(note).toMatch(/paid R\s?300[.,]00.*come to R\s?500[.,]00.*can't be given on weekly or fortnightly pay yet/);
    expect(note).not.toContain('once-off');
    expect((await onceOff(f, row, 200, '2026-03-01')).statusCode).toBe(400);
  }, 240_000);
});

describe('FW2: from weekly to fortnightly pay on 1 March, a R200 a week 3804 ended on 28 February', () => {
  /** The weeks of 15 to 21 and 22 to 28 February, paid by the version before; the first fortnight is then 20 February to 5 March. */
  const weekly = async (label: string, before: (f: Fixture, runs: string[]) => Promise<unknown> = async () => undefined) => {
    const f = await fixture(label, 'weekly', 6000);
    ok(await payWeek(f.r, { payWeekStartDow: 7, payWeekday: 5, fortnightAnchor: '2026-02-22' }));
    const benefit = await f.row('3804', 200, '2026-01-01');
    const runs: string[] = [];
    for (const periodStart of ['2026-02-15', '2026-02-22']) runs.push(await paidBefore(f, { frequency: 'weekly', periodStart }, benefit));
    ok(await end(f, benefit, '2026-02-28'));
    // Friday to Thursday from here on, so that the fortnight starts inside a week already paid.
    // By hand, as the owner (the stamp trigger needs a user): the route keeps the week fixed for the tax year.
    const c = await f.r.pool.connect();
    try {
      await c.query('BEGIN');
      await c.query("SELECT set_config('request.jwt.claims', json_build_object('sub', $1::text)::text, true)", [f.r.admin]);
      await c.query("UPDATE payroll_company_settings SET pay_week_start_dow = 5, pay_weekday = 4, fortnight_anchor = '2026-02-20' WHERE company_id = $1", [f.r.company]);
      await c.query('COMMIT');
    } catch (err) { await c.query('ROLLBACK'); throw err; } finally { c.release(); }
    await before(f, runs);
    return { f, runs, benefit };
  };

  it('two approved weeks cover it together: the move is made, and the fortnight leaves it out and says both runs paid it', async () => {
    const { f, benefit } = await weekly('fw2-weeks-together');
    // Running again: the writer names 28 February, and ending the row on that day is all the move needs.
    await f.r.pool.query('UPDATE payroll_employee_components SET effective_to = NULL WHERE id = $1', [benefit]);
    const refused = await move(f, '2026-03-01', 'fortnightly');
    expect([refused.statusCode, said(refused)]).toEqual([400, expect.stringContaining('its last day no later than 28 Feb 2026')]);
    ok(await end(f, benefit, '2026-02-28'));
    ok(await move(f, '2026-03-01', 'fortnightly'));
    const run = await create(f.r, { frequency: 'fortnightly', periodStart: '2026-02-20' });
    ok(await acknowledge(f, run));
    ok(await f.r.api.calculate(run));
    const line = await lineOf(f, run);
    expect(line.items.map((i) => i.sarsSourceCode)).toEqual(['3601']);
    expect(result(line, PAID)).toMatch(/Component 3804 \(ended 28 Feb 2026\) is not on this line: the weekly runs already paid it to the last day/);
    expect(result(line, PART)).toBeNull();
    // Raised since: R400 paid by the two weeks, R600 due for them.
    await set(f, benefit, 300);
    ok(await f.r.api.calculate(run));
    expect(result(await lineOf(f, run), PART)).toMatch(/weekly runs for 15–28 Feb 2026 covered those days\. Together they paid R\s?400[.,]00.*come to R\s?600[.,]00/);
  }, 240_000);

  it.each([
    ['a day between them', 'No approved weekly run pays 22 Feb 2026 yet', (f: Fixture, runs: string[]) =>
      f.r.pool.query("UPDATE payroll_run_headers SET period_start = '2026-02-23' WHERE id = $1", [runs[1]])],
    ['the first of them reopened', 'was paid by the weekly run for 15–21 Feb 2026 until that run was reopened. Approve it again first', async (f: Fixture, runs: string[]) => {
      ok(await f.r.api.reopen(runs[1]!));
      ok(await f.r.api.reopen(runs[0]!));
      // Only the later one approved again (by hand: the route approves a month's weeks in order).
      await f.r.pool.query("UPDATE payroll_run_headers SET status = 'approved', approved_at = now() WHERE id = $1", [runs[1]]);
    }],
  ] as const)('%s: refused, naming the first day no approved week pays, or the run to approve again', async (label, says, before) => {
    const { f } = await weekly(`fw2-weeks-${label.slice(0, 5)}`, before);
    const refused = await move(f, '2026-03-01', 'fortnightly');
    expect([refused.statusCode, said(refused)]).toEqual([400, expect.stringContaining(says)]);
  }, 240_000);
});

describe('FW2: February reopened after the week that left its row out was calculated', () => {
  const cancel = (f: Fixture, run: string) => f.r.call(cancelRoute as Route, 'POST', `/api/payroll/runs/${run}/cancel`, run, { body: {} });
  const blocked = async (f: Fixture, run: string) => String(((await f.r.api.preview(run)).body.data as { blocker?: { detail?: string } | null }).blocker?.detail ?? '');
  const status = async (f: Fixture, run: string) => (await f.r.header(run)).status;

  it.each(['3713', '3804'])('a %s row: the week is not approved, and what the refusal says gets both approved and the row paid once', async (code) => {
    const f = await monthly(`fw2-reopened-${code}`);
    const row = await f.row(code, 700, '2026-01-01');
    const feb = await february(f);
    ok(await end(f, row, '2026-02-28'));
    const run = await firstRun(f, 'weekly');
    ok(await f.r.api.reopen(feb));
    const says = `Component ${code} was paid by the monthly run for 2026-02 until that run was reopened: cancel this run, change the employee back to `
      + 'monthly pay, approve that run again, then change the pay frequency once more and create and calculate this run again.';
    expect(await blocked(f, run)).toContain(says);
    // The approve endpoint alone: the page does not submit a run its preview blocks.
    const refused = await f.r.api.approveOnly(run);
    expect([refused.statusCode, said(refused)]).toEqual([400, expect.stringContaining(says)]);
    expect(await status(f, run)).toBe('calculated');
    if (code === '3804') expect(said(await f.r.api.calculate(run))).toContain(says); // calculate says the same of this one

    ok(await cancel(f, run));
    ok(await move(f, '2026-03-01', 'monthly'));
    ok(await f.r.api.calculate(feb)); // February's own refusal asks for it: the row was ended after it was calculated
    ok(await f.r.api.approve(feb));
    const again = await firstRun(f, 'weekly');
    ok(await f.r.api.approve(again));
    expect([await status(f, feb), await status(f, again)]).toEqual(['approved', 'approved']);
    expect([await amounts(f, feb, code), await amounts(f, again, code)]).toEqual([[700], []]);
  }, 240_000);

  it('a week that left nothing out is approved as before, a row still running on both included', async () => {
    const f = await monthly('fw2-reopened-none');
    await f.row('3713', 700, '2026-01-01');
    const feb = await february(f);
    const run = await firstRun(f, 'weekly');
    ok(await f.r.api.reopen(feb));
    ok(await f.r.api.approve(run));
    expect(await amounts(f, run, '3713')).toEqual([700]);
  }, 240_000);

  it('only the rows the line says it left out are judged', async () => {
    const f = await monthly('fw2-reopened-line');
    const rows = [await f.row('3713', 700, '2026-01-01'), await f.row('3714', 50, '2026-01-01')];
    const feb = await february(f);
    for (const row of rows) ok(await end(f, row, '2026-02-28'));
    const run = await firstRun(f, 'weekly');
    ok(await f.r.api.reopen(feb));
    const name = (ids: string[]) => f.r.pool.query(
      `UPDATE payroll_run_lines SET validation_results = (SELECT jsonb_agg(CASE WHEN v->>'code' = $2 THEN jsonb_set(v, '{assignments}', $3::jsonb) ELSE v END)
         FROM jsonb_array_elements(validation_results) v) WHERE run_id = $1`, [run, PAID, JSON.stringify(ids)]);
    expect(await blocked(f, run)).toMatch(/Component 3713 was paid.*Component 3714 was paid/);
    await name([rows[0]!]);
    expect(await blocked(f, run)).toContain('Component 3713 was paid');
    expect(await blocked(f, run)).not.toContain('Component 3714');
    await name([]);
    ok(await f.r.api.approve(run));
  }, 240_000);

  it('a week approved before, then reopened, is approved again as before', async () => {
    const f = await monthly('fw2-reopened-both');
    const row = await f.row('3713', 700, '2026-01-01');
    const feb = await february(f);
    ok(await end(f, row, '2026-02-28'));
    const run = await firstRun(f, 'weekly');
    ok(await f.r.api.approve(run));
    ok(await f.r.api.reopen(run));
    ok(await f.r.api.reopen(feb));
    ok(await f.r.api.approve(run));
  }, 240_000);
});
