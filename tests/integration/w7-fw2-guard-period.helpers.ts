/**
 * Fixtures of the wave 7 FW2 pay-frequency suites (w7-fw2-guard-period, w7-fw2-left-out-rows), all through the real routes:
 * a company with one employee, component rows, weekly settings, the move to another frequency on a given day, and a run
 * approved by the version before this one. Every company made is removed after the suite.
 */
import { afterAll, expect, vi } from 'vitest';
import { rig, type Res, type Route } from './brkr.helpers';
import { cleanup, type R } from './pe-payslip-email.helpers';
import runs from '../../pages/api/payroll/runs';
import straddleRoute from '../../pages/api/payroll/runs/[id]/frequency-change';
import payWeekRoute from '../../pages/api/payroll/settings/pay-week';
import frequencyRoute from '../../pages/api/payroll/employees/[id]/pay-frequency';
import componentsRoute from '../../pages/api/payroll/employees/[id]/components';
import { PAYROLL_CALCULATION_VERSION } from '@/modules/accounting/services/payroll/payrollCalculationVersion';

const made: R[] = [];
afterAll(async () => {
  vi.useRealTimers();
  for (const r of made) {
    await r.pool.query('DELETE FROM payroll_run_directive_uses WHERE company_id = $1', [r.company]);
    await r.pool.query('DELETE FROM tax_directives WHERE company_id = $1', [r.company]);
    await cleanup(r);
  }
});

export const said = (r: Res) => String(r.body.error?.message ?? r.body.message ?? '');
export interface Fixture { r: R; employee: string; salaryRow: string; row: (code: string, amount: number, from: string) => Promise<string> }

export async function fixture(label: string, frequency: string, salary: number): Promise<Fixture> {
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
export async function create(r: R, body: Record<string, unknown>): Promise<string> {
  const res = await r.call(runs as Route, 'POST', '/api/payroll/runs', undefined, { body });
  if (res.statusCode !== 201) throw new Error(`create: ${res.statusCode} ${JSON.stringify(res.body)}`);
  return String(res.body.data!.id);
}
export const ok = (r: Res) => expect(r.statusCode, JSON.stringify(r.body)).toBe(200);
export const end = (f: Fixture, aid: string, effectiveTo: string) => f.r.call(
  (async (req: never, res: never) => { (req as { query: Record<string, unknown> }).query.aid = aid; return (componentsRoute as Route)(req, res); }) as Route,
  'DELETE', `/api/payroll/employees/${f.employee}/components?aid=${aid}`, f.employee, { body: { effectiveTo } });
export const payWeek = (r: R, body: Record<string, unknown>) => r.call(payWeekRoute as Route, 'PUT', '/api/payroll/settings/pay-week', undefined, { body });
/** The move to weekly pay (or `payFrequency`), as the owner or admin makes it on `day`. */
export async function move(f: Fixture, day: string, payFrequency = 'weekly'): Promise<Res> {
  vi.useFakeTimers({ now: new Date(`${day}T10:00:00Z`), toFake: ['Date'] });
  try {
    return await f.r.call(frequencyRoute as Route, 'PUT', `/api/payroll/employees/${f.employee}/pay-frequency`, f.employee, { body: { payFrequency } });
  } finally { vi.useRealTimers(); }
}
export const lineOf = async (f: Fixture, run: string) => (await f.r.pool.query(
  `SELECT gross_pay::float8 AS gross, component_breakdown AS items, validation_results AS results FROM payroll_run_lines WHERE run_id = $1 AND employee_id = $2`,
  [run, f.employee])).rows[0] as { gross: number; items: Array<{ sarsSourceCode: string; amount: number }>; results: Array<{ code: string; severity: string; message: string }> };
export const result = (l: { results: Array<{ code: string; message: string }> }, code: string) => l.results.find((x) => x.code === code)?.message ?? null;

/**
 * A run of the version before, approved with a hand-entered 3804 on its line: calculated and approved through the routes
 * under a code this version accepts, then the code and the version number are put back.
 */
export async function paidBefore(f: Fixture, body: Record<string, unknown>, componentRow: string, approve = true): Promise<string> {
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

export const february = async (f: Fixture): Promise<string> => {
  const run = await create(f.r, { month: 2, year: 2026 });
  ok(await f.r.api.calculate(run));
  ok(await f.r.api.approve(run));
  return run;
};
export const week = (r: R) => create(r, { frequency: 'weekly', periodStart: '2026-02-28' });
export const acknowledge = (f: Fixture, run: string) =>
  f.r.call(straddleRoute as Route, 'POST', `/api/payroll/runs/${run}/frequency-change`, run, { body: { employeeId: f.employee } });

/** A company on monthly pay, with Saturday to Friday weeks and fortnights from 28 February. */
export const monthly = async (label: string): Promise<Fixture> => {
  const f = await fixture(label, 'monthly', 20000);
  ok(await payWeek(f.r, { payWeekStartDow: 6, payWeekday: 5, fortnightAnchor: '2026-02-28' }));
  return f;
};
/** The move on 1 March and the first run at `frequency`, from 28 February, calculated. */
export async function firstRun(f: Fixture, frequency: string): Promise<string> {
  ok(await move(f, '2026-03-01', frequency));
  const run = await create(f.r, { frequency, periodStart: '2026-02-28' });
  ok(await acknowledge(f, run));
  ok(await f.r.api.calculate(run));
  return run;
}
/** What a run's line paid for the components of a code. */
export const amounts = async (f: Fixture, run: string, code: string) => (await lineOf(f, run)).items.filter((i) => i.sarsSourceCode === code).map((i) => i.amount);
