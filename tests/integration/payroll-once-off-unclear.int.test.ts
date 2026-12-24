/**
 * A monthly run that did not record which once-off it paid (an earlier calculation), followed by weekly or fortnightly
 * runs: where more than one once-off could be the paid one, approval asks instead of paying. Disposable DB only (rig).
 */
import { describe, expect, it } from 'vitest';
import { endEmployeeComponentTool } from '@/lib/mcp/tools/writeEmployees';
import { acknowledgeShares, added, approveShared, cleanUpWorlds, month, ok, refused, wednesdayWeeks, world, type Frequency } from './payroll-once-off.helpers';

cleanUpWorlds();

const plain = (text: string) => text.replace(/\u00a0/g, ' ').replace(/R\s?120[.,]00/g, 'R120');
/** The question about the pair, word for word. */
const PAIR = 'Brk BRK-1 has two once-offs of R120 (3 Feb 2026 and 10 Feb 2026), but only one was paid. '
  + 'If the other is no longer owed, cancel one of them. If it is still owed, cancel one of them and enter it again with a new date.';
const ONE_LEFT = 'After this, one payment of R120 counts for the remaining once-off. Nothing more is paid unless you enter it again.';
const CANCEL = { effectiveTo: '2026-02-28', cancel: true };
const CONFIRMED = { ...CANCEL, confirmUnclear: true };
const FEBRUARY: [string, number] = ['2026-02-01', 120];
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
  /** The once-off row dated `from`. */
  const rowOf = async (from: string) => String((await w.r.pool.query(
    'SELECT id FROM payroll_employee_components WHERE employee_id = $1 AND effective_from = $2 AND is_recurring = FALSE', [w.employee, from])).rows[0]!.id);
  const stored = async (id: string) => (await w.r.pool.query(
    `SELECT effective_to::text AS "to", cancelled_after::text AS after, cancelled_by AS by, cancelled_at IS NOT NULL AS at
       FROM payroll_employee_components WHERE id = $1`, [id])).rows[0]!;
  const again = async (id: string) => { await w.calculate(id); await acknowledgeShares(w, id); };
  return { w, extra, run, february, onceOffs, rowOf, stored, again };
}

describe.each(['weekly', 'fortnightly'] as const)('once-offs a monthly run may have paid, then %s', (frequency) => {
  it('are not paid, and approval is refused by name, amount and date', async () => {
    const { w, run, onceOffs } = await februaryPaid('unclear', frequency);
    expect(await w.onLine(run, 'Allowance')).not.toContain(120);
    const [status, message] = refused(await w.r.api.approve(run));
    expect(status).toBe(400);
    expect(plain(message)).toBe(PAIR);
    expect((await w.warned(run)).lines).toEqual([]);
    expect(await onceOffs()).toEqual([['2026-02-01', 120]]);
  }, 180_000);

  describe.each(['2026-02-03', '2026-02-10'])('cancelling the one of %s', (from) => {
    it('and no longer owed: nothing more is paid, on this run or the next', async () => {
      const { w, run, onceOffs, rowOf, again } = await februaryPaid(`cancel-${from}`, frequency);
      ok(await w.change('DELETE', await rowOf(from), CONFIRMED));
      await again(run);
      await w.approve(run);
      const next = await w.create(frequency === 'weekly' ? '2026-03-04' : '2026-03-11', frequency);
      await w.calculateAcross(next);
      await acknowledgeShares(w, next);
      // Not listed as an amount no run pays either: it was cancelled.
      expect((await w.warned(next)).lines).toEqual([]);
      await w.approve(next);
      expect(await onceOffs()).toEqual([FEBRUARY]);
    }, 180_000);

    it('and still owed: entered again, it is paid once', async () => {
      const { w, extra, run, onceOffs, rowOf, again } = await februaryPaid(`owed-${from}`, frequency);
      ok(await w.change('DELETE', await rowOf(from), CONFIRMED));
      // February is paid, so the new date is in March: still inside this run's days.
      added(await w.add('2026-03-02', extra, 120));
      await again(run);
      await w.approve(run);
      expect(await onceOffs()).toEqual([FEBRUARY, [FROM, 120]]);
    }, 180_000);
  });

  it('is still refused after a later once-off of the same amount is entered, which is not itself asked about', async () => {
    const { w, extra, run, onceOffs, again } = await februaryPaid('unclear-routine', frequency);
    added(await w.add('2026-03-02', extra, 120));
    await again(run);
    const [status, message] = refused(await w.r.api.approve(run));
    expect([status, plain(message)]).toEqual([400, PAIR]);
    expect(await onceOffs()).toEqual([FEBRUARY]);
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

describe('cancelling a once-off a run may have paid', () => {
  it('says what follows and writes nothing until confirmed', async () => {
    const { w, rowOf, stored } = await februaryPaid('confirm', 'weekly');
    const id = await rowOf('2026-02-10');
    const before = await stored(id);
    const res = await w.change('DELETE', id, CANCEL);
    expect([res.statusCode, plain(res.body.error?.message ?? res.body.message ?? ''), res.body.error?.details?.reason])
      .toEqual([409, ONE_LEFT, 'once_off_unclear_confirm']);
    expect(await stored(id)).toEqual(before);
  }, 180_000);

  it('takes Approve on pay runs', async () => {
    const { w, rowOf, stored } = await februaryPaid('rights', 'weekly');
    await w.r.pool.query("INSERT INTO permission_modules (module_key, module_name, display_order) VALUES ('payroll', 'Payroll', 40) ON CONFLICT (module_key) DO NOTHING");
    const writer = await w.r.addUser('manager');
    await w.r.pool.query(`INSERT INTO company_user_permissions (company_id, user_id, module_key, can_read, can_write, can_approve)
      VALUES ($1, $2, 'payroll', true, true, false)`, [w.r.company, writer]);
    const id = await rowOf('2026-02-10');
    for (const body of [CANCEL, CONFIRMED]) {
      expect((await w.change('DELETE', id, body, { user: writer })).statusCode).toBe(403);
    }
    expect((await stored(id)).after).toBeNull();
    await w.r.pool.query('DELETE FROM company_user_permissions WHERE company_id = $1', [w.r.company]);
  }, 180_000);

  it('keeps the dates, records who and why, and refuses a later change to the row', async () => {
    const { w, rowOf, stored } = await februaryPaid('record', 'weekly');
    const id = await rowOf('2026-02-10');
    const before = await stored(id);
    ok(await w.change('DELETE', id, CONFIRMED));
    expect(await stored(id)).toEqual({ to: before.to, after: '2026-02-28', by: w.r.admin, at: true });
    const audit = (await w.r.pool.query(
      "SELECT user_id, changes FROM audit_log WHERE entity_id = $1 AND changes->'metadata'->>'kind' = 'cancel'", [id])).rows;
    expect(audit.map((a) => [a.user_id, a.changes.metadata.reason])).toEqual([[w.r.admin, 'unclear match']]);
    const [status, message] = refused(await w.change('PATCH', id, { effectiveFrom: '2026-03-02', effectiveTo: '2026-03-02' }));
    expect([status, message]).toEqual([400, 'This once-off was cancelled and cannot be changed; enter it again with a new date.']);
  }, 180_000);

  it('does not take from the month that paid it: reopened and recalculated, it still does', async () => {
    const { w, run, february, rowOf, onceOffs } = await februaryPaid('reopen', 'weekly');
    ok(await w.change('DELETE', await rowOf('2026-02-10'), CONFIRMED));
    // The weekly draft holds the same days; without it February can be calculated again.
    await w.r.pool.query('DELETE FROM payroll_run_lines WHERE run_id = $1', [run]);
    await w.r.pool.query('DELETE FROM payroll_run_headers WHERE id = $1', [run]);
    expect((await w.setFrequency('monthly')).statusCode).toBe(200);
    await w.reopen(february);
    await w.calculate(february);
    await w.approve(february);
    expect(await onceOffs()).toEqual([FEBRUARY]);
  }, 180_000);

  it('counts them where there are three, and asks again until only the paid number is left', async () => {
    const { w, run, rowOf, onceOffs, again } = await februaryPaid('three', 'weekly');
    // A third replaced once-off, as the package would have left it, entered before February was run.
    await w.r.pool.query(
      `INSERT INTO payroll_employee_components (employee_id, component_id, amount, effective_from, effective_to, is_recurring, created_at, superseded_at)
       SELECT employee_id, component_id, amount, '2026-02-05', '2026-02-09', false, created_at, superseded_at
         FROM payroll_employee_components WHERE id = $1`, [await rowOf('2026-02-03')]);
    await again(run);
    const [, message] = refused(await w.r.api.approve(run));
    expect(plain(message)).toBe('Brk BRK-1 has 3 once-offs of R120 (3 Feb 2026, 5 Feb 2026 and 10 Feb 2026), but only 1 was paid. '
      + 'If the others are no longer owed, cancel 2 of them. If any are still owed, cancel 2 of them and enter what is still owed again with a new date.');
    const first = await w.change('DELETE', await rowOf('2026-02-05'), CANCEL);
    expect(plain(first.body.error?.message ?? first.body.message ?? '')).toBe(
      'After this, 2 once-offs of R120 are left and 1 was paid: cancel 1 more. Nothing more is paid unless you enter it again.');
    ok(await w.change('DELETE', await rowOf('2026-02-05'), CONFIRMED));
    await again(run);
    expect(plain(refused(await w.r.api.approve(run))[1])).toBe(PAIR);
    ok(await w.change('DELETE', await rowOf('2026-02-03'), CONFIRMED));
    await again(run);
    await w.approve(run);
    expect(await onceOffs()).toEqual([FEBRUARY]);
  }, 180_000);

  it('on MCP: the consequence comes back, and only confirm_unclear does it', async () => {
    const { w, rowOf, stored } = await februaryPaid('mcp', 'weekly');
    const id = await rowOf('2026-02-10');
    const tool = async (extra: Record<string, unknown>) => {
      const out = await endEmployeeComponentTool.handler(
        { assignment_id: id, effective_to: '2026-02-28', cancel: true, idempotency_key: crypto.randomUUID(), ...extra },
        { companyId: w.r.company, userId: w.r.admin, scopes: ['write:payroll'], companyRole: 'admin', tokenJti: null, oauthAppId: null } as never,
      ) as { isError?: boolean; content: Array<{ text: string }> };
      return { isError: out.isError === true, text: plain(out.content[0]!.text) };
    };
    const asked = await tool({});
    expect([asked.isError, asked.text.includes(ONE_LEFT), asked.text.includes('confirm_unclear')]).toEqual([true, true, true]);
    expect((await stored(id)).after).toBeNull();
    expect((await tool({ confirm_unclear: true })).isError).toBe(false);
    expect((await stored(id)).after).toBe('2026-02-28');
  }, 180_000);
});

describe('a cancelled row (migration 1084), whatever it was', () => {
  it('is read by no later run: not paid, and not listed as an amount no run pays', async () => {
    const w = await world('cancelled-reads', 'weekly');
    const id = added(await w.add('2026-02-10'));
    const run = await w.draft('2026-03-02');
    expect((await w.warned(run)).lines).toHaveLength(1);
    await w.r.pool.query(
      "UPDATE payroll_employee_components SET cancelled_after = '2026-02-28', cancelled_by = $2, cancelled_at = now() WHERE id = $1", [id, w.r.admin]);
    await w.calculate(run);
    expect((await w.warned(run)).lines).toEqual([]);
    expect(await w.onLine(run)).toEqual([]);
  }, 180_000);
});
