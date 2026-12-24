/**
 * A monthly run that did not record which once-off it paid (an earlier calculation), followed by weekly or fortnightly
 * runs: where more than one once-off could be the paid one, approval asks instead of paying. Disposable DB only (rig).
 */
import { describe, expect, it } from 'vitest';
import { acknowledgeShares, added, approveShared, cleanUpWorlds, month, ok, refused, wednesdayWeeks, world, type Frequency } from './payroll-once-off.helpers';

cleanUpWorlds();

const ask = (amount: string, date: string) => new RegExp(`^It is not clear whether Brk BRK-1's once-off of R\\s?${amount} \\(${date}\\) was already paid\\. `
  + 'If it was paid, cancel it\\. If it was not, cancel it and enter it again with a new date\\.$');
const FROM = '2026-02-25';

/** A package once-off applied twice, then the line turned recurring: February pays one of the two, beside the new amount. */
async function februaryPaid(label: string, frequency: Frequency, recordsId = false) {
  const w = await world(`${label}-${frequency}`, 'monthly');
  await wednesdayWeeks(w);
  const { apply, reline, extra } = await w.packaged();
  await apply('2026-02-03');
  await apply('2026-02-10');
  await reline(700, true);
  await apply('2026-02-26');
  const february = await month(w, 2);
  await approveShared(w, february);
  if (!recordsId) await w.asVersion23(february);
  expect((await w.setFrequency(frequency)).statusCode).toBe(200);
  const run = await w.create(FROM, frequency);
  await w.calculateAcross(run);
  await acknowledgeShares(w, run);
  const onceOffs = async () => (await w.paidBy('Allowance')).filter(([, amount]) => amount === 120);
  /** The once-off the run could read: the second one. */
  const second = async () => String((await w.r.pool.query(
    "SELECT id FROM payroll_employee_components WHERE employee_id = $1 AND effective_from = '2026-02-10'", [w.employee])).rows[0]!.id);
  const again = async (id: string) => { await w.calculate(id); await acknowledgeShares(w, id); };
  return { w, extra, run, onceOffs, second, again };
}

describe.each(['weekly', 'fortnightly'] as const)('once-offs a monthly run may have paid, then %s', (frequency) => {
  it('are not paid, and approval is refused by name, amount and date', async () => {
    const { w, run, onceOffs } = await februaryPaid('unclear', frequency);
    expect(await w.onLine(run, 'Allowance')).not.toContain(120);
    const [status, message] = refused(await w.r.api.approve(run));
    expect(status).toBe(400);
    expect(message).toMatch(ask('120[.,]00', '10 Feb 2026'));
    expect((await w.warned(run)).lines).toEqual([]);
    expect(await onceOffs()).toEqual([['2026-02-01', 120]]);
  }, 180_000);

  it('cancelled: the run is approved without it', async () => {
    const { w, run, onceOffs, second, again } = await februaryPaid('unclear-cancel', frequency);
    ok(await w.change('DELETE', await second(), { effectiveTo: '2026-02-10', cancel: true }));
    await again(run);
    await w.approve(run);
    expect(await onceOffs()).toEqual([['2026-02-01', 120]]);
  }, 180_000);

  it('is still refused after a later once-off of the same amount is entered, which is not itself asked about', async () => {
    const { w, extra, run, onceOffs, again } = await februaryPaid('unclear-routine', frequency);
    added(await w.add('2026-03-02', extra, 120));
    await again(run);
    const [status, message] = refused(await w.r.api.approve(run));
    expect([status, ask('120[.,]00', '10 Feb 2026').test(message)]).toEqual([400, true]);
    expect(await onceOffs()).toEqual([['2026-02-01', 120]]);
  }, 180_000);

  it('are not asked about where the monthly run recorded the one it paid', async () => {
    const { w, run, onceOffs } = await februaryPaid('unclear-recorded', frequency, true);
    await w.approve(run);
    expect(await onceOffs()).toEqual([['2026-02-01', 120]]);
  }, 180_000);
});

describe('two equal once-offs entered by hand and paid by one monthly run', () => {
  it('are both held: a later week pays neither again', async () => {
    const w = await world('two-equal', 'monthly');
    await wednesdayWeeks(w);
    added(await w.add('2026-02-25'));
    added(await w.add('2026-02-26'));
    const february = await month(w, 2);
    await w.approve(february);
    await w.asVersion23(february);
    expect((await w.setFrequency('weekly')).statusCode).toBe(200);
    const run = await w.create(FROM, 'weekly');
    await w.calculateAcross(run);
    await w.approve(run);
    expect(await w.paidBy()).toEqual([['2026-02-01', 500], ['2026-02-01', 500]]);
  }, 180_000);
});

describe('a once-off one run surely paid and another does not say', () => {
  it('is not asked about: the run is approved and does not pay it again', async () => {
    const w = await world('sure-elsewhere', 'weekly');
    const first = added(await w.add('2026-03-03'));
    const second = added(await w.add('2026-03-10'));
    // The second ends with its week, so only the first reaches the week after.
    await w.r.pool.query("UPDATE payroll_employee_components SET effective_to = '2026-03-14' WHERE id = $1", [second]);
    const one = await w.paidRun('2026-03-02');
    const two = await w.paidRun('2026-03-09');
    await w.asVersion23(one);
    await w.asVersion23(two);
    const run = await w.draft('2026-03-16');
    await w.approve(run);
    expect(await w.onLine(run)).toEqual([]);
    expect(first).not.toBe(second);
  }, 180_000);
});
