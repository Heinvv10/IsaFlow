/**
 * A pay package's once-off on an employee paid monthly: applied twice in a month it is paid once, at the amount that
 * stands, also when the employee turns weekly afterwards. Disposable DB only (rig).
 */
import { describe, expect, it } from 'vitest';
import payWeek from '../../pages/api/payroll/settings/pay-week';
import share from '../../pages/api/payroll/runs/[id]/recurring-share';
import type { Route } from './brkr.helpers';
import { cleanUpWorlds, ok, world } from './payroll-once-off.helpers';

cleanUpWorlds();

const month = async (w: Awaited<ReturnType<typeof world>>, m: number) => {
  const id = String((await w.r.api.createRun(m)).body.data!.id);
  await w.calculate(id);
  return id;
};

/** Acknowledges each share paid beside a once-off on the run, then approves it. */
const approveShared = async (w: Awaited<ReturnType<typeof world>>, id: string) => {
  const url = `/api/payroll/runs/${id}/recurring-share`;
  const pairs = ok(await w.r.call(share as Route, 'GET', url, id)).body.data!.pairs as Array<{ employeeId: string; pairKey: string }>;
  for (const { employeeId, pairKey } of pairs) ok(await w.r.call(share as Route, 'POST', url, id, { body: { employeeId, pairKey } }));
  await w.approve(id);
};

describe('a package once-off of a monthly employee', () => {
  it('applied again before the month is run is paid once, at the new amount', async () => {
    const w = await world('monthly-reapply', 'monthly');
    const { apply, reline } = await w.packaged();
    await apply('2026-03-03');
    await reline(150);
    await apply('2026-03-10');
    await w.approve(await month(w, 3));
    await w.approve(await month(w, 4));
    expect(await w.paidBy('Allowance')).toEqual([['2026-03-01', 150]]);
  }, 180_000);

  it('is refused once the month is approved, writing nothing', async () => {
    const w = await world('monthly-reapply-final', 'monthly');
    const { apply, reline } = await w.packaged();
    await apply('2026-03-03');
    await w.approve(await month(w, 3));
    const rows = async () => (await w.r.pool.query(
      'SELECT id, amount, effective_from::text, effective_to::text, superseded_at FROM payroll_employee_components WHERE employee_id = $1 ORDER BY id', [w.employee])).rows;
    const before = await rows();
    await reline(150);
    await expect(apply('2026-03-10')).rejects.toThrow('2026-03 is already paid');
    expect(await rows()).toEqual(before);
    await w.approve(await month(w, 4));
    expect(await w.paidBy('Allowance')).toEqual([['2026-03-01', 120]]);
  }, 180_000);

  /** Weeks of Wednesday to Tuesday, paid on the Tuesday: the week from 25 February is paid in March. */
  const weekFromFebruary = async (w: Awaited<ReturnType<typeof world>>) => {
    expect((await w.setFrequency('weekly')).statusCode).toBe(200);
    const id = await w.create('2026-02-25', 'weekly');
    await w.calculateAcross(id);
    await approveShared(w, id);
  };
  const wednesdayWeeks = async (w: Awaited<ReturnType<typeof world>>) => ok(await w.r.call(payWeek as Route, 'PUT', '/api/payroll/settings/pay-week',
    undefined, { body: { payWeekStartDow: 3, payWeekday: 2, fortnightAnchor: '2026-02-25' } }));

  it('paid by February is not paid again by a week of the same days', async () => {
    const w = await world('monthly-then-weekly', 'monthly');
    await wednesdayWeeks(w);
    const { apply } = await w.packaged();
    await apply('2026-02-03');
    await apply('2026-02-10');
    await w.approve(await month(w, 2));
    await weekFromFebruary(w);
    expect(await w.paidBy('Allowance')).toEqual([['2026-02-01', 120]]);
  }, 180_000);

  it('paid beside the recurring amount that replaced it is not paid again either', async () => {
    const w = await world('monthly-replaced-paid', 'monthly');
    await wednesdayWeeks(w);
    const { apply, reline } = await w.packaged();
    await apply('2026-02-03');
    await reline(700, true);
    await apply('2026-02-26');
    await approveShared(w, await month(w, 2));
    await weekFromFebruary(w);
    expect((await w.paidBy('Allowance')).filter(([, amount]) => amount === 120)).toEqual([['2026-02-01', 120]]);
  }, 180_000);
});
