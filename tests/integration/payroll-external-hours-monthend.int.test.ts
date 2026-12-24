/**
 * A FibreFlow week over two months for a monthly-paid worker (#1662, B4): the open month is written, the other month's days
 * are held, listed on the later run until entered or dismissed, and never written by a later version. Fixture:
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
type Banner = { held: Array<{ workerName: string; employeeId: string; lockId: string; lines: Array<{ workDate: string; hours: number; monthEnd?: boolean }> }> };
const bannerOf = async (run: string) => (await held(run)).body.data as unknown as Banner;
const daysOn = async (run: string) => (await bannerOf(run)).held.flatMap((w) => w.lines.filter((l) => l.monthEnd).map((l) => [l.workDate, l.hours]));
const resolve = (run: string, workDate: string, action: 'entered' | 'dismissed', lockId: string) => h.fx.call(runHeld as Route, 'POST',
  `/api/payroll/runs/${run}/external-hours`, run, { body: { resolve: { lockId, employeeId: state.employee, workDate, hourType: 'overtime', action } } });
const overtimeOn = async (from: string) => (await pool.query(
  `SELECT quantity::float8 AS q FROM payroll_employee_components WHERE employee_id = $1 AND rate_multiplier = 1.5 AND effective_from = $2`,
  [state.employee, from])).rows.map((r) => r.q);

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
  const push = (version: number, hours = 1) => post(body([line(before, 'overtime', 2), line(after, 'overtime', hours)], version, lock, period));

  it('writes the open month, holds the other, lists it on the later run, and never writes it afterwards', async () => {
    const first = await calculatedRun(y1!, m1!);
    const data = ok(await push(1));
    expect(data).toMatchObject({ sent: 1, held: 0 });
    expect(data.workers![0]!.heldLines).toEqual([expect.objectContaining({ workDate: after, hours: 1, monthEnd: true })]);
    expect(await overtimeOn(`${period.start.slice(0, 7)}-01`)).toEqual([2]);

    const second = await calculatedRun(y2!, m2!);
    expect(await daysOn(second)).toEqual([[after, 1]]);
    // Entered by hand, then the week is locked again: the held day is not written on top.
    expect((await h.fx.put(second, { employeeId: state.employee, units: { kind: 'overtime', multiplier: 1.5, quantity: 1, ratePerKm: null, expectedQuantity: null } })).statusCode).toBe(200);
    const again = ok(await push(2));
    expect(again.workers![0]!.heldLines).toEqual([expect.objectContaining({ workDate: after, monthEnd: true })]);
    expect(await overtimeOn(`${period.end.slice(0, 7)}-01`)).toEqual([1]);

    expect((await resolve(second, after, 'entered', lock)).statusCode).toBe(200);
    expect(await daysOn(second)).toEqual([]);
    expect(await daysOn(first)).toEqual([]);
    // Other hours for that date bring it back.
    ok(await push(3, 3));
    expect(await daysOn(second)).toEqual([[after, 3]]);
    expect((await resolve(second, after, 'dismissed', lock)).statusCode).toBe(200);
    expect(await daysOn(second)).toEqual([]);
  });

  it('holds the approved month and writes the open one', async () => {
    const first = await calculatedRun(y1!, m1!);
    expect((await h.fx.doApprove(first, (await h.fx.preview(first)).body.data!.planHash)).statusCode).toBe(200);
    const second = await calculatedRun(y2!, m2!);
    const data = ok(await push(1));
    expect(data.workers![0]!.heldLines).toEqual([expect.objectContaining({ workDate: before, monthEnd: true })]);
    expect(await overtimeOn(`${period.end.slice(0, 7)}-01`)).toEqual([1]);
    expect(await daysOn(second)).toEqual([[before, 2]]);
    expect((await resolve(first, before, 'entered', lock)).statusCode).toBe(409);
  });
});
