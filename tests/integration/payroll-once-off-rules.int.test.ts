/**
 * The first open run whose days overlap a once-off's window pays it; what no run pays is listed on the run; a pay
 * package, a frequency change and a draft of an earlier month never pay one twice. Disposable DB only (rig).
 */
import { describe, expect, it, vi } from 'vitest';
import { log } from '@/lib/logger';
import { onceOffHeldElsewhereRefusal } from '@/modules/accounting/services/payroll/payrollOnceOffGate';
import { added, CALENDAR, cleanUpWorlds, refused, world, type Frequency } from './payroll-once-off.helpers';

cleanUpWorlds();

const NOT_PAID = 'Not paid by any run: give it a date in an open pay period.';
const LEFT = 'Not paid by any run: Brk BRK-1 has left, so a later run leaves them out. Contact support before you pay them outside a pay run.';

describe.each(['weekly', 'fortnightly'] as Frequency[])('once-off rules of a %s employee', (frequency) => {
  const { p, d0, d1, d2 } = CALENDAR[frequency];
  const [P0, P1, P2, P3] = p;
  const weekly = frequency === 'weekly';
  /** The period before the one of 30 March, that one, and the one after it. */
  const [skipped, next, after] = weekly ? [p[4]!, p[5]!, p[6]!] : [p[2]!, p[3]!, p[4]!];

  it('pays in the next run when its own period is never run and the window runs into it', async () => {
    const w = await world(`${frequency}-overlap`, frequency);
    added(await w.add('2026-03-24'));
    const run = await w.paidRun(next);
    expect(await w.paidBy()).toEqual([[next, 500]]);
    expect((await w.warned(run)).lines).toEqual([]);
    // Once a run holds it, a later one does not list it either.
    expect(await w.warned(await w.draft(after))).toEqual({ lines: [], approval: '' });
  }, 180_000);

  it('is listed, not paid, and does not block, when both runs that overlap it are never run', async () => {
    const w = await world(`${frequency}-unpaid`, frequency);
    added(await w.add('2026-03-24'));
    const run = await w.draft(after);
    const said = await w.warned(run);
    expect(said.lines).toEqual([expect.stringMatching(/Bonus, R.500.00, dated 24 Mar 2026\. Not paid by any run/)]);
    expect(said.approval.startsWith(NOT_PAID)).toBe(true);
    expect([skipped < next, await w.onLine(run)]).toEqual([true, []]);
    const logged = vi.spyOn(log, 'warn');
    await w.approve(run);
    const advisories = logged.mock.calls.filter(([message]) => message === 'Payroll journal advisory');
    logged.mockRestore();
    // Who and how much are for the approval response only, never the log.
    expect(advisories.map(([, data]) => data)).toContainEqual({ runId: run, code: 'once_off_not_paid' });
    expect(advisories.every(([, data]) => Object.keys(data as object).sort().join() === 'code,runId')).toBe(true);
  }, 180_000);

  it('held by a reopened run whose journal is posted, is not listed by the next, and is paid once', async () => {
    const w = await world(`${frequency}-reopened-held`, frequency);
    added(await w.add(d1));
    const first = await w.paidRun(P1);
    await w.reopen(first);
    const later = await w.draft(P2);
    expect([await w.onLine(later), await w.warned(later)]).toEqual([[], { lines: [], approval: '' }]);
    await w.calculate(first);
    await w.approve(first);
    await w.calculate(later);
    await w.approve(later);
    expect(await w.paidBy()).toEqual([[P1, 500]]);
  }, 180_000);

  it('with a short end date in a period that is never run, is listed', async () => {
    const w = await world(`${frequency}-short`, frequency);
    const row = added(await w.add(d1));
    expect((await w.change('PATCH', row, { effectiveFrom: d1, effectiveTo: d1 })).statusCode).toBe(200);
    const run = await w.paidRun(P2);
    expect([await w.paidBy(), (await w.warned(run)).lines.length]).toEqual([[], 1]);
  }, 180_000);

  it('dated after a leaver\'s last day is listed on the leaver\'s last run and on later ones', async () => {
    const w = await world(`${frequency}-left`, frequency);
    await w.colleague();
    added(await w.add('2026-03-17'));
    await w.setEmployee('end_date', '2026-03-06');
    const last = await w.paidRun(P1);
    const said = await w.warned(last);
    expect([said.approval.startsWith(LEFT), said.approval.includes('dated 17 Mar 2026'), said.approval.includes(NOT_PAID)]).toEqual([true, true, false]);
    const later = await w.paidRun(P3);
    expect((await w.warned(later)).lines).toEqual([expect.stringContaining(`dated 17 Mar 2026. ${LEFT}`)]);
    expect(await w.paidBy()).toEqual([]);
  }, 180_000);

  it('accepts an entry whose own period is open although a later one is paid', async () => {
    const w = await world(`${frequency}-later-final`, frequency);
    await w.paidRun(after);
    added(await w.add('2026-03-24'));
    await w.paidRun(skipped);
    expect(await w.paidBy()).toEqual([[skipped, 500]]);
  }, 180_000);

  it('a draft of an earlier payroll month does not keep one dated in March', async () => {
    const w = await world(`${frequency}-feb-draft`, frequency);
    added(await w.add(d0));
    const february = await w.draft(P0);
    const march = await w.draft(P1);
    expect([await w.onLine(february), await w.onLine(march)]).toEqual([[500], [500]]);
  }, 180_000);

  it('refuses a package applied again in the month, whatever is run', async () => {
    const w = await world(`${frequency}-package`, frequency);
    const { extra, apply } = await w.packaged();
    await apply(d1);
    await expect(apply(d2)).rejects.toThrow('already on this employee for that month');
    await w.paidRun(P1);
    await w.paidRun(P2);
    expect([await w.paidBy('Allowance'), await w.rowCount(), typeof extra]).toEqual([[[P1, 120]], 1, 'string']);
    await apply('2026-04-02');
  }, 180_000);

  it('applies a package again once the first once-off is cancelled', async () => {
    const w = await world(`${frequency}-package-cancel`, frequency);
    const { apply } = await w.packaged();
    await apply(d1);
    const row = String((await w.r.pool.query('SELECT id FROM payroll_employee_components WHERE employee_id = $1 AND is_recurring = FALSE', [w.employee])).rows[0]!.id);
    expect((await w.change('DELETE', row, { effectiveTo: '2026-03-31', cancel: true })).statusCode).toBe(200);
    await apply(d2);
    await w.paidRun(P1);
    await w.paidRun(P2);
    expect(await w.paidBy('Allowance')).toEqual([[P2, 120]]);
  }, 180_000);

  it('does not let a package from 1 March cut what the February payroll run paid', async () => {
    const w = await world(`${frequency}-package-feb`, frequency);
    const { apply } = await w.packaged();
    await apply(d0);
    await w.paidRun(P0);
    await expect(apply(d0)).rejects.toThrow('already paid');
    await w.paidRun(P1);
    expect(await w.paidBy('Allowance')).toEqual([[P0, 120]]);
  }, 180_000);

  const march = async (w: Awaited<ReturnType<typeof world>>) => {
    const id = String((await w.r.api.createRun(3)).body.data!.id);
    await w.calculateAcross(id);
    return id;
  };

  it('paid by the February run is not paid again when the employee turns monthly', async () => {
    const w = await world(`${frequency}-monthly`, frequency);
    added(await w.add(d0));
    await w.paidRun(P0);
    expect((await w.setFrequency('monthly')).statusCode).toBe(200);
    const id = await march(w);
    await w.approve(id);
    expect(await w.paidBy()).toEqual([[P0, 500]]);
  }, 180_000);

  it('approval backstop, in a state no route reaches: refuses a monthly line carrying what a weekly or fortnightly run paid', async () => {
    const w = await world(`${frequency}-monthly-stale`, frequency);
    added(await w.add(d0));
    const february = await w.paidRun(P0);
    expect((await w.setFrequency('monthly')).statusCode).toBe(200);
    // The routes refuse the monthly run while that run stands, so the line is written with it set aside.
    const setStatus = (status: string) => w.r.pool.query('UPDATE payroll_run_headers SET status = $2 WHERE id = $1', [february, status]);
    await setStatus('cancelled');
    const id = await march(w);
    expect(await w.onLine(id)).toEqual([500]);
    await setStatus('approved');
    expect(await onceOffHeldElsewhereRefusal(w.r.company, id)).toMatchObject({ code: 'once_off_on_another_run' });
    expect((await w.r.api.approve(id)).statusCode).toBe(400);
  }, 180_000);

  it('a package re-applied after the change to monthly does not cut what the weekly run paid', async () => {
    const w = await world(`${frequency}-monthly-package`, frequency);
    const { apply } = await w.packaged();
    await apply(d0);
    await w.paidRun(P0);
    expect((await w.setFrequency('monthly')).statusCode).toBe(200);
    await expect(apply(d0)).rejects.toThrow('already paid');
    expect(await w.rowCount()).toBe(1);
  }, 180_000);
});
