/**
 * Wave 7 FW2, on real Postgres: a weekly or fortnightly IRP3(c) tax year totals twelve monthly amounts whatever its pay
 * days (coordinator ruling, review round 1). A line withholds C(min(k, P)) - C(min(p, P)): k its pay date's slot, p the
 * slot of the employee's latest earlier non-cancelled line under the same directive in the tax year, or k - 1 without
 * one. R2 500 a month is R30 000.00 a year. Every run is costed by calculatePayrollRun, in pay-date order:
 *  - the pay day moves at the year's end so a slot is skipped (weekly 52, fortnightly 26) or falls twice; both directions;
 *  - recalculating older runs, once later ones exist, leaves each line and the year as they were;
 *  - an earlier line counts only under the same directive, in the same tax year, on a run that is not cancelled, and of
 *    the same employee (two weekly employees with a directive each on the same runs).
 * Each case runs in its own transaction and rolls back (w6-fqb1.helpers twoRunsInMonth).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool, type PoolClient } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { dropTenants, seedTenant, twoRunsInMonth, type Tenant } from './w6-fqb1.helpers';
import { seedWeekly } from './w6-fqc.helpers';
import { insertDirective } from './w5-dr.helpers';
import { calculatePayrollRun } from '@/modules/accounting/services/payroll/payrollRunService';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 3 });
let A: Tenant;
let c: PoolClient;
beforeAll(async () => { A = await seedTenant(pool, 'W7 FW2 irp3c year'); });
afterAll(async () => { try { await dropTenants(pool, [A]); } finally { await pool.end(); } });

type Frequency = 'weekly' | 'fortnightly';
const DAY = 86_400_000;
const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
const plus = (day: string, n: number) => iso(Date.parse(`${day}T00:00:00Z`) + n * DAY);
const cents = (n: number) => Math.round(n * 100) / 100;

/** A regular run paid on `payDate`, for the days given (default: the period ending on it). */
async function run(frequency: Frequency, payDate: string, days?: [string, string]): Promise<string> {
  const [start, end] = days ?? [plus(payDate, frequency === 'weekly' ? -6 : -13), payDate];
  return String((await c.query(
    `INSERT INTO payroll_run_headers (company_id, period_month, period_year, status, pay_frequency, period_start, period_end, run_date)
     VALUES ($1, $2, $3, 'draft', $4, $5::date, $6::date, $7::date) RETURNING id`,
    [A.company, Number(payDate.slice(5, 7)), Number(payDate.slice(0, 4)), frequency, start, end, payDate])).rows[0].id);
}
const payeOf = async (id: string, employee: string) => Number((await c.query(
  'SELECT paye::float8 AS paye FROM payroll_run_lines WHERE run_id = $1 AND employee_id = $2', [id, employee])).rows[0].paye);
const directive = (employee: string, amount: number, effective: string, expiry: string | null) => insertDirective(
  c as unknown as Pool, A.company, employee, { type: 'fixed_amount', amount, effective, expiry });

/** Pay days `count` from `first`, then one more run for `last`'s days: the year the reviewer totalled. */
interface Year { frequency: Frequency; first: string; count: number; last: { payDate: string; days: [string, string] } }
const YEARS: Array<[string, Year]> = [
  ['weekly, slot 52 skipped (51 Mondays, then Sunday 28 February)',
    { frequency: 'weekly', first: '2026-03-02', count: 51, last: { payDate: '2027-02-28', days: ['2027-02-22', '2027-02-28'] } }],
  ['weekly, slot 52 twice (52 Sundays, then Monday 22 February)',
    { frequency: 'weekly', first: '2026-03-01', count: 52, last: { payDate: '2027-02-22', days: ['2027-02-22', '2027-02-28'] } }],
  ['fortnightly, slot 26 skipped (25 Saturdays, then Sunday 28 February)',
    { frequency: 'fortnightly', first: '2026-03-14', count: 25, last: { payDate: '2027-02-28', days: ['2027-02-15', '2027-02-28'] } }],
  ['fortnightly, slot 26 twice (26 Sundays, then Monday 15 February)',
    { frequency: 'fortnightly', first: '2026-03-01', count: 26, last: { payDate: '2027-02-15', days: ['2027-02-15', '2027-02-28'] } }],
];

describe('FW2: an IRP3(c) tax year on weekly and fortnightly runs', () => {
  it.each(YEARS)('%s: R30 000.00, and recalculating older runs changes nothing', async (_name, y) => {
    const got = await twoRunsInMonth(pool, A, async (cl) => { c = cl; }, async () => {
      const { big } = await seedWeekly(c, A);
      await c.query('UPDATE payroll_employees SET pay_frequency = $2 WHERE id = $1', [big, y.frequency]);
      await directive(big, 2500, '2026-03-01', null);
      const step = y.frequency === 'weekly' ? 7 : 14;
      const runs: string[] = [];
      for (let i = 0; i < y.count; i += 1) runs.push(await run(y.frequency, plus(y.first, i * step)));
      runs.push(await run(y.frequency, y.last.payDate, y.last.days));
      for (const id of runs) await calculatePayrollRun(id, A.company);
      const lines = async () => Promise.all(runs.map((id) => payeOf(id, big)));
      const first = await lines();
      for (const i of [0, 9, y.count - 1]) await calculatePayrollRun(runs[i]!, A.company);
      return { first, again: await lines() };
    });
    expect(cents(got.first.reduce((a, b) => a + b, 0))).toBe(30000);
    expect(got.again).toEqual(got.first);
  }, 300_000);

  it('an earlier line counts only for its own employee and directive, in its own tax year, on a run not cancelled', async () => {
    const got = await twoRunsInMonth(pool, A, async (cl) => { c = cl; }, async () => {
      const { big, young } = await seedWeekly(c, A);
      // The last week of 2025/26 under its own directive; then D1 to 30 June and D2 from 1 July.
      await directive(big, 2500, '2025-03-01', '2026-02-28');
      await directive(big, 2500, '2026-03-01', '2026-06-30');
      await directive(big, 5000, '2026-07-01', null);
      const at = async (payDate: string) => { const id = await run('weekly', payDate); await calculatePayrollRun(id, A.company); return id; };
      const lastYear = await at('2026-02-20');
      const march = await at('2026-03-13');
      // Paid 26 June (slot 17) after 5 June (slot 14): slots 15, 16 and 17.
      const june5 = await at('2026-06-05');
      await directive(young, 1000, '2026-06-06', null);
      const june12 = await at('2026-06-12');
      const cancelledJune12 = await payeOf(june12, big);
      await c.query("UPDATE payroll_run_headers SET status = 'cancelled' WHERE id = $1", [june12]);
      const june26 = await at('2026-06-26');
      // The first line under D2, paid 17 July (slot 20): its own slot alone.
      const july17 = await at('2026-07-17');
      // Slot 21 skipped for both employees: each catches up from its own last line, under its own directive.
      const july31 = await at('2026-07-31');
      return {
        lastYear: await payeOf(lastYear, big), march: await payeOf(march, big), june5: await payeOf(june5, big), cancelledJune12,
        june26: await payeOf(june26, big), july17: await payeOf(july17, big), youngJune26: await payeOf(june26, young),
        july31: [await payeOf(july31, big), await payeOf(july31, young)],
      };
    });
    // C(x) = round2(30 000 x / 52). March, paid 13 March: slot 2, no earlier line this tax year: C(2) - C(1).
    expect(got.march).toBe(576.93);
    expect(got.lastYear).toBeGreaterThan(0);
    // 5 June, slot 14, after slot 2: C(14) - C(2) = 8 076.92 - 1 153.85 = 6 923.07, capped at R6 000 less R60 UIF.
    expect(got.june5).toBe(5940);
    expect(got.cancelledJune12).toBe(576.93); // C(15) - C(14) = 8 653.85 - 8 076.92
    expect(got.june26).toBe(1730.77); // C(17) - C(14) = 9 807.69 - 8 076.92: the cancelled 12 June run does not count
    expect(got.july17).toBe(1153.84); // R5 000 a month: C(20) - C(19) = 23 076.92 - 21 923.08
    // R1 000 a month, first line on 12 June cancelled: 26 June is the first that counts. C(17) - C(16) = 3 923.08 - 3 692.31.
    expect(got.youngJune26).toBe(230.77);
    // C(22) - C(20): 25 384.62 - 23 076.92 at R5 000 a month; 5 076.92 - 4 615.38 at R1 000.
    expect(got.july31).toEqual([2307.7, 461.54]);
  }, 120_000);
});
