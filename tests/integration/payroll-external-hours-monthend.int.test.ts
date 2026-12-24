/**
 * A FibreFlow week over two months for a monthly-paid worker (#1662, B4): the open month is written, the other month's days
 * are held, listed on the later run until added or dismissed, and never written by a later version. Fixture:
 * payroll-external-hours.helpers.ts (an hourly employee at R100, paid monthly). Disposable DB only.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import calculate from '../../pages/api/payroll/runs/[id]/calculate';
import createRun from '../../pages/api/payroll/runs/index';
import runHeld from '../../pages/api/payroll/runs/[id]/external-hours';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { externalHoursFixture } from './payroll-external-hours.helpers';
import type { Route } from './w3-01-payroll.helpers';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
const h = externalHoursFixture(pool);
const { state, line, body, post, held } = h;

const ok = (res: Awaited<ReturnType<typeof post>>) => { expect(res.statusCode, JSON.stringify(res.body)).toBe(200); return res.body.data!; };
type Banner = {
  held: Array<{ lines: Array<{ workDate: string; hours: number; monthEnd?: boolean; addedHours?: number }> }>;
  dismissed: Array<{ workDate: string; hours: number; reason: string }>;
};
const bannerOf = async (run: string) => (await held(run)).body.data as unknown as Banner;
const daysOn = async (run: string) => (await bannerOf(run)).held.flatMap((w) => w.lines.filter((l) => l.monthEnd).map((l) => [l.workDate, l.hours]));
const act = (run: string, workDate: string, action: 'add' | 'dismiss' | 'restore', lockId: string, reason?: string) => h.fx.call(runHeld as Route, 'POST',
  `/api/payroll/runs/${run}/external-hours`, run, { body: { day: { lockId, employeeId: state.employee, workDate, hourType: 'overtime', action, reason } } });
const said = (res: Awaited<ReturnType<typeof act>>) => [res.statusCode, String((res.body as { error?: { message?: string } }).error?.message ?? '')] as const;
const overtimeOn = async (from: string) => (await pool.query(
  `SELECT quantity::float8 AS q FROM payroll_employee_components WHERE employee_id = $1 AND rate_multiplier = 1.5 AND effective_from = $2`,
  [state.employee, from])).rows.map((r) => r.q);
const audits = async () => (await pool.query(
  `SELECT action, user_id IS NOT NULL AS who, created_at IS NOT NULL AS at, changes::text AS changes FROM audit_log
    WHERE company_id = $1 AND entity_type = 'payroll_external_held_day' ORDER BY created_at`, [state.coA])).rows;
const approve = async (run: string) => h.fx.doApprove(run, (await h.fx.preview(run)).body.data!.planHash);
const advisories = async (run: string) => ((await h.fx.preview(run)).body.data as unknown as { advisories: Array<{ code: string; detail: string }> })
  .advisories.filter((a) => a.code === 'fibreflow_days_held');

async function calculatedRun(year: number, month: number): Promise<string> {
  const made = await h.fx.call(createRun as Route, 'POST', '/api/payroll/runs', undefined, { body: { month, year } });
  expect(made.statusCode, JSON.stringify(made.body)).toBe(201);
  const id = String(made.body.data!.id);
  expect((await h.fx.call(calculate as Route, 'POST', `/api/payroll/runs/${id}/calculate`, id)).statusCode).toBe(200);
  return id;
}

beforeAll(h.fx.setUp);
beforeEach(h.each);
afterEach(h.drop);
afterAll(h.fx.tearDown);

describe.each([
  ['December to January', { start: '2026-12-28', end: '2027-01-03' }, [2026, 12], [2027, 1], '2026-12-30', '2027-01-02'],
  ['February to March', { start: '2026-02-23', end: '2026-03-01' }, [2026, 2], [2026, 3], '2026-02-25', '2026-03-01'],
])('%s', (_name, period, [y1, m1], [y2, m2], before, after) => {
  const lock = `ff-week:${period.start}`;
  const firstMonth = `${period.start.slice(0, 7)}-01`;
  const secondMonth = `${period.end.slice(0, 7)}-01`;
  const push = (version: number, hours = 1) => post(body([line(before, 'overtime', 2), line(after, 'overtime', hours)], version, lock, period));
  const hand = (run: string, quantity: number, expectedQuantity: number | null) =>
    h.fx.put(run, { employeeId: state.employee, units: { kind: 'overtime', multiplier: 1.5, quantity, ratePerKm: null, expectedQuantity } });
  /** The second month has no run yet at the first push: its day is held, and stands on the run once it is opened. */
  async function heldForSecond() {
    const first = await calculatedRun(y1!, m1!);
    const data = ok(await push(1));
    expect(data).toMatchObject({ sent: 1, held: 0 });
    expect(data.workers![0]!.heldLines).toEqual([expect.objectContaining({ workDate: after, hours: 1, monthEnd: true, kind: 'overtime_1_5' })]);
    return { first, second: await calculatedRun(y2!, m2!) };
  }
  /** The first month is approved at the first push: its day is held for the second month's run. */
  async function heldFromApproved() {
    const first = await calculatedRun(y1!, m1!);
    expect((await approve(first)).statusCode).toBe(200);
    const second = await calculatedRun(y2!, m2!);
    expect(ok(await push(1)).workers![0]!.heldLines).toEqual([expect.objectContaining({ workDate: before, monthEnd: true })]);
    return { first, second };
  }

  it('adds the held day once, through the grid\'s writer, and a later version adds on top without counting it again', async () => {
    const { first, second } = await heldForSecond();
    expect(await overtimeOn(firstMonth)).toEqual([2]);
    expect(await daysOn(second)).toEqual([[after, 1]]);

    expect((await act(second, after, 'add', lock)).statusCode).toBe(200);
    expect(await overtimeOn(secondMonth)).toEqual([1]);
    expect(await daysOn(second)).toEqual([]);
    expect(await daysOn(first)).toEqual([]);
    expect(said(await act(second, after, 'add', lock))).toEqual([409, expect.stringContaining('already added')]);

    ok(await push(2));
    expect(await overtimeOn(secondMonth)).toEqual([1]);
    // A later week of the same month goes on top of the added day.
    const later = { start: `${secondMonth.slice(0, 8)}09`, end: `${secondMonth.slice(0, 8)}15` };
    ok(await post(body([line(later.start, 'overtime', 3)], 1, `ff-week:${later.start}`, later)));
    expect(await overtimeOn(secondMonth)).toEqual([4]);
    expect(await audits()).toEqual([expect.objectContaining({ action: 'create', who: true, at: true, changes: expect.stringContaining('added to the run') })]);
  });

  it('adds once with two clicks at the same moment, and the database refuses a second row by itself', async () => {
    const { second } = await heldForSecond();
    const both = await Promise.all([act(second, after, 'add', lock), act(second, after, 'add', lock)]);
    expect(both.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(await overtimeOn(secondMonth)).toEqual([1]);
    await expect(pool.query(
      `INSERT INTO payroll_external_hours_resolutions (company_id, source, external_lock_id, employee_id, work_date, hour_type, hours, action,
         run_id, pay_frequency, period_start, period_end, kind, quantity)
       SELECT company_id, source, external_lock_id, employee_id, work_date, hour_type, hours + 1, action, run_id, pay_frequency,
              period_start, period_end, kind, quantity FROM payroll_external_hours_resolutions WHERE company_id = $1 AND action = 'added'`,
      [state.coA])).rejects.toThrow(/uq_payroll_external_hours_added_once/);
  });

  it('refuses a cell changed by hand, with both figures, and writes nothing', async () => {
    const { second } = await heldForSecond();
    expect((await hand(second, 5, null)).statusCode).toBe(200);
    expect(said(await act(second, after, 'add', lock))).toEqual([409, expect.stringContaining('It shows 5.00, and FibreFlow has 0.00 there')]);
    expect(await overtimeOn(secondMonth)).toEqual([5]);
    expect(await daysOn(second)).toEqual([[after, 1]]);
    expect(await audits()).toEqual([]);
  });

  it('dismisses with a reason, undone while the run is open, not after it is approved', async () => {
    const { second } = await heldForSecond();
    expect(said(await act(second, after, 'dismiss', lock, '  '))[0]).toBe(400);
    expect((await act(second, after, 'dismiss', lock, 'paid in cash')).statusCode).toBe(200);
    expect(await daysOn(second)).toEqual([]);
    expect((await bannerOf(second)).dismissed).toEqual([expect.objectContaining({ workDate: after, hours: 1, reason: 'paid in cash' })]);
    expect((await act(second, after, 'restore', lock)).statusCode).toBe(200);
    expect(await daysOn(second)).toEqual([[after, 1]]);
    expect((await audits()).map((a) => a.action)).toEqual(['update', 'update']);
    expect((await act(second, after, 'dismiss', lock, 'paid in cash')).statusCode).toBe(200);
    // Other hours for that date bring it back.
    ok(await push(2, 3));
    expect(await daysOn(second)).toEqual([[after, 3]]);
  });

  it('refuses both buttons on an approved run, and only warns when approving with a day still held', async () => {
    const { second } = await heldForSecond();
    const warned = await advisories(second);
    expect(warned).toHaveLength(1);
    expect(warned[0]!.detail).toContain('Wanda Test');
    expect((await approve(second)).statusCode).toBe(200);
    expect(said(await act(second, after, 'add', lock))[0]).toBe(409);
    expect(said(await act(second, after, 'dismiss', lock, 'late'))[0]).toBe(409);
    expect(await overtimeOn(secondMonth)).toEqual([]);
  });

  it('adds a day of the approved month to the open one', async () => {
    const { first, second } = await heldFromApproved();
    expect(await daysOn(second)).toEqual([[before, 2]]);
    expect(said(await act(first, before, 'add', lock))[0]).toBe(409);
    expect((await act(second, before, 'add', lock)).statusCode).toBe(200);
    expect(await overtimeOn(secondMonth)).toEqual([3]);
    expect(await daysOn(second)).toEqual([]);
  });

  it('never adds a day the approved month may already have paid', async () => {
    const first = await calculatedRun(y1!, m1!);
    expect((await hand(first, 2, null)).statusCode).toBe(200);
    expect((await approve(first)).statusCode).toBe(200);
    const second = await calculatedRun(y2!, m2!);
    ok(await push(1));
    expect(said(await act(second, before, 'add', lock))).toEqual([409, expect.stringContaining('already pays 2.00 of overtime at 1.5x')]);
    expect(await overtimeOn(secondMonth)).toEqual([1]);
    expect((await act(second, before, 'dismiss', lock, 'typed on the old run')).statusCode).toBe(200);
  });
});
