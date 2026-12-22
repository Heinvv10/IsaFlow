/**
 * Wave 7 FW2 (review round 1), on real Postgres: the pay-frequency guard judges the assigned rows the run itself reads
 * (readRunComponents), through one shared predicate (payrollRunRowsSql). For each shape a 3804 row can have beside the
 * week of 6 to 12 June 2026, the guard names the employee exactly when the run's reader returns the row:
 *  - live, dated inside the week, starting after it, cancelled, on an inactive component;
 *  - a recurring row and a once-off, each cut by a pay package (superseded_at): a cut once-off still covering the week's
 *    last day is read, one that ended before it is not, unless its successor is apportioned in the week;
 *  - the leaver's own row, ended on their last day, with and without a successor;
 * and calculate refuses, or pays, accordingly. The frequency writer asks the same of any later run (`from` a day on).
 * Each case runs in its own transaction and rolls back (w6-fqb1.helpers twoRunsInMonth).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool, type PoolClient } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { dropTenants, seedTenant, twoRunsInMonth, type Tenant } from './w6-fqb1.helpers';
import { line, seedWeekly, weeklyRun } from './w6-fqc.helpers';
import { calculatePayrollRun } from '@/modules/accounting/services/payroll/payrollRunService';
import { unsupportedTerms } from '@/modules/accounting/services/payroll/payrollFrequencyGuard';
import { readRunComponents, shareEmployeesOf } from '@/modules/accounting/services/payroll/payrollRecurringShareRead';
import { setEmployeePayFrequency } from '@/modules/accounting/services/payroll/payrollEmployeePayFrequency';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 3 });
let A: Tenant;
let c: PoolClient;
beforeAll(async () => { A = await seedTenant(pool, 'W7 FW2 guard reads'); });
afterAll(async () => { try { await dropTenants(pool, [A]); } finally { await pool.end(); } });

interface Row { from: string; to?: string; onceOff?: boolean; cut?: boolean; inferred?: boolean; amount?: number }
interface Shape { rows: Row[]; inactive?: boolean; endDate?: string }
const WEEK = ['2026-06-06', '2026-06-12'] as const;

/** Name, the 3804 row(s), and whether the week of 6 to 12 June reads the first one. */
const SHAPES: Array<[string, Shape, boolean]> = [
  ['recurring, open', { rows: [{ from: '2026-01-01' }] }, true],
  ['recurring, ended inside the week', { rows: [{ from: '2026-01-01', to: '2026-06-10' }] }, true],
  ['recurring, cut by a package inside the week', { rows: [{ from: '2026-01-01', to: '2026-06-10', cut: true }] }, true],
  ['recurring, ended the day before the week', { rows: [{ from: '2026-01-01', to: '2026-06-05' }] }, false],
  ['recurring, starting after the week', { rows: [{ from: '2026-06-13' }] }, false],
  ['cancelled (ends before it starts)', { rows: [{ from: '2026-06-10', to: '2026-06-09' }] }, false],
  ['recurring, on an inactive component', { rows: [{ from: '2026-01-01' }], inactive: true }, false],
  ['once-off dated in the week, to the month end', { rows: [{ from: '2026-06-08', to: '2026-06-30', onceOff: true }] }, true],
  ['once-off on one day of the week', { rows: [{ from: '2026-06-08', to: '2026-06-08', onceOff: true }] }, true],
  ['once-off a package from 13 June cut to 12 June', { rows: [{ from: '2026-06-08', to: '2026-06-12', onceOff: true, cut: true }] }, true],
  ['once-off a package cut inside the week', { rows: [{ from: '2026-06-08', to: '2026-06-10', onceOff: true, cut: true }] }, false],
  ['once-off cut inside the week, its recurring successor apportioned in it',
    { rows: [{ from: '2026-06-08', to: '2026-06-09', onceOff: true, cut: true }, { from: '2026-06-10' }] }, true],
  ['once-off of an earlier week, ended before the last day', { rows: [{ from: '2026-06-01', to: '2026-06-09', onceOff: true }] }, false],
  ['leaver on 10 June, own recurring row', { rows: [{ from: '2026-01-01', to: '2026-06-10' }], endDate: '2026-06-10' }, true],
  ['leaver on 10 June, row cut by a package whose once-off follows',
    { rows: [{ from: '2026-01-01', to: '2026-06-10', cut: true }, { from: '2026-06-11', to: '2026-06-11', onceOff: true }], endDate: '2026-06-10' }, false],
];

/** Seed the shape on R6 000-a-week FQC-BIG; the 3804 rows' ids in order. */
async function seedShape(s: Shape, big: string): Promise<string[]> {
  const comp = String((await c.query(
    `INSERT INTO payroll_components (company_id, name, sars_source_code, component_type, is_active) VALUES ($1, 'Meals', '3804', 'earning', $2) RETURNING id`,
    [A.company, s.inactive !== true])).rows[0].id);
  const ids: string[] = [];
  for (const r of s.rows) {
    ids.push(String((await c.query(
      `INSERT INTO payroll_employee_components (employee_id, component_id, amount, effective_from, effective_to, is_recurring, supersede_inferred, superseded_at)
       VALUES ($1, $2, 100, $3::date, $4::date, $5, false, $6) RETURNING id`,
      [big, comp, r.from, r.to ?? null, r.onceOff !== true, r.cut ? '2026-06-01T00:00:00Z' : null])).rows[0].id));
  }
  if (s.endDate) await c.query('UPDATE payroll_employees SET end_date = $2::date WHERE id = $1', [big, s.endDate]);
  return ids;
}

describe('FW2: the guard judges the rows the run reads', () => {
  it.each(SHAPES)('%s', async (_name, shape, read) => {
    const got = await twoRunsInMonth(pool, A, async (cl) => { c = cl; }, async () => {
      const { big } = await seedWeekly(c, A);
      const ids = await seedShape(shape, big);
      const run = await weeklyRun(c, A, WEEK);
      const period = { year: 2026, month: 6, start: WEEK[0], end: WEEK[1] };
      const who = (await shareEmployeesOf(A.company, [big])).get(big)!;
      const components = await readRunComponents(who, A.company, period, WEEK[1]);
      const terms = await unsupportedTerms(A.company, [big], { from: WEEK[0], readDate: WEEK[1] });
      const calc = await calculatePayrollRun(run, A.company).then(() => 'ok', (e: unknown) => (e as Error).message);
      return {
        first: components.some((x) => x.assignmentId === ids[0]), any: components.some((x) => ids.includes(x.assignmentId ?? '')),
        named: terms.cash_benefit ?? null, calc, gross: calc === 'ok' ? (await line(c, run, big)).gross : null,
      };
    });
    expect(got.first).toBe(read);
    expect(got.named).toEqual(got.any ? ['FQC-BIG'] : null);
    if (got.any) expect(got.calc).toContain('employees FQC-BIG have a hand-entered fringe benefit');
    else expect([got.calc, got.gross]).toEqual(['ok', shape.endDate ? got.gross : 6000]);
  });

  it('a move to weekly pay counts a cut once-off a later run can still read, and not one on an inactive component', async () => {
    const got = await twoRunsInMonth(pool, A, async (cl) => { c = cl; }, async () => {
      const { big } = await seedWeekly(c, A);
      await c.query("UPDATE payroll_employees SET pay_frequency = 'monthly' WHERE id = $1", [big]);
      const move = () => setEmployeePayFrequency(A.company, big, 'weekly', { userId: A.user, channel: 'rest' as const }, true, '2026-06-08')
        .then(() => 'ok', (e: unknown) => (e as Error).message);
      await seedShape({ rows: [{ from: '2026-06-08', to: '2026-06-12', onceOff: true, cut: true }] }, big);
      const cut = await move();
      await c.query("UPDATE payroll_components SET is_active = false WHERE company_id = $1 AND sars_source_code = '3804'", [A.company]);
      return { cut, inactive: await move() };
    });
    expect(got.cut).toContain('a hand-entered fringe benefit (a 38xx code)');
    expect(got.inactive).toBe('ok');
  });
});
