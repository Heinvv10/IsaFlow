/**
 * A once-off belongs to one weekly or fortnightly run: the one whose days contain its effective date. Through the real
 * routes (withAuth, app_user, RLS): pay frequency, pay week, the employee-page component route, create, calculate,
 * approve, the pay-run grid, reopen and journal reversal.
 *
 * Disposable DB only (rig -> assertDisposable).
 */
import { afterAll, describe, expect, it } from 'vitest';
import { rig, type Res, type Route } from './brkr.helpers';
import { cleanup, type R } from './pe-payslip-email.helpers';
import runs from '../../pages/api/payroll/runs';
import inputs from '../../pages/api/payroll/runs/[id]/inputs';
import payWeek from '../../pages/api/payroll/settings/pay-week';
import payFrequency from '../../pages/api/payroll/employees/[id]/pay-frequency';
import components from '../../pages/api/payroll/employees/[id]/components';
import { applyPackageToEmployee } from '@/modules/accounting/services/payroll/payPackageService';

/** Monday-to-Sunday pay weeks, paid on the Friday. W5 (30 March to 5 April) is paid in April. */
const [W1, W2, W3, W4, W5] = ['2026-03-02', '2026-03-09', '2026-03-16', '2026-03-23', '2026-03-30'] as const;

const worlds: R[] = [];
afterAll(async () => {
  for (const r of worlds) {
    await r.pool.query('DELETE FROM pay_packages WHERE company_id = $1', [r.company]);
    await cleanup(r);
  }
});

async function world(label: string, frequency: 'weekly' | 'fortnightly' = 'weekly') {
  const r = await rig(`once-off-${label}`);
  worlds.push(r);
  await r.setup();
  if (frequency === 'fortnightly') {
    const week = await r.call(payWeek as Route, 'PUT', '/api/payroll/settings/pay-week', undefined,
      { body: { payWeekStartDow: 1, payWeekday: 5, fortnightAnchor: W1 } });
    expect([week.statusCode, week.body.error?.message]).toEqual([200, undefined]);
  }
  const { employee } = await r.employee(1500);
  const put = await r.call(payFrequency as Route, 'PUT', `/api/payroll/employees/${employee}/pay-frequency`, employee, { body: { payFrequency: frequency } });
  expect([put.statusCode, put.body.error?.message]).toEqual([200, undefined]);

  const component = async (name: string, code: string, type = 'earning') => String((await r.pool.query(
    'INSERT INTO payroll_components (company_id, name, sars_source_code, component_type) VALUES ($1, $2, $3, $4) RETURNING id',
    [r.company, name, code, type])).rows[0]!.id);
  const bonus = await component('Bonus', '3605');
  const url = `/api/payroll/employees/${employee}/components`;
  const add = (effectiveFrom: string, componentId = bonus, amount = 500) => r.call(components as Route, 'POST', url, employee,
    { body: { componentId, amount, effectiveFrom, isRecurring: false } });
  /** PATCH / DELETE name the assignment in ?aid=, which the rig's call does not set. */
  const change = (method: 'PATCH' | 'DELETE', aid: string, body: unknown) => r.call(
    ((req: { query: Record<string, unknown> }, res: never) => { req.query.aid = aid; return (components as Route)(req as never, res); }) as Route,
    method, url, employee, { body });

  const create = async (periodStart: string): Promise<string> => {
    const made = await r.call(runs as Route, 'POST', '/api/payroll/runs', undefined, { body: { frequency, periodStart } });
    expect([made.statusCode, made.body.error?.message]).toEqual([201, undefined]);
    return String(made.body.data!.id);
  };
  const calculate = async (id: string) => ok(await r.api.calculate(id));
  const approve = async (id: string) => ok(await r.api.approve(id));
  const paidRun = async (periodStart: string) => { const id = await create(periodStart); await calculate(id); await approve(id); return id; };
  const paid = async (runId: string, name = 'Bonus'): Promise<number[]> => {
    const rows = (await r.pool.query('SELECT component_breakdown FROM payroll_run_lines WHERE run_id = $1 AND employee_id = $2', [runId, employee])).rows;
    expect(rows).toHaveLength(1);
    return (rows[0]!.component_breakdown as Array<{ componentName: string; amount: number }>)
      .filter((c) => c.componentName === name).map((c) => Number(c.amount));
  };
  const rowCount = async () => Number((await r.pool.query(
    'SELECT count(*) FROM payroll_employee_components WHERE employee_id = $1 AND is_recurring = FALSE', [employee])).rows[0]!.count);
  return { r, employee, bonus, component, add, change, create, calculate, approve, paidRun, paid, rowCount };
}

function ok(res: Res): Res {
  expect([res.statusCode, res.body.error?.message]).toEqual([200, undefined]);
  return res;
}
const added = (res: Res): string => {
  expect([res.statusCode, res.body.error?.message]).toEqual([201, undefined]);
  return String(res.body.data!.id);
};
const refused = (res: Res): [number, string] => [res.statusCode, String(res.body.error?.message ?? res.body.message)];

describe('a once-off entered before the runs', () => {
  it('is paid by the weekly run of its week and no other: earning, deduction and package once-off', async () => {
    const w = await world('weekly');
    const deduction = await w.component('Uniform', '4497', 'deduction');
    const extra = await w.component('Allowance', '3713');
    added(await w.add('2026-03-03'));
    added(await w.add('2026-03-03', deduction, 40));
    const pkg = String((await w.r.pool.query("INSERT INTO pay_packages (company_id, code, name) VALUES ($1, 'P1', 'Package') RETURNING id", [w.r.company])).rows[0]!.id);
    await w.r.pool.query('INSERT INTO pay_package_components (package_id, component_id, amount, is_recurring) VALUES ($1, $2, 120, false)', [pkg, extra]);
    await applyPackageToEmployee(w.r.company, pkg, w.employee, '2026-03-04', w.r.admin);
    const seen: number[][][] = [];
    for (const week of [W1, W2, W3, W4]) {
      const id = await w.paidRun(week);
      seen.push([await w.paid(id), await w.paid(id, 'Uniform'), await w.paid(id, 'Allowance')]);
    }
    expect(seen).toEqual([[[500], [40], [120]], [[], [], []], [[], [], []], [[], [], []]]);
  }, 120_000);

  it('is paid by the fortnightly run of its fortnight and no other', async () => {
    const w = await world('fortnightly', 'fortnightly');
    added(await w.add('2026-03-03'));
    expect([await w.paid(await w.paidRun(W1)), await w.paid(await w.paidRun(W3))]).toEqual([[500], []]);
  }, 120_000);
});

describe('a once-off entered when some runs are paid', () => {
  it('is accepted for a week not yet paid, makes its draft recalculate, and may still be cancelled or re-dated', async () => {
    const w = await world('later');
    await w.paidRun(W1);
    const draft = await w.create(W2);
    await w.calculate(draft);
    const later = added(await w.add('2026-03-10'));
    expect(refused(await w.r.api.approve(draft))).toEqual([400, expect.stringContaining('Recalculate')]);
    await w.calculate(draft);
    expect(await w.paid(draft)).toEqual([500]);

    const moved = await w.change('PATCH', later, { effectiveFrom: '2026-03-04', effectiveTo: '2026-03-31' });
    expect(refused(moved)).toEqual([400, expect.stringContaining('this changes what it paid')]);
    ok(await w.change('DELETE', later, { effectiveTo: '2026-03-31', cancel: true }));
  }, 120_000);

  it('is refused with a sentence when no run could pay it, writing nothing', async () => {
    const w = await world('refused');
    await w.paidRun(W2);
    await w.paidRun(W5);
    // Its own week is paid (W5 is April's payroll, the date is March's).
    expect(refused(await w.add('2026-03-10'))).toEqual([400,
      'The weekly run for 9–15 Mar 2026 is already paid (approved run): a once-off dated in it would never be paid. Date it in a week that is not paid.']);
    expect(refused(await w.add('2026-03-30'))).toEqual([400, expect.stringContaining('The weekly run for 30 Mar – 5 Apr 2026 is already paid')]);
    // No run for its week, and a later week is paid.
    expect(refused(await w.add('2026-03-18'))).toEqual([400,
      'There is no weekly run for 16–22 Mar 2026 and a later one is already paid. Date the once-off in a week that is not paid, or create that week\'s run first.']);
    // The week ends before the employee starts.
    await w.r.pool.query("UPDATE payroll_employees SET start_date = '2026-04-15' WHERE id = $1", [w.employee]);
    expect(refused(await w.add('2026-04-08'))).toEqual([400,
      'The employee starts on 15 Apr 2026, after the week of 6–12 Apr 2026: no run would pay this once-off. Date it from the start date.']);
    expect(await w.rowCount()).toBe(0);
    // With the week's run there and not paid, it is accepted.
    await w.r.pool.query("UPDATE payroll_employees SET start_date = '2020-01-01' WHERE id = $1", [w.employee]);
    await w.create(W3);
    added(await w.add('2026-03-18'));
  }, 120_000);

  it('is accepted again for a week whose run was reopened and reversed, and paid by that run', async () => {
    const w = await world('reversed');
    const run = await w.paidRun(W1);
    expect((await w.add('2026-03-03')).statusCode).toBe(400);
    const journal = String((await w.r.pool.query('SELECT journal_entry_id FROM payroll_run_headers WHERE id = $1', [run])).rows[0]!.journal_entry_id);
    ok(await w.r.api.reopen(run));
    ok(await w.r.api.reverse(journal));
    added(await w.add('2026-03-03'));
    await w.calculate(run);
    expect(await w.paid(run)).toEqual([500]);
  }, 120_000);
});

describe('rows from before this rule', () => {
  it('pays no second time a once-off that an approved run already holds', async () => {
    const w = await world('existing');
    const row = added(await w.add('2026-03-09'));
    const later = await w.paidRun(W2);
    // A row and a run as version 23 stored them.
    await w.r.pool.query("UPDATE payroll_employee_components SET effective_from = '2026-03-01' WHERE id = $1", [row]);
    await w.r.pool.query('UPDATE payroll_run_headers SET calculation_version = 23 WHERE id = $1', [later]);
    // The week of 1 March is paid in February, so its approval does not wait on the March week's.
    const earlier = await w.paidRun('2026-02-23');
    expect([await w.paid(earlier), await w.paid(later)]).toEqual([[], [500]]);
  }, 120_000);

  it('pays it in its own week once the run that holds it is reopened to be recalculated', async () => {
    const w = await world('reopened');
    const row = added(await w.add('2026-03-09'));
    const later = await w.paidRun(W2);
    await w.r.pool.query("UPDATE payroll_employee_components SET effective_from = '2026-03-03' WHERE id = $1", [row]);
    await w.r.pool.query('UPDATE payroll_run_headers SET calculation_version = 23 WHERE id = $1', [later]);
    const journal = String((await w.r.pool.query('SELECT journal_entry_id FROM payroll_run_headers WHERE id = $1', [later])).rows[0]!.journal_entry_id);
    ok(await w.r.api.reopen(later));
    const own = await w.paidRun(W1);
    await w.calculate(later);
    // Its figures no longer match its journal, which is reversed before it is approved again.
    ok(await w.r.api.reverse(journal));
    await w.approve(later);
    expect([await w.paid(own), await w.paid(later)]).toEqual([[500], []]);
  }, 120_000);

  it('the grid of a later week does not list an earlier week\'s once-off units', async () => {
    const w = await world('grid');
    const travel = await w.component('Travel', '3702');
    await w.r.pool.query(
      `INSERT INTO payroll_employee_components (employee_id, component_id, amount, quantity, quantity_unit, effective_from, effective_to, is_recurring)
       VALUES ($1, $2, 48, 10, 'km', '2026-03-03', '2026-03-31', FALSE)`, [w.employee, travel]);
    const grid = async (start: string) => {
      const id = await w.create(start);
      await w.calculate(id);
      const res = ok(await w.r.call(inputs as Route, 'GET', `/api/payroll/runs/${id}/inputs`, id));
      const units = res.body.data!.inputs.units as { rows: unknown[]; conflicts: unknown[] };
      return units.rows.length + units.conflicts.length;
    };
    expect([await grid(W1), await grid(W2)]).toEqual([1, 0]);
  }, 120_000);
});
