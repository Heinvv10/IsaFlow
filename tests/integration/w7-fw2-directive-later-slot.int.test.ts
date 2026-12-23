/**
 * Wave 7 FW2: a run approved again that now covers a later slot of a directive already recorded for it. The record keeps the
 * day of the first approval (app_user may only add to payroll_run_directive_uses), so every guard also reads the day the run's
 * own line names now (payrollRunDirectiveUses.judgedOnSql). Every guarded step goes through the real routes, as app_user.
 *
 * Slot 10 is paid early (3 May), and the week of 11 to 17 May late (24 May, slot 13), so that week covers slots 11 and 12 too.
 * Slot 12 (17 May) is held by another open run when it is first approved, and is its own once that run is cancelled. R1 000 a
 * month is in force to 17 May (230.77 a slot), R2 500 from 18 May (576.92 a slot).
 */
import { describe, expect, it } from 'vitest';
import cancelRoute from '../../pages/api/payroll/runs/[id]/cancel';
import employeeRoute from '../../pages/api/payroll/employees/[id]';
import directiveRoute from '../../pages/api/accounting/tax-directives/[id]';
import type { Route } from './brkr.helpers';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { insertDirective } from './w5-dr.helpers';
import { create, fixture, ok, payWeek, said, type Fixture } from './w7-fw2-guard-period.helpers';

assertDisposable();

const change = (f: Fixture, id: string, body: Record<string, unknown>, user = f.r.admin) =>
  f.r.call(directiveRoute as Route, 'PATCH', `/api/accounting/tax-directives/${id}`, id, { body, user });
const recorded = async (f: Fixture, run: string) => (await f.r.pool.query(
  'SELECT directive_id AS id, judge_date::text AS day FROM payroll_run_directive_uses WHERE run_id = $1 AND employee_id = $2 ORDER BY judge_date', [run, f.employee])).rows;
const lineOf = async (f: Fixture, run: string) => (await f.r.pool.query(
  `SELECT paye::float8 AS paye, (SELECT v->'directive'->'units' FROM jsonb_array_elements(validation_results) v WHERE v->>'code' = 'PAYE_OUTSIDE_TABLES') AS units
     FROM payroll_run_lines WHERE run_id = $1 AND employee_id = $2`, [run, f.employee])).rows[0] as { paye: number; units: number[] } | undefined;

/** The Monday to Sunday week from `monday`, paid on `payDate`, calculated. */
async function weekPaid(f: Fixture, monday: string, payDate: string): Promise<string> {
  const run = await create(f.r, { frequency: 'weekly', periodStart: monday });
  await f.r.pool.query('UPDATE payroll_run_headers SET run_date = $2::date WHERE id = $1', [run, payDate]);
  ok(await f.r.api.calculate(run));
  return run;
}

/** Approved without slot 12, which another open run holds. */
async function approvedWithoutIt(label: string) {
  const f = await fixture(label, 'weekly', 6000);
  ok(await payWeek(f.r, { payWeekStartDow: 1, payWeekday: 7, fortnightAnchor: null }));
  const other = await f.r.employee(6000); // so the run still pays someone when the first employee leaves it
  await f.r.pool.query("UPDATE payroll_employees SET pay_frequency = 'weekly' WHERE id = $1", [other.employee]);
  const one = await insertDirective(f.r.pool, f.r.company, f.employee, { type: 'fixed_amount', amount: 1000, effective: '2026-03-01', expiry: '2026-05-17', number: 'FW2A' });
  const two = await insertDirective(f.r.pool, f.r.company, f.employee, { type: 'fixed_amount', amount: 2500, effective: '2026-05-18', number: 'FW2B' });
  ok(await f.r.api.approve(await weekPaid(f, '2026-05-04', '2026-05-03')));
  const holder = await weekPaid(f, '2026-05-18', '2026-05-17');
  expect(await lineOf(f, holder)).toEqual({ paye: 230.77, units: [12] });
  const run = await weekPaid(f, '2026-05-11', '2026-05-24');
  ok(await f.r.api.approve(run));
  expect(await lineOf(f, run)).toEqual({ paye: 807.69, units: [11, 13] });
  return { f, one, two, run, holder };
}

/** Then reopened, once the other run is cancelled, and recalculated with slot 12. */
async function recalculatedWithIt(label: string) {
  const made = await approvedWithoutIt(label);
  const { f, run, holder } = made;
  ok(await f.r.call(cancelRoute as Route, 'POST', `/api/payroll/runs/${holder}/cancel`, holder, { body: {} }));
  await reopened(f, run);
  ok(await f.r.api.calculate(run));
  expect(await lineOf(f, run)).toEqual({ paye: 1038.46, units: [11, 12, 13] });
  return made;
}

/** And approved again. */
async function approvedAgain(label: string) {
  const made = await recalculatedWithIt(label);
  const { f, one, two, run } = made;
  ok(await f.r.api.approve(run));
  expect(await recorded(f, run)).toEqual([{ id: one, day: '2026-05-10' }, { id: two, day: '2026-05-24' }]);
  return made;
}
async function reopened(f: Fixture, run: string) {
  ok(await f.r.api.reopen(run));
  ok(await f.r.api.reverse(String((await f.r.header(run)).journal_entry_id)));
}
const left = (f: Fixture, day: string) => f.r.pool.query('UPDATE payroll_employees SET end_date = $2::date WHERE id = $1', [f.employee, day]);

describe('FW2: a run approved again with a later slot of its first directive', () => {
  it('that directive may not end before the later pay day, may end on it, and may not be cancelled', async () => {
    const { f, one } = await approvedAgain('fw2-later-slot');
    for (const day of ['2026-05-10', '2026-05-16']) {
      const shortened = await change(f, one, { expiry_date: day });
      expect(shortened.statusCode, day).toBe(400);
      expect(said(shortened)).toContain('(paid 2026-05-24, for the pay day 2026-05-17)');
    }
    const cancelled = await change(f, one, { status: 'cancelled' });
    expect([cancelled.statusCode, said(cancelled)]).toEqual([409, expect.stringContaining('on or after 2026-05-17')]);
    ok(await change(f, one, { expiry_date: '2026-05-17' }));
    // The record is only ever added to: app_user cannot change it.
    expect((await f.r.pool.query("SELECT has_table_privilege('app_user', 'payroll_run_directive_uses', 'UPDATE') AS u")).rows).toEqual([{ u: false }]);
  }, 240_000);

  it('approved once, without that slot, the directive may still end on the day it was last applied for', async () => {
    const { f, one } = await approvedWithoutIt('fw2-later-slot-once');
    expect((await change(f, one, { expiry_date: '2026-05-09' })).statusCode).toBe(400);
    ok(await change(f, one, { expiry_date: '2026-05-10' }));
  }, 240_000);

  it('reopened and recalculated with that slot, not yet approved again: the directive may not end before it either', async () => {
    const { f, one } = await recalculatedWithIt('fw2-later-slot-open');
    expect((await change(f, one, { expiry_date: '2026-05-10' })).statusCode).toBe(400);
    ok(await change(f, one, { expiry_date: '2026-05-17' }));
  }, 240_000);

  it('is not recalculated without it once the directive no longer covers that day', async () => {
    const { f, one, run } = await approvedAgain('fw2-later-slot-recalc');
    await reopened(f, run);
    await f.r.pool.query("UPDATE tax_directives SET expiry_date = '2026-05-10' WHERE id = $1", [one]);
    const recalculated = await f.r.api.calculate(run);
    expect([recalculated.statusCode, said(recalculated)]).toEqual([409, expect.stringContaining('FW2A')]);
    expect((await lineOf(f, run))?.paye).toBe(1038.46);
  }, 240_000);

  it('an employee who left inside that week: the directive may not end at the leave date', async () => {
    const { f, one } = await approvedAgain('fw2-later-slot-inside');
    await left(f, '2026-05-12');
    expect((await change(f, one, { expiry_date: '2026-05-12' })).statusCode).toBe(400);
  }, 240_000);

  it('an employee who left before it: the directive may, the change names the run, and the leave date then stays before it', async () => {
    const { f, one, run } = await approvedAgain('fw2-later-slot-leaver');
    await left(f, '2026-05-10');
    ok(await change(f, one, { expiry_date: '2026-05-10' }));
    const exits = (await f.r.pool.query(
      "SELECT changes->'metadata'->>'runs' AS runs FROM audit_log WHERE entity_id = $1 AND changes->'metadata'->>'leaverExit' = 'true'", [one])).rows;
    expect(exits).toEqual([{ runs: expect.stringContaining('2026-05-11') }]);
    const moved = await f.r.call(employeeRoute as Route, 'PATCH', `/api/payroll/employees/${f.employee}`, f.employee, { body: { endDate: '2026-05-20' } });
    expect([moved.statusCode, said(moved)]).toEqual([409, expect.stringContaining('FW2A')]);
    await reopened(f, run);
    ok(await change(f, one, { expiry_date: '2026-05-17' }, f.r.approver)); // undone, by another approver, while the run is reopened
  }, 240_000);
});

describe('FW2: a leaver whose earlier directive ended by itself before the leave date', () => {
  it('is taken out of the week once the second directive is ended: the first does not hold them', async () => {
    const f = await fixture('fw2-later-slot-self', 'weekly', 6000);
    ok(await payWeek(f.r, { payWeekStartDow: 1, payWeekday: 7, fortnightAnchor: null }));
    const other = await f.r.employee(6000);
    await f.r.pool.query("UPDATE payroll_employees SET pay_frequency = 'weekly' WHERE id = $1", [other.employee]);
    const one = await insertDirective(f.r.pool, f.r.company, f.employee, { type: 'fixed_amount', amount: 1000, effective: '2026-03-01', expiry: '2026-05-09', number: 'FW2A' });
    const two = await insertDirective(f.r.pool, f.r.company, f.employee, { type: 'fixed_amount', amount: 2500, effective: '2026-05-10', number: 'FW2B' });
    // Paid on 2 May (slot 9), then the week of 11 to 17 May paid on 16 May: slot 10 (9 May) under the first, slot 11 under the second.
    ok(await f.r.api.approve(await weekPaid(f, '2026-05-04', '2026-05-02')));
    const run = await weekPaid(f, '2026-05-11', '2026-05-16');
    expect((await lineOf(f, run))?.units).toEqual([10, 11]);
    ok(await f.r.api.approve(run));
    expect(await recorded(f, run)).toEqual([{ id: one, day: '2026-05-09' }, { id: two, day: '2026-05-16' }]);
    await reopened(f, run);
    await left(f, '2026-05-10'); // a day after the first directive ended, and before the week
    const held = await f.r.api.calculate(run);
    expect([held.statusCode, said(held)]).toEqual([409, expect.stringContaining('FW2B')]);
    expect(said(held)).not.toContain('FW2A');
    ok(await change(f, two, { expiry_date: '2026-05-10' }));
    ok(await f.r.api.calculate(run));
    expect(await lineOf(f, run)).toBeUndefined();
  }, 240_000);
});

describe('FW2: a monthly run approved again', () => {
  it('keeps the pay date it was recorded for', async () => {
    const f = await fixture('fw2-later-slot-monthly', 'monthly', 20000);
    const one = await insertDirective(f.r.pool, f.r.company, f.employee, { type: 'fixed_amount', amount: 1000, effective: '2026-03-01', number: 'FW2M' });
    const run = await create(f.r, { month: 5, year: 2026 });
    ok(await f.r.api.calculate(run));
    ok(await f.r.api.approve(run));
    ok(await f.r.api.reopen(run));
    ok(await f.r.api.calculate(run));
    ok(await f.r.api.approve(run));
    expect(await recorded(f, run)).toEqual([{ id: one, day: '2026-05-31' }]);
    const shortened = await change(f, one, { expiry_date: '2026-05-30' });
    expect([shortened.statusCode, said(shortened)]).toEqual([400, expect.stringContaining('(paid 2026-05-31)')]);
    ok(await change(f, one, { expiry_date: '2026-05-31' }));
  }, 240_000);
});
