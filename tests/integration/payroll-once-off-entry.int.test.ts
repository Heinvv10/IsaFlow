/**
 * Entering, changing and listing once-offs of a weekly or fortnightly employee: refused only when no run can still pay
 * it, and a once-off a run holds cannot be cancelled or moved off that run. Disposable DB only (rig -> assertDisposable).
 */
import { describe, expect, it } from 'vitest';
import inputs from '../../pages/api/payroll/runs/[id]/inputs';
import type { Route } from './brkr.helpers';
import { added, CALENDAR, cleanUpWorlds, ok, refused, world, type Frequency } from './payroll-once-off.helpers';

cleanUpWorlds();

describe.each(['weekly', 'fortnightly'] as Frequency[])('entering a once-off for a %s employee', (frequency) => {
  const { p, d1 } = CALENDAR[frequency];
  const [, P1, P2, P3, P4] = p;

  it('is refused when every run that could pay it is paid, writing nothing', async () => {
    const w = await world(`${frequency}-full`, frequency);
    // Every period that overlaps 3 to 31 March.
    let last = '';
    for (const start of frequency === 'weekly' ? [P1, P2, P3, P4, p[5]!] : [P1, P2, P3]) last = await w.paidRun(start);
    expect(refused(await w.add(d1))).toEqual([400,
      `Every ${frequency} run whose days overlap this once-off is already paid. Date it in an open pay period, or reopen the paid run first.`]);
    expect(await w.rowCount()).toBe(0);
    added(await w.add('2026-04-20'));
    // A reopened run is open again.
    await w.reopen(last);
    added(await w.add(d1));
  }, 180_000);

  it('is accepted while a later run can still pay it, and after its own period when that was skipped', async () => {
    const w = await world(`${frequency}-later`, frequency);
    await w.paidRun(P1);
    added(await w.add(d1));
    await w.paidRun(P2);
    expect(await w.paidBy()).toEqual([[P2, 500]]);
  }, 180_000);

  it('is refused for a date no run of the employee covers: before the start date, after the last day', async () => {
    const w = await world(`${frequency}-employment`, frequency);
    await w.setEmployee('start_date', '2026-04-15');
    expect(refused(await w.add(d1))).toEqual([400,
      'The employee starts on 15 Apr 2026, after the last run that could pay this once-off. Date it from the start date.']);
    await w.setEmployee('start_date', '2020-01-01');
    await w.setEmployee('end_date', d1);
    expect(refused(await w.add('2026-03-30'))).toEqual([400, 'The employee left on 3 Mar 2026: no run pays a once-off dated after that.']);
    expect(await w.rowCount()).toBe(0);
    added(await w.add('2026-03-04'));
    await w.paidRun(p[1]);
    expect(await w.paidBy()).toEqual([[p[1], 500]]);
  }, 180_000);

  it.each([['as stored now', false], ['as version 23 stored it', true]])(
    'once a later run holds it (%s), it cannot be cancelled or moved off that run', async (_label, old) => {
      const w = await world(`${frequency}-held-${old}`, frequency);
      const row = added(await w.add(d1));
      // Its own period is never run, so the run of the next one holds it.
      const run = await w.paidRun(P2);
      if (old) await w.asVersion23(run);
      const cancel = await w.change('DELETE', row, { effectiveTo: '2026-03-31', cancel: true });
      expect(refused(cancel)).toEqual([400, expect.stringContaining('already paid')]);
      const moved = await w.change('PATCH', row, { effectiveFrom: '2026-03-30', effectiveTo: '2026-03-31' });
      expect(refused(moved)).toEqual([400, expect.stringContaining('already paid')]);
      expect(await w.rowCount()).toBe(1);
    }, 180_000);

  it('entered after a run was paid, is not that run\'s: it can be re-dated and cancelled', async () => {
    const w = await world(`${frequency}-unheld`, frequency);
    await w.paidRun(P1);
    const row = added(await w.add(d1));
    ok(await w.change('PATCH', row, { effectiveFrom: '2026-03-04', effectiveTo: '2026-03-31' }));
    const cancelled = ok(await w.change('DELETE', row, { effectiveTo: '2026-03-31', cancel: true }));
    expect(cancelled.body.data!.cancelled).toEqual({ componentName: 'Bonus', amount: 500 });
    const audit = (await w.r.pool.query(
      "SELECT user_id, changes->'metadata'->>'kind' AS kind FROM audit_log WHERE company_id = $1 AND entity_id = $2 ORDER BY created_at DESC LIMIT 1",
      [w.r.company, row])).rows[0]!;
    expect([String(audit.user_id), audit.kind]).toEqual([w.r.admin, 'component_end']);
  }, 180_000);

  it('the grid of a later run does not list units an earlier run holds', async () => {
    const w = await world(`${frequency}-grid`, frequency);
    const travel = await w.component('Travel', '3702');
    await w.r.pool.query(
      `INSERT INTO payroll_employee_components (employee_id, component_id, amount, quantity, quantity_unit, effective_from, effective_to, is_recurring)
       VALUES ($1, $2, 48, 10, 'km', '2026-03-03', '2026-03-31', FALSE)`, [w.employee, travel]);
    const grid = async (start: string) => {
      const id = await w.draft(start);
      const res = ok(await w.r.call(inputs as Route, 'GET', `/api/payroll/runs/${id}/inputs`, id));
      const units = res.body.data!.inputs.units as { rows: unknown[]; conflicts: unknown[] };
      return units.rows.length + units.conflicts.length;
    };
    expect([await grid(P1), await grid(P2)]).toEqual([1, 0]);
  }, 180_000);
});
