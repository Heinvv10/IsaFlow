/**
 * A weekly or fortnightly company with one employee on a basic salary, driven through the real routes (withAuth,
 * app_user, RLS): pay frequency, pay week, the employee-page component route, create, calculate, approve, reopen and
 * journal reversal. `paidBy` answers over ALL approved runs, so a case can assert exactly one payment.
 */
import { afterAll, expect } from 'vitest';
import { applyPackageToEmployee } from '@/modules/accounting/services/payroll/payPackageService';
import { rig, type Res, type Route } from './brkr.helpers';
import { cleanup, type R } from './pe-payslip-email.helpers';
import runs from '../../pages/api/payroll/runs';
import payWeek from '../../pages/api/payroll/settings/pay-week';
import payFrequency from '../../pages/api/payroll/employees/[id]/pay-frequency';
import components from '../../pages/api/payroll/employees/[id]/components';
import straddle from '../../pages/api/payroll/runs/[id]/frequency-change';
import share from '../../pages/api/payroll/runs/[id]/recurring-share';

export type Frequency = 'weekly' | 'fortnightly';

/**
 * Period starts from P0, and a date inside P0 (a Sunday), P1 and P2. Weekly: Monday to Sunday from 23 February.
 * Fortnightly: from 16 February, the first fortnight 2 March. P0 is paid in February in both.
 */
export const CALENDAR = {
  weekly: { p: ['2026-02-23', '2026-03-02', '2026-03-09', '2026-03-16', '2026-03-23', '2026-03-30', '2026-04-06'], d0: '2026-03-01', d1: '2026-03-03', d2: '2026-03-10' },
  fortnightly: { p: ['2026-02-16', '2026-03-02', '2026-03-16', '2026-03-30', '2026-04-13'], d0: '2026-03-01', d1: '2026-03-03', d2: '2026-03-17' },
} as const;

const worlds: R[] = [];
/** Every company a suite made, removed after it. */
export function cleanUpWorlds(): void {
  afterAll(async () => {
    for (const r of worlds.splice(0)) {
      await r.pool.query('DELETE FROM pay_packages WHERE company_id = $1', [r.company]);
      await cleanup(r);
    }
  });
}

export function ok(res: Res): Res {
  expect([res.statusCode, res.body.error?.message]).toEqual([200, undefined]);
  return res;
}
export const added = (res: Res): string => {
  expect([res.statusCode, res.body.error?.message]).toEqual([201, undefined]);
  return String(res.body.data!.id);
};
export const refused = (res: Res): [number, string] => [res.statusCode, String(res.body.error?.message ?? res.body.message)];

export async function world(label: string, frequency: Frequency | 'monthly' = 'weekly') {
  const r = await rig(`once-off-${label}`);
  worlds.push(r);
  await r.setup();
  const setFortnight = async () => ok(await r.call(payWeek as Route, 'PUT', '/api/payroll/settings/pay-week', undefined,
    { body: { payWeekStartDow: 1, payWeekday: 5, fortnightAnchor: CALENDAR.fortnightly.p[1] } }));
  if (frequency === 'fortnightly') await setFortnight();
  const { employee } = await r.employee(1500);
  const setFrequency = async (to: string) => r.call(payFrequency as Route, 'PUT', `/api/payroll/employees/${employee}/pay-frequency`, employee, { body: { payFrequency: to } });
  if (frequency !== 'monthly') ok(await setFrequency(frequency));

  const component = async (name: string, code: string, type = 'earning') => String((await r.pool.query(
    'INSERT INTO payroll_components (company_id, name, sars_source_code, component_type) VALUES ($1, $2, $3, $4) RETURNING id',
    [r.company, name, code, type])).rows[0]!.id);
  const bonus = await component('Bonus', '3605');
  const url = `/api/payroll/employees/${employee}/components`;
  const add = (effectiveFrom: string, componentId = bonus, amount = 500) => r.call(components as Route, 'POST', url, employee,
    { body: { componentId, amount, effectiveFrom, isRecurring: false } });
  /** PATCH / DELETE name the assignment in ?aid=, which the rig's call does not set. */
  const change = (method: 'PATCH' | 'DELETE', aid: string, body: unknown, as: { user?: string } = {}) => r.call(
    ((req: { query: Record<string, unknown> }, res: never) => { req.query.aid = aid; return (components as Route)(req as never, res); }) as Route,
    method, url, employee, { ...as, body });

  const create = async (periodStart: string, as: string = frequency): Promise<string> => {
    const made = await r.call(runs as Route, 'POST', '/api/payroll/runs', undefined, { body: { frequency: as, periodStart } });
    expect([made.statusCode, made.body.error?.message]).toEqual([201, undefined]);
    return String(made.body.data!.id);
  };
  const calculate = async (id: string) => ok(await r.api.calculate(id));
  const approve = async (id: string) => ok(await r.api.approve(id));
  const draft = async (periodStart: string) => { const id = await create(periodStart); await calculate(id); return id; };
  const paidRun = async (periodStart: string) => { const id = await draft(periodStart); await approve(id); return id; };
  /** The amounts of `name` on this run's line for the employee. */
  const onLine = async (runId: string, name = 'Bonus'): Promise<number[]> => {
    const rows = (await r.pool.query('SELECT component_breakdown FROM payroll_run_lines WHERE run_id = $1 AND employee_id = $2', [runId, employee])).rows;
    expect(rows).toHaveLength(1);
    return (rows[0]!.component_breakdown as Array<{ componentName: string; amount: number }>)
      .filter((c) => c.componentName === name).map((c) => Number(c.amount));
  };
  /** `[period start, amount]` of every payment of `name` on every approved run: exactly one entry is "paid once". */
  const paidBy = async (name = 'Bonus'): Promise<Array<[string, number]>> => (await r.pool.query(
    `SELECT COALESCE(to_char(h.period_start, 'YYYY-MM-DD'), h.period_year || '-' || h.period_month) AS start, (item->>'amount')::float8 AS amount
       FROM payroll_run_headers h JOIN payroll_run_lines l ON l.run_id = h.id
       CROSS JOIN LATERAL jsonb_array_elements(l.component_breakdown) item
      WHERE h.company_id = $1 AND h.status IN ('approved', 'paid') AND item->>'componentName' = $2
      ORDER BY 1`, [r.company, name])).rows.map((x) => [String(x.start), Number(x.amount)] as [string, number]);
  const journalOf = async (runId: string) => String((await r.pool.query('SELECT journal_entry_id FROM payroll_run_headers WHERE id = $1', [runId])).rows[0]!.journal_entry_id);
  const reopen = async (runId: string) => ok(await r.api.reopen(runId));
  const reverse = async (journalId: string) => ok(await r.api.reverse(journalId));
  /** The run and its line as calculation version 23 stored them: no assignment id on any item. */
  const asVersion23 = async (runId: string) => {
    await r.pool.query(
      `UPDATE payroll_run_lines SET component_breakdown = (SELECT jsonb_agg(item - 'assignmentId') FROM jsonb_array_elements(component_breakdown) item)
        WHERE run_id = $1`, [runId]);
    await r.pool.query('UPDATE payroll_run_headers SET calculation_version = 23 WHERE id = $1', [runId]);
  };
  const setEmployee = (column: 'start_date' | 'end_date', value: string) => r.pool.query(`UPDATE payroll_employees SET ${column} = $2 WHERE id = $1`, [employee, value]);
  /** A second employee on the same frequency, so a run has someone on it once the first has left. */
  const colleague = async () => {
    const other = (await r.employee(900)).employee;
    ok(await r.call(payFrequency as Route, 'PUT', `/api/payroll/employees/${other}/pay-frequency`, other, { body: { payFrequency: frequency } }));
    return other;
  };
  /** The once-offs the run says no run pays: on its lines, and in the approval preview. */
  const warned = async (runId: string): Promise<{ lines: string[]; approval: string }> => {
    const lines = (await r.pool.query('SELECT validation_results FROM payroll_run_lines WHERE run_id = $1', [runId])).rows
      .flatMap((x) => x.validation_results as Array<{ code: string; message: string }>)
      .filter((v) => v.code === 'ONCE_OFF_NOT_PAID').map((v) => v.message);
    const plan = (await r.api.preview(runId)).body.data!.plan as { advisories: Array<{ code: string; detail: string }> };
    return { lines, approval: plan.advisories.find((a) => a.code === 'once_off_not_paid')?.detail ?? '' };
  };
  /** Acknowledges the days a change of pay frequency pays twice or leaves out on this run. */
  const acknowledge = async (runId: string) => r.call(straddle as Route, 'POST', `/api/payroll/runs/${runId}/frequency-change`, runId, { body: { employeeId: employee } });
  /** Calculates, first acknowledging those days when a change of pay frequency makes the run ask for it. */
  const calculateAcross = async (id: string) => {
    if ((await r.api.calculate(id)).statusCode === 200) return;
    expect((await acknowledge(id)).statusCode).toBe(200);
    await calculate(id);
  };
  const applyTwice = async () => {
    const extra = await component('Allowance', '3713');
    const pkg = String((await r.pool.query("INSERT INTO pay_packages (company_id, code, name) VALUES ($1, 'P1', 'Package') RETURNING id", [r.company])).rows[0]!.id);
    await r.pool.query('INSERT INTO pay_package_components (package_id, component_id, amount, is_recurring) VALUES ($1, $2, 120, false)', [pkg, extra]);
    /** The package's one line from the next apply on. */
    const reline = (amount: number, isRecurring = false) => r.pool.query('UPDATE pay_package_components SET amount = $2, is_recurring = $3 WHERE package_id = $1', [pkg, amount, isRecurring]);
    return { extra, reline, apply: (from: string) => applyPackageToEmployee(r.company, pkg, employee, from, r.admin) };
  };
  const rowCount = async () => Number((await r.pool.query(
    'SELECT count(*) FROM payroll_employee_components WHERE employee_id = $1 AND is_recurring = FALSE', [employee])).rows[0]!.count);
  return { r, setFortnight, colleague, warned, acknowledge, calculateAcross, packaged: applyTwice, employee, bonus, component, add, change, create, calculate, approve, draft, paidRun, onLine, paidBy, journalOf, reopen, reverse, asVersion23, setEmployee, setFrequency, rowCount };
}

type World = Awaited<ReturnType<typeof world>>;

/** Creates and calculates the monthly run of month `m`. */
export const month = async (w: World, m: number): Promise<string> => {
  const id = String((await w.r.api.createRun(m)).body.data!.id);
  await w.calculate(id);
  return id;
};

/** Acknowledges each share paid beside a once-off on the run. */
export const acknowledgeShares = async (w: World, id: string): Promise<void> => {
  const url = `/api/payroll/runs/${id}/recurring-share`;
  const pairs = ok(await w.r.call(share as Route, 'GET', url, id)).body.data!.pairs as Array<{ employeeId: string; pairKey: string }>;
  for (const { employeeId, pairKey } of pairs) ok(await w.r.call(share as Route, 'POST', url, id, { body: { employeeId, pairKey } }));
};
export const approveShared = async (w: World, id: string): Promise<void> => {
  await acknowledgeShares(w, id);
  await w.approve(id);
};

/** Weeks and fortnights of Wednesday to Tuesday, paid on the Tuesday: the one from 25 February is paid in March. */
export const wednesdayWeeks = async (w: World) => ok(await w.r.call(payWeek as Route, 'PUT', '/api/payroll/settings/pay-week',
  undefined, { body: { payWeekStartDow: 3, payWeekday: 2, fortnightAnchor: '2026-02-25' } }));
