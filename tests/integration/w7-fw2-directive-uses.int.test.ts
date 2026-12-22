/**
 * Wave 7 FW2 (review round 3): every directive a weekly line withheld for is recorded at approval, not the pay date's own alone
 * (payrollRunDirectiveUses). Through the real routes: February's monthly run, then the week of 2 to 8 March paid on Sunday
 * 8 March, which covers slot 1 (its pay day 1 March, under the first directive) and slot 2 (under the one that replaced it).
 *  - the first directive may not end before 1 March, may end on it, and may not be cancelled;
 *  - the week reopened, recalculated and approved again withholds the same; also when the replacement is for the same amount;
 *  - an employee who left before that week can still be taken out of it;
 *  - the year's certificate names both directives.
 * Then on calculatePayrollRun: a reopened run whose earlier slot is no longer its own, or is held by another run (withheld once
 * over both, and back on the run once the other is cancelled), and a directive replaced after calculation.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { sql } from '@/lib/neon';
import { listRegularDirectiveNumbers } from '@/modules/accounting/services/payroll/easyFileRegularDirectives';
import { recordRegularDirectiveUses } from '@/modules/accounting/services/payroll/payrollRunDirectiveUses';
import { regularDirectiveRefusal } from '@/modules/accounting/services/payroll/payrollRunRegularDirective';
import directiveRoute from '../../pages/api/accounting/tax-directives/[id]';
import type { Route } from './brkr.helpers';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { insertDirective } from './w5-dr.helpers';
import { dropTenants, seedTenant, type Tenant } from './w6-fqb1.helpers';
import { acknowledge, create, february, fixture, move, ok, payWeek, said, type Fixture } from './w7-fw2-guard-period.helpers';
import { cents, expectOnce, irp3cRig } from './w7-fw2-irp3c.helpers';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 3 });
let A: Tenant;
beforeAll(async () => { A = await seedTenant(pool, 'W7 FW2 directive uses'); });
afterAll(async () => { try { await dropTenants(pool, [A]); } finally { await pool.end(); } });

const change = (f: Fixture, id: string, body: Record<string, unknown>) =>
  f.r.call(directiveRoute as Route, 'PATCH', `/api/accounting/tax-directives/${id}`, id, { body });
const usesOf = async (f: Fixture, run: string) => (await f.r.pool.query(
  'SELECT directive_id AS id, judge_date::text AS day FROM payroll_run_directive_uses WHERE run_id = $1 AND employee_id = $2 ORDER BY judge_date', [run, f.employee])).rows;
const payeOf = async (f: Fixture, run: string) => (await f.r.pool.query(
  'SELECT paye::float8 AS paye FROM payroll_run_lines WHERE run_id = $1 AND employee_id = $2', [run, f.employee])).rows[0]?.paye as number | undefined;

/** The week of 2 to 8 March approved, `first` a month in force to 1 March and R2 500 from 2 March. */
async function twoDirectives(label: string, first: number) {
  const f = await fixture(label, 'monthly', 20000);
  ok(await payWeek(f.r, { payWeekStartDow: 1, payWeekday: 7, fortnightAnchor: null }));
  const one = await insertDirective(f.r.pool, f.r.company, f.employee, { type: 'fixed_amount', amount: first, effective: '2026-02-01', expiry: '2026-03-01', number: 'FW2A' });
  const two = await insertDirective(f.r.pool, f.r.company, f.employee, { type: 'fixed_amount', amount: 2500, effective: '2026-03-02', number: 'FW2B' });
  await february(f);
  ok(await move(f, '2026-03-01'));
  const other = await f.r.employee(6000); // so the run still pays someone when the first employee leaves it
  await f.r.pool.query("UPDATE payroll_employees SET pay_frequency = 'weekly' WHERE id = $1", [other.employee]);
  const run = await create(f.r, { frequency: 'weekly', periodStart: '2026-03-02' });
  ok(await acknowledge(f, run)); // 1 March is on neither run
  ok(await f.r.api.calculate(run));
  ok(await f.r.api.approve(run));
  return { f, one, two, run };
}

describe.each([['another amount', 1000, 807.7], ['the same amount', 2500, 1153.85]])('FW2: a directive replaced at %s, its last slot withheld by the next week', (label, first, paye) => {
  it('is recorded for that slot: it may not end before it or be cancelled, and the week reopened withholds the same', async () => {
    const { f, one, two, run } = await twoDirectives(`fw2-uses-${first}`, first);
    expect(await payeOf(f, run)).toBe(paye); // C(1) at the first amount and C(2) - C(1) at R2 500
    expect(await usesOf(f, run)).toEqual([{ id: one, day: '2026-03-01' }, { id: two, day: '2026-03-08' }]);

    const shortened = await change(f, one, { expiry_date: '2026-02-28' });
    expect(shortened.statusCode, label).toBe(400);
    expect(said(shortened)).toContain('(paid 2026-03-08, for the pay day 2026-03-01)');
    ok(await change(f, one, { expiry_date: '2026-03-01' })); // where it ends already
    expect((await change(f, one, { status: 'cancelled' })).statusCode).toBe(409);
    expect((await change(f, two, { expiry_date: '2026-03-07' })).statusCode).toBe(400);

    ok(await f.r.api.reopen(run));
    ok(await f.r.api.calculate(run));
    expect(await payeOf(f, run)).toBe(paye);
    ok(await f.r.api.approve(run));
    expect(await usesOf(f, run)).toHaveLength(2);
    const numbers = await listRegularDirectiveNumbers(f.r.company, { start: '2026-03-01', end: '2027-02-28' });
    expect(numbers.get(f.employee)).toEqual(['FW2A', 'FW2B']);
  }, 240_000);
});

describe('FW2: an employee who left before a week withheld under two directives', () => {
  it('is taken out of it once the second is ended: the first, which ended by itself, does not hold them', async () => {
    const { f, two, run } = await twoDirectives('fw2-uses-leaver', 1000);
    ok(await f.r.api.reopen(run));
    await f.r.pool.query("UPDATE payroll_employees SET end_date = '2026-02-28' WHERE id = $1", [f.employee]);
    const held = await f.r.api.calculate(run);
    expect([held.statusCode, said(held)]).toEqual([409, expect.stringContaining('FW2B')]);
    expect(said(held)).not.toContain('FW2A');
    ok(await change(f, two, { expiry_date: '2026-03-02' }));
    ok(await f.r.api.calculate(run));
    expect(await payeOf(f, run)).toBeUndefined();
  }, 240_000);
});

describe('FW2: a slot of an earlier directive, on calculatePayrollRun', () => {
  const { inCase, run: runFor, week, calc, directive, lineOf, dropLine, total, db } = irp3cRig(pool, () => A);
  /** Slot 11 paid, then a pay day in slot 13: slot 12 (17 May) under the first directive, slot 13 under the second. */
  const moved = async (big: string) => {
    const old = await directive(big, 1000, '2026-03-01', '2026-05-17');
    await directive(big, 2500, '2026-05-18');
    const before = await calc(await week('2026-05-10'));
    const run = await calc(await week('2026-05-17', '2026-05-24'));
    expect((await lineOf(run, big)).units).toEqual([12, 13]);
    return { old, before, run };
  };

  it('a reopened run that no longer covers the slot is recalculated; not once that directive no longer covers its day', async () => {
    await inCase(async ({ big }) => {
      const { old, before, run } = await moved(big);
      await recordRegularDirectiveUses(sql as never, A.company, run);
      await dropLine(before, big); // the week before corrected: the employee was not paid in it
      await calc(run);
      expect((await lineOf(run, big)).units).toEqual([13]);
      await db().query("UPDATE tax_directives SET expiry_date = '2026-05-16' WHERE id = $1", [old]);
      await expect(calc(run)).rejects.toMatchObject({ code: 'PAYROLL_RUN_DIRECTIVE_USE' });
    });
  }, 120_000);

  it('a reopened run gives the slot up to another run that holds it: withheld once over both, and back when that run is cancelled', async () => {
    await inCase(async ({ big }) => {
      const { run } = await moved(big);
      const both = cents(230.77 + 576.92); // slot 12 at R1 000 a month, slot 13 at R2 500
      expect((await lineOf(run, big)).paye).toBe(both);
      await recordRegularDirectiveUses(sql as never, A.company, run);
      // Reopened and corrected without the employee; the week after, paid early on 17 May, is calculated meanwhile: slot 12 is its own.
      await dropLine(run, big);
      const other = await calc(await runFor('weekly', '2026-05-17', ['2026-05-18', '2026-05-24']));
      expect(await lineOf(other, big)).toEqual({ paye: 230.77, units: [12] });
      await calc(run); // the employee is back on it: accepted, though it no longer withholds under the first directive
      expect(await lineOf(run, big)).toEqual({ paye: 576.92, units: [13] });
      expectOnce([await lineOf(run, big), await lineOf(other, big)]);
      expect(await total([run, other], big)).toBe(both);
      for (const id of [run, other]) expect(await regularDirectiveRefusal(A.company, id)).toBeNull();

      await db().query("UPDATE payroll_run_headers SET status = 'cancelled' WHERE id = $1", [other]);
      expect((await regularDirectiveRefusal(A.company, run))?.code).toBe('recalculate_required'); // so the slot cannot be missed
      await calc(run);
      expect(await lineOf(run, big)).toEqual({ paye: both, units: [12, 13] });
      expect(await regularDirectiveRefusal(A.company, run)).toBeNull();
    });
  }, 120_000);

  it('approval refuses a line whose earlier slot now falls under another directive for the same amount', async () => {
    await inCase(async ({ big }) => {
      const { old, run } = await moved(big);
      expect(await regularDirectiveRefusal(A.company, run)).toBeNull();
      await db().query("UPDATE tax_directives SET status = 'cancelled' WHERE id = $1", [old]);
      await directive(big, 1000, '2026-03-01', '2026-05-17');
      const refusal = await regularDirectiveRefusal(A.company, run);
      expect(refusal?.code).toBe('recalculate_required');
      expect(refusal?.detail).toContain('under another directive');
      await calc(run);
      expect(await regularDirectiveRefusal(A.company, run)).toBeNull();
    });
  }, 120_000);
});
