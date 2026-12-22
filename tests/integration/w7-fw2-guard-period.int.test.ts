/**
 * Wave 7 FW2 (review round 2), through the real routes: what the pay-frequency guard asks for can always be done, and a
 * component row is judged on the days the run would really pay.
 *  - a hand-entered 3804 a run of the version before this one paid as cash: the next week is refused naming the day, the
 *    row is ended on that day (the paid week's own last day, not its month's), and the week is calculated and approved;
 *    fortnightly too. That paid week, reopened, is recalculated and approved while later weeks stay as they are;
 *  - a move from monthly to weekly pay on 1 March, February approved, weeks from Saturday: the writer names a day that works,
 *    and the week of 28 February pays nothing of the rows February already paid to their last day, saying so on the line;
 *  - a move inside a month (10 June): the writer and the week it falls in ask for the same day.
 * The pay-frequency route reads today's date, so the clock alone is set for that call.
 */
import { afterAll, describe, expect, it, vi } from 'vitest';
import { rig, type Res, type Route } from './brkr.helpers';
import { cleanup, type R } from './pe-payslip-email.helpers';
import runs from '../../pages/api/payroll/runs';
import straddleRoute from '../../pages/api/payroll/runs/[id]/frequency-change';
import payWeekRoute from '../../pages/api/payroll/settings/pay-week';
import frequencyRoute from '../../pages/api/payroll/employees/[id]/pay-frequency';
import componentsRoute from '../../pages/api/payroll/employees/[id]/components';
import { PAYROLL_CALCULATION_VERSION } from '@/modules/accounting/services/payroll/payrollCalculationVersion';

const made: R[] = [];
afterAll(async () => { vi.useRealTimers(); for (const r of made) await cleanup(r); });

const said = (r: Res) => String(r.body.error?.message ?? r.body.message ?? '');
interface Fixture { r: R; employee: string; salaryRow: string; row: (code: string, amount: number, from: string) => Promise<string> }

async function fixture(label: string, frequency: string, salary: number): Promise<Fixture> {
  const r = await rig(label);
  made.push(r);
  await r.setup();
  const { employee, salaryRow } = await r.employee(salary);
  await r.pool.query('UPDATE payroll_employees SET pay_frequency = $2 WHERE id = $1', [employee, frequency]);
  const row = async (code: string, amount: number, from: string) => {
    const comp = String((await r.pool.query(
      `INSERT INTO payroll_components (company_id, name, sars_source_code, component_type) VALUES ($1, $2, $3, $4) RETURNING id`,
      [r.company, `Component ${code}`, code, code.startsWith('4') ? 'deduction' : 'earning'])).rows[0]!.id);
    return String((await r.pool.query(
      'INSERT INTO payroll_employee_components (employee_id, component_id, amount, effective_from) VALUES ($1, $2, $3, $4::date) RETURNING id',
      [employee, comp, amount, from])).rows[0]!.id);
  };
  return { r, employee, salaryRow, row };
}
async function create(r: R, body: Record<string, unknown>): Promise<string> {
  const res = await r.call(runs as Route, 'POST', '/api/payroll/runs', undefined, { body });
  if (res.statusCode !== 201) throw new Error(`create: ${res.statusCode} ${JSON.stringify(res.body)}`);
  return String(res.body.data!.id);
}
const ok = (r: Res) => expect(r.statusCode, JSON.stringify(r.body)).toBe(200);
const end = (f: Fixture, aid: string, effectiveTo: string) => f.r.call(
  (async (req: never, res: never) => { (req as { query: Record<string, unknown> }).query.aid = aid; return (componentsRoute as Route)(req, res); }) as Route,
  'DELETE', `/api/payroll/employees/${f.employee}/components?aid=${aid}`, f.employee, { body: { effectiveTo } });
const payWeek = (r: R, body: Record<string, unknown>) => r.call(payWeekRoute as Route, 'PUT', '/api/payroll/settings/pay-week', undefined, { body });
/** The move to weekly pay (or `payFrequency`), as the owner or admin makes it on `day`. */
async function move(f: Fixture, day: string, payFrequency = 'weekly'): Promise<Res> {
  vi.useFakeTimers({ now: new Date(`${day}T10:00:00Z`), toFake: ['Date'] });
  try {
    return await f.r.call(frequencyRoute as Route, 'PUT', `/api/payroll/employees/${f.employee}/pay-frequency`, f.employee, { body: { payFrequency } });
  } finally { vi.useRealTimers(); }
}
const lineOf = async (f: Fixture, run: string) => (await f.r.pool.query(
  `SELECT gross_pay::float8 AS gross, component_breakdown AS items, validation_results AS results FROM payroll_run_lines WHERE run_id = $1 AND employee_id = $2`,
  [run, f.employee])).rows[0] as { gross: number; items: Array<{ sarsSourceCode: string; amount: number }>; results: Array<{ code: string; severity: string; message: string }> };
const result = (l: { results: Array<{ code: string; message: string }> }, code: string) => l.results.find((x) => x.code === code)?.message ?? null;

/**
 * A run approved by the engine before this one, which paid a 3804 row out as cash: calculated and approved through the
 * routes under a code this engine also pays as cash, then the code and the version put as that engine left them.
 */
async function paidBefore(f: Fixture, body: Record<string, unknown>, componentRow: string, approve = true): Promise<string> {
  const code = (c: string) => f.r.pool.query(
    'UPDATE payroll_components SET sars_source_code = $2 WHERE id = (SELECT component_id FROM payroll_employee_components WHERE id = $1)', [componentRow, c]);
  await code('3713');
  const run = await create(f.r, body);
  ok(await f.r.api.calculate(run));
  if (approve) ok(await f.r.api.approve(run));
  await code('3804');
  await f.r.pool.query(`UPDATE payroll_run_lines SET component_breakdown = replace(component_breakdown::text, '"3713"', '"3804"')::jsonb WHERE run_id = $1`, [run]);
  await f.r.pool.query('UPDATE payroll_run_headers SET calculation_version = $2 WHERE id = $1', [run, PAYROLL_CALCULATION_VERSION - 1]);
  return run;
}

describe('FW2: a fringe benefit the version before paid as cash', () => {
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
    // Calculated by the version before but never approved: it declared nothing, so it is refused as a new one is.
    const three = await paidBefore(f, { frequency: 'weekly', periodStart: '2026-06-20' }, benefit, false);
    expect((await f.r.api.calculate(three)).statusCode).toBe(400);
  }, 180_000);
});

describe('FW2: a move from monthly to weekly pay', () => {
  const february = async (f: Fixture) => {
    const run = await create(f.r, { month: 2, year: 2026 });
    ok(await f.r.api.calculate(run));
    ok(await f.r.api.approve(run));
  };
  const week = (r: R) => create(r, { frequency: 'weekly', periodStart: '2026-02-28' });
  const acknowledge = (f: Fixture, run: string) =>
    f.r.call(straddleRoute as Route, 'POST', `/api/payroll/runs/${run}/frequency-change`, run, { body: { employeeId: f.employee } });

  // `component` is ended as the writer says, on the last day February paid; the week of 28 February to 6 March follows.
  it.each([['3804', 'a hand-entered fringe benefit'], ['3801', 'a 3801 loan benefit']])(
    'on 1 March with a %s row: the day the writer names works, and the week that starts on 28 February is approved', async (code, what) => {
      const f = await fixture(`fw2-move-${code}`, 'monthly', 20000);
      const benefit = await f.row(code, 300, '2025-03-01');
      const medical = await f.row('4005', 50, '2025-03-01');
      ok(await payWeek(f.r, { payWeekStartDow: 6, payWeekday: 5, fortnightAnchor: null }));
      await february(f);
      const refused = await move(f, '2026-03-01');
      expect(refused.statusCode).toBe(400);
      expect(said(refused)).toMatch(new RegExp(`${what}.*End it first \\(its last day no later than 28 Feb 2026\\)`));
      for (const row of [benefit, medical]) ok(await end(f, row, '2026-02-28'));
      ok(await move(f, '2026-03-01'));
      await f.r.pool.query('UPDATE payroll_employee_components SET amount = 5000 WHERE id = $1', [f.salaryRow]);
      const run = await week(f.r);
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
