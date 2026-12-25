/**
 * FibreFlow's locked weekly hours onto the draft pay run (#1662 Phase 1) through POST /api/payroll/external-hours with a
 * real PAT: the Bearer pipeline as app_user under RLS, the scope, the payroll gates, and the pay-run grid's own services.
 * BCEA mapping, replay, re-lock, approval and held workers. Auth refusals: payroll-external-hours-auth.int.test.ts.
 * Fixture: payroll-external-hours.helpers.ts (an hourly employee at R100 on a November 2026 monthly run). Disposable DB only.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { externalHoursFixture } from './payroll-external-hours.helpers';
import reopen from '../../pages/api/payroll/runs/[id]/reopen';
import type { Route } from './w3-01-payroll.helpers';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
const h = externalHoursFixture(pool);
const { state, line, body, post, cells, pushes } = h;
const week2 = { start: '2026-11-09', end: '2026-11-15' };

beforeAll(h.fx.setUp);
beforeEach(h.each);
afterEach(h.drop);
afterAll(h.fx.tearDown);

const ok = (res: Awaited<ReturnType<typeof post>>) => { expect(res.statusCode, JSON.stringify(res.body)).toBe(200); return res.body.data!; };
const ordinary = (hours: number) => ({ code: '3601', quantity: hours, amount: hours * 100, multiplier: null });
const overtime = (hours: number, multiplier: number) => ({ code: '3607', quantity: hours, amount: hours * 100 * multiplier, multiplier });

describe('BCEA mapping (hourly employee, R100 an hour)', () => {
  it('ordinary is Basic Salary hours; overtime 1.5x; public holiday worked 2x; Sunday 2x when not ordinarily worked', async () => {
    const data = ok(await post(body([
      line('2026-11-02', 'ordinary', 8), line('2026-11-03', 'ordinary', 8), line('2026-11-03', 'overtime', 2.5),
      line('2026-11-04', 'public_holiday', 8, { ordinary_day: 'yes', day_hours: 8 }), line('2026-11-08', 'sunday', 4), line('2026-11-05', 'unpaid', 8),
    ])));
    expect(data).toMatchObject({ sent: 1, held: 0, replayed: false, version: 1 });
    expect(data.workers).toEqual([expect.objectContaining({ workerRef: 'ff-staff-1', status: 'sent', reason: null, employeeId: state.employee })]);
    // Unpaid is recorded only: FibreFlow already left the day's ordinary hours at 0.
    expect(await cells()).toEqual([ordinary(16), overtime(2.5, 1.5), overtime(12, 2)]);
    expect((await h.fx.line(state.nov)).gross).toBeCloseTo(1600 + 375 + 2400, 2);
    expect((await h.fx.header(state.nov)).status).toBe('calculated');
  });

  it('Sunday is 1.5x for an employee who ordinarily works Sundays (BCEA s16(1)(a))', async () => {
    await h.makeHourly(state.employee, { sundays: true });
    ok(await post(body([line('2026-11-08', 'sunday', 4), line('2026-11-02', 'overtime', 2)])));
    expect(await cells()).toEqual([overtime(6, 1.5)]);
  });

  it('a monthly-paid employee gets overtime and Sunday hours, never ordinary hours', async () => {
    await pool.query(`UPDATE payroll_employees SET pay_basis = 'monthly', hourly_rate = NULL WHERE id = $1`, [state.employee]);
    await h.fx.addRow((await pool.query("SELECT id FROM payroll_components WHERE company_id = $1 AND name = 'Basic Salary'", [state.coA])).rows[0]!.id,
      20000, '2020-01-01', null, true);
    await h.fx.recalculate(state.nov);
    ok(await post(body([line('2026-11-02', 'ordinary', 8), line('2026-11-02', 'overtime', 2)])));
    // 20 000 / (40 x 52 / 12) = R115.38 an hour; 2 h x 1.5.
    expect(await cells()).toEqual([{ code: '3607', quantity: 2, amount: 346.14, multiplier: 1.5 }]);
  });

  it('an unknown hour type (night) refuses the whole push, naming it, and writes nothing', async () => {
    const res = await post(body([line('2026-11-02', 'ordinary', 8), line('2026-11-03', 'night', 3)]));
    expect(res.statusCode).toBe(400);
    expect(res.body.error!.details).toEqual({ code: 'UNKNOWN_HOUR_TYPE', retryable: false });
    expect(res.body.error!.message).toMatch(/night/);
    expect(await cells()).toEqual([]);
    expect(await pushes()).toBe(0);
    expect(await h.links()).toEqual([]);
  });
});

describe('replay and re-lock', () => {
  it('the same version again is answered from the record and changes nothing', async () => {
    const payload = body([line('2026-11-02', 'ordinary', 8)]);
    const first = ok(await post(payload));
    const again = ok(await post(payload));
    expect(again).toEqual({ ...first, replayed: true });
    expect(await cells()).toEqual([ordinary(8)]);
    expect(await pushes()).toBe(1);
  });

  it('the same version with different hours is refused; an older version after a newer one is refused', async () => {
    ok(await post(body([line('2026-11-02', 'ordinary', 8)], 2)));
    const conflict = await post(body([line('2026-11-02', 'ordinary', 9)], 2));
    expect([conflict.statusCode, conflict.body.error!.details!.code]).toEqual([409, 'VERSION_CONFLICT']);
    const stale = await post(body([line('2026-11-02', 'ordinary', 6)], 1));
    expect([stale.statusCode, stale.body.error!.details!.code]).toEqual([409, 'STALE_VERSION']);
    expect(await cells()).toEqual([ordinary(8)]);
  });

  it('a re-lock replaces this week\'s hours, keeps the other week\'s, and takes back what it no longer sends', async () => {
    ok(await post(body([line('2026-11-02', 'ordinary', 8), line('2026-11-02', 'overtime', 2)])));
    ok(await post(body([line('2026-11-09', 'ordinary', 7)], 1, `ff-week:${week2.start}`, week2)));
    expect(await cells()).toEqual([ordinary(15), overtime(2, 1.5)]);
    ok(await post(body([line('2026-11-02', 'ordinary', 6)], 2)));
    expect(await cells()).toEqual([ordinary(13)]);
    // The worker dropped from the week altogether: their hours for it come off.
    ok(await post(body([line('2026-11-03', 'ordinary', 1, { worker_ref: 'ff-other', worker_name: 'Unknown', payroll_code: 'NOPE' })], 3)));
    expect(await cells()).toEqual([ordinary(7)]);
  });

  it('another lock id over the same days is refused: the hours would be paid twice', async () => {
    ok(await post(body([line('2026-11-02', 'ordinary', 8)])));
    const res = await post(body([line('2026-11-02', 'ordinary', 8)], 1, 'ff-week:other', { start: '2026-11-01', end: '2026-11-03' }));
    expect([res.statusCode, res.body.error!.details]).toEqual([409, { code: 'LOCK_OVERLAP', retryable: false }]);
    expect(await cells()).toEqual([ordinary(8)]);
    expect(await pushes()).toBe(1);
  });

  it('a hand edit on a cell FibreFlow wrote holds the worker with the numbers, and the run keeps the hand edit', async () => {
    ok(await post(body([line('2026-11-02', 'ordinary', 8)])));
    expect((await h.fx.put(state.nov, { employeeId: state.employee, quantity: 10, expectedQuantity: 8 })).statusCode).toBe(200);
    const data = ok(await post(body([line('2026-11-02', 'ordinary', 6)], 2)));
    expect(data).toMatchObject({ sent: 0, held: 1 });
    expect(String(data.workers![0]!.reason)).toMatch(/8\.00 on the run, 6\.00 sent/);
    expect(await cells()).toEqual([ordinary(10)]);
  });
});

describe('a run past draft', () => {
  it('an approved run is refused with the reason, and nothing changes on it', async () => {
    ok(await post(body([line('2026-11-02', 'ordinary', 8)])));
    const approved = await h.fx.doApprove(state.nov, (await h.fx.preview(state.nov)).body.data!.planHash);
    expect(approved.statusCode, JSON.stringify(approved.body)).toBe(200);
    const res = await post(body([line('2026-11-02', 'ordinary', 9)], 2));
    expect([res.statusCode, res.body.error!.details]).toEqual([409, { code: 'RUN_NOT_DRAFT', retryable: false }]);
    expect(res.body.error!.message).toMatch(/approved.*next run as an adjustment/);
    expect(await cells()).toEqual([ordinary(8)]);
    expect(await pushes()).toBe(1);
  });

  it('a version refused as a whole still outranks an older one that arrives once the run is open again', async () => {
    ok(await post(body([line('2026-11-09', 'ordinary', 7)], 1, `ff-week:${week2.start}`, week2)));
    const approved = await h.fx.doApprove(state.nov, (await h.fx.preview(state.nov)).body.data!.planHash);
    expect(approved.statusCode, JSON.stringify(approved.body)).toBe(200);
    expect((await post(body([line('2026-11-02', 'ordinary', 9)], 2))).body.error!.details!.code).toBe('RUN_NOT_DRAFT');
    const reopened = await h.fx.call(reopen as Route, 'POST', `/api/payroll/runs/${state.nov}/reopen`, state.nov, { body: { reason: 'late hours' } });
    expect(reopened.statusCode, JSON.stringify(reopened.body)).toBe(200);
    const late = await post(body([line('2026-11-02', 'ordinary', 8)], 1));
    expect([late.statusCode, late.body.error!.details]).toEqual([409, { code: 'STALE_VERSION', retryable: false }]);
    expect(late.body.error!.message).toBe('Version 2 of ff-week:2026-11-02 counts: IsaFlow has received it, so the older version 1 was not '
      + 'taken. No version of this week has been applied.');
    expect(await cells()).toEqual([ordinary(7)]);
  });

  it('an older version already applied is refused, not replayed, once a newer one has arrived', async () => {
    const older = body([line('2026-11-02', 'ordinary', 8)]);
    ok(await post(older));
    ok(await post(body([line('2026-11-02', 'ordinary', 6)], 2)));
    const late = await post(older);
    expect([late.statusCode, late.body.error!.details!.code]).toEqual([409, 'STALE_VERSION']);
    expect(late.body.error!.message).toContain('IsaFlow last applied version 2.');
    expect(await cells()).toEqual([ordinary(6)]);
  });

  it('a week no open run covers is refused as retryable', async () => {
    const dec = { start: '2026-12-07', end: '2026-12-13' };
    const res = await post(body([line('2026-12-07', 'ordinary', 8)], 1, `ff-week:${dec.start}`, dec));
    expect([res.statusCode, res.body.error!.details]).toEqual([409, { code: 'RUN_NOT_OPEN', retryable: true }]);
    expect(await pushes()).toBe(0);
  });
});

describe('held workers', () => {
  it('are returned with the reason, listed on the run\'s banner, and get nothing', async () => {
    const second = await h.fx.addEmployee('W301-2');
    await h.makeHourly(second, { idNumber: '8001015009087' });
    const data = ok(await post(body([
      line('2026-11-02', 'ordinary', 8),
      line('2026-11-02', 'ordinary', 8, { worker_ref: 'ff-2', worker_name: 'Zed Mismatch', payroll_code: 'W301-2', id_number: '9001015009086' }),
      line('2026-11-02', 'ordinary', 8, { worker_ref: 'ff-3', worker_name: 'Yan Nocode', payroll_code: null }),
      line('2026-11-02', 'ordinary', 8, { worker_ref: 'ff-4', worker_name: 'Xi Stranger', payroll_code: 'ZZ-9' }),
      line('2026-11-03', 'leave', 8, { worker_ref: 'ff-5', worker_name: 'Vee Leave', payroll_code: 'W301-1' }),
    ])));
    // ff-5 reaches the same employee as ff-staff-1: both are held rather than paying one person twice.
    expect(data).toMatchObject({ sent: 0, held: 5 });
    const reasons = Object.fromEntries(data.workers!.map((w) => [w.workerRef, String(w.reason)]));
    expect(reasons['ff-2']).toMatch(/passport number/i);
    expect(reasons['ff-3']).toMatch(/payroll code/i);
    expect(reasons['ff-4']).toMatch(/ZZ-9/);
    expect(reasons['ff-staff-1']).toMatch(/Two FibreFlow workers/);
    expect(await cells()).toEqual([]);
    expect(await cells(second)).toEqual([]);
    const banner = await h.held(state.nov);
    expect(banner.statusCode).toBe(200);
    expect((banner.body.data!.held as Array<{ workerRef: string }>).map((w) => w.workerRef).sort()).toEqual(['ff-2', 'ff-3', 'ff-4', 'ff-5', 'ff-staff-1']);
  });

  it('leave and sick lines are held while the worked hours are sent; a re-lock without them clears the banner', async () => {
    const data = ok(await post(body([line('2026-11-02', 'ordinary', 8), line('2026-11-03', 'sick', 8)])));
    const heldLines = [{ workDate: '2026-11-03', hourType: 'sick', hours: 8, reason: expect.stringMatching(/IsaFlow leave/) }];
    expect(data).toMatchObject({ sent: 1, held: 0 });
    expect(data.workers![0]).toMatchObject({ status: 'sent', reason: null, heldLines });
    expect(await cells()).toEqual([ordinary(8)]);
    expect((await h.held(state.nov)).body.data!.held).toEqual([expect.objectContaining({ workerRef: 'ff-staff-1', reason: null, lines: heldLines })]);
    ok(await post(body([line('2026-11-02', 'ordinary', 8)], 2)));
    expect(await cells()).toEqual([ordinary(8)]);
    expect((await h.held(state.nov)).body.data!.held).toEqual([]);
  });

  it('a re-lock that turns sent hours into leave takes them off the run', async () => {
    ok(await post(body([line('2026-11-02', 'ordinary', 8), line('2026-11-03', 'ordinary', 8)])));
    const data = ok(await post(body([line('2026-11-02', 'ordinary', 8), line('2026-11-03', 'leave', 8)], 2)));
    expect(data.workers![0]).toMatchObject({ status: 'sent', heldLines: [expect.objectContaining({ hourType: 'leave' })] });
    expect(await cells()).toEqual([ordinary(8)]);
  });

  it('the match is stored: a later push follows the link, not the code', async () => {
    ok(await post(body([line('2026-11-02', 'ordinary', 8)])));
    expect(await h.links()).toEqual([{ external_ref: 'ff-staff-1', employee_id: state.employee }]);
    await pool.query("UPDATE payroll_employees SET employee_number = 'W301-1B' WHERE id = $1", [state.employee]);
    const data = ok(await post(body([line('2026-11-02', 'ordinary', 9)], 2)));
    expect(data.workers![0]).toMatchObject({ status: 'sent', reason: null, employeeId: state.employee });
    expect(await cells()).toEqual([ordinary(9)]);
  });
});
