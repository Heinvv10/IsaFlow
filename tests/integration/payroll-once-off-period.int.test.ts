/**
 * A once-off on a weekly or fortnightly employee is paid exactly once: by the first run that reads it and is still
 * open. Each case asserts over ALL approved runs. Disposable DB only (rig -> assertDisposable).
 */
import { describe, expect, it } from 'vitest';
import { applyPackageToEmployee } from '@/modules/accounting/services/payroll/payPackageService';
import { added, CALENDAR, cleanUpWorlds, refused, world, type Frequency } from './payroll-once-off.helpers';

cleanUpWorlds();

describe.each(['weekly', 'fortnightly'] as Frequency[])('a once-off on a %s employee is paid exactly once', (frequency) => {
  const { p, d0, d1, d2 } = CALENDAR[frequency];
  const [P0, P1, P2, P3] = p;

  it('entered before its first run: earning, deduction and package once-off', async () => {
    const w = await world(`${frequency}-before`, frequency);
    const deduction = await w.component('Uniform', '4497', 'deduction');
    const extra = await w.component('Allowance', '3713');
    added(await w.add(d1));
    added(await w.add(d1, deduction, 40));
    const pkg = String((await w.r.pool.query("INSERT INTO pay_packages (company_id, code, name) VALUES ($1, 'P1', 'Package') RETURNING id", [w.r.company])).rows[0]!.id);
    await w.r.pool.query('INSERT INTO pay_package_components (package_id, component_id, amount, is_recurring) VALUES ($1, $2, 120, false)', [pkg, extra]);
    await applyPackageToEmployee(w.r.company, pkg, w.employee, d1, w.r.admin);
    for (const start of [P0, P1, P2]) await w.paidRun(start);
    expect([await w.paidBy(), await w.paidBy('Uniform'), await w.paidBy('Allowance')]).toEqual([[[P1, 500]], [[P1, 40]], [[P1, 120]]]);
  }, 180_000);

  it('entered after its own run is final: the next run pays it', async () => {
    const w = await world(`${frequency}-after`, frequency);
    await w.paidRun(P1);
    added(await w.add(d1));
    await w.paidRun(P2);
    await w.paidRun(P3);
    expect(await w.paidBy()).toEqual([[P2, 500]]);
  }, 180_000);

  it('dated on the Sunday that ends a final run', async () => {
    const w = await world(`${frequency}-sunday`, frequency);
    await w.paidRun(P0);
    added(await w.add(d0));
    await w.paidRun(P1);
    await w.paidRun(P2);
    expect(await w.paidBy()).toEqual([[P1, 500]]);
  }, 180_000);

  it('whose own period is never run: the next one pays it', async () => {
    const w = await world(`${frequency}-skipped`, frequency);
    added(await w.add(d1));
    await w.paidRun(P0);
    await w.paidRun(P2);
    expect(await w.paidBy()).toEqual([[P2, 500]]);
  }, 180_000);

  it('held by a later run that version 23 stored: the earlier run calculated after it leaves it', async () => {
    const w = await world(`${frequency}-v23`, frequency);
    added(await w.add(d0));
    await w.asVersion23(await w.paidRun(P1));
    await w.paidRun(P0);
    expect(await w.paidBy()).toEqual([[P1, 500]]);
  }, 180_000);

  it('stays with a reopened run while its journal is posted, and is free once that is reversed', async () => {
    const w = await world(`${frequency}-reopen`, frequency);
    added(await w.add(d1));
    const first = await w.paidRun(P1);
    const journal = await w.journalOf(first);
    await w.reopen(first);
    const next = await w.draft(P2);
    expect(await w.onLine(next)).toEqual([]);
    await w.reverse(journal);
    await w.calculate(next);
    expect(await w.onLine(next)).toEqual([500]);
  }, 180_000);

  it('moves to the next run when its run is reopened and reversed', async () => {
    // The February run and the March run: within one month the earlier run must be approved again first.
    const w = await world(`${frequency}-reversed`, frequency);
    added(await w.add(d0));
    const first = await w.paidRun(P0);
    const journal = await w.journalOf(first);
    await w.reopen(first);
    await w.reverse(journal);
    await w.paidRun(P1);
    await w.calculate(first);
    await w.approve(first);
    expect(await w.paidBy()).toEqual([[P1, 500]]);
  }, 180_000);

  it.each([['within the rate', 30], ['above the rate', 80]])(
    'of km %s, held by a run version 23 stored, is not taken again', async (_label, amount) => {
      const w = await world(`${frequency}-km-${amount}`, frequency);
      const travel = await w.component('Travel', '3702');
      await w.r.pool.query(
        `INSERT INTO payroll_employee_components (employee_id, component_id, amount, quantity, quantity_unit, effective_from, effective_to, is_recurring)
         VALUES ($1, $2, $3, 10, 'km', $4, '2026-03-31', FALSE)`, [w.employee, travel, amount, d0]);
      await w.asVersion23(await w.paidRun(P1));
      const earlier = await w.draft(P0);
      expect((await w.r.pool.query(
        `SELECT 1 FROM payroll_run_lines l, jsonb_array_elements(l.component_breakdown) item WHERE l.run_id = $1 AND item->>'componentId' = $2`,
        [earlier, travel])).rows).toEqual([]);
    }, 180_000);

  it('is not held by an approved run whose journal is reversed', async () => {
    const w = await world(`${frequency}-journal`, frequency);
    added(await w.add(d0));
    const first = await w.paidRun(P0);
    const journal = await w.journalOf(first);
    await w.reopen(first);
    await w.reverse(journal);
    // The app refuses to reverse an approved run's journal; a row left in that state still holds nothing.
    await w.r.pool.query("UPDATE payroll_run_headers SET status = 'approved' WHERE id = $1", [first]);
    expect(await w.onLine(await w.paidRun(P1))).toEqual([500]);
  }, 180_000);

  it('of a leaver is paid by the last run', async () => {
    const w = await world(`${frequency}-leaver`, frequency);
    await w.setEmployee('end_date', d2);
    await w.paidRun(P1);
    added(await w.add(d1));
    await w.paidRun(P2);
    expect(await w.paidBy()).toEqual([[P2, 500]]);
  }, 180_000);

  it('on two drafts side by side is approved once', async () => {
    const w = await world(`${frequency}-drafts`, frequency);
    added(await w.add(d0));
    // The later run first, so both take it; the earlier one is paid in February and can still be approved after it.
    const later = await w.draft(P1);
    const earlier = await w.draft(P0);
    expect([await w.onLine(later), await w.onLine(earlier)]).toEqual([[500], [500]]);
    await w.approve(later);
    expect(refused(await w.r.api.approve(earlier))).toEqual([400, expect.stringContaining('already paid by the run for')]);
    await w.calculate(earlier);
    await w.approve(earlier);
    expect(await w.paidBy()).toEqual([[P1, 500]]);
  }, 180_000);

  it('on an earlier draft is not taken by a later one', async () => {
    const w = await world(`${frequency}-draft-order`, frequency);
    added(await w.add(d1));
    const first = await w.draft(P1);
    const second = await w.draft(P2);
    expect([await w.onLine(first), await w.onLine(second)]).toEqual([[500], []]);
    await w.approve(first);
    await w.calculate(second);
    await w.approve(second);
    expect(await w.paidBy()).toEqual([[P1, 500]]);
  }, 180_000);

  it('entered while the employee was monthly, before a switch', async () => {
    const w = await world(`${frequency}-switch`, 'monthly');
    if (frequency === 'fortnightly') await w.setFortnight();
    added(await w.add(d1));
    expect((await w.setFrequency(frequency)).statusCode).toBe(200);
    for (const start of [P1, P2]) {
      const id = await w.create(start, frequency);
      await w.calculate(id);
      await w.approve(id);
    }
    expect(await w.paidBy()).toEqual([[P1, 500]]);
    expect(refused(await w.setFrequency('monthly'))[0]).toBe(409);
  }, 180_000);
});

describe('a monthly employee', () => {
  it('is paid a once-off by the month of its date, as before', async () => {
    const w = await world('monthly', 'monthly');
    added(await w.add('2026-03-03'));
    for (const month of [3, 4]) {
      const made = await w.r.api.createRun(month);
      const id = String(made.body.data!.id);
      await w.calculate(id);
      await w.approve(id);
    }
    expect(await w.paidBy()).toEqual([['2026-03-01', 500]]);
  }, 180_000);
});
