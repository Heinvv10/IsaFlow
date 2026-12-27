/**
 * A public holiday not worked, and a day-paid worker's days (#1662). The ordinary working pattern is the company schedule,
 * weekdays only, per the owner's ruling of 23 Dec: FibreFlow says per line whether the day is one (`ordinary_day`) and how
 * much of it was approved (`day_fraction`). Saturday, part-time and unsaid are held, and so is part of a day: never pro
 * rata. Fixture: payroll-external-hours.helpers.ts.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { externalHoursFixture, type Line } from './payroll-external-hours.helpers';
import createRun from '../../pages/api/payroll/runs/index';
import { calculatedRun, type Route } from './w3-01-payroll.helpers';

/** The pay basis the match read, when it is already stale by the time the run is written. */
const stale = vi.hoisted(() => ({ basis: null as 'hourly' | 'daily' | null }));
vi.mock('@/modules/accounting/services/payroll/externalHours/externalHoursMatch', async (original) => {
  const real = await original<typeof import('@/modules/accounting/services/payroll/externalHours/externalHoursMatch')>();
  return {
    ...real,
    matchWorkers: async (...args: Parameters<typeof real.matchWorkers>) => (await real.matchWorkers(...args)).map((m) =>
      (m.employee && stale.basis ? { ...m, employee: { ...m.employee, payBasis: stale.basis } } : m)),
  };
});

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
const h = externalHoursFixture(pool);
const { state, line, body, post, cells } = h;
const DAY_RATE = 800;

beforeAll(h.fx.setUp);
beforeEach(h.each);
afterEach(async () => { stale.basis = null; await h.drop(); });
afterAll(h.fx.tearDown);

const ok = (res: Awaited<ReturnType<typeof post>>) => { expect(res.statusCode, JSON.stringify(res.body)).toBe(200); return res.body.data!; };
const heldOf = (data: ReturnType<typeof ok>) => (data.workers![0]!.heldLines as Array<{ workDate: string; reason: string }>);
const ordinaryDay: Partial<Line> = { ordinary_day: 'yes', day_fraction: 1 };
const holiday = (date: string, more: Partial<Line> = ordinaryDay) => line(date, 'public_holiday_off', 8, more);
const worked = (date: string, more: Partial<Line> = ordinaryDay, hours = 8) => line(date, 'ordinary', hours, more);
const days = (n: number) => ({ code: '3601', quantity: n, amount: n * DAY_RATE, multiplier: null });

const makeDaily = async () => {
  await pool.query(`UPDATE payroll_employees SET pay_basis = 'daily', daily_rate = $2, hourly_rate = NULL, hours_per_day = 8 WHERE id = $1`,
    [state.employee, DAY_RATE]);
  await h.fx.recalculate(state.nov);
};

describe('a public holiday not worked', () => {
  it('on an ordinary weekday: an hourly employee gets the scheduled hours at 1x', async () => {
    const data = ok(await post(body([holiday('2026-11-02')])));
    expect(data).toMatchObject({ sent: 1, held: 0 });
    expect(await cells()).toEqual([{ code: '3601', quantity: 8, amount: 800, multiplier: null }]);
  });

  it('a monthly salary already pays it: nothing is written and nothing is held', async () => {
    await pool.query(`UPDATE payroll_employees SET pay_basis = 'monthly', hourly_rate = NULL WHERE id = $1`, [state.employee]);
    const data = ok(await post(body([holiday('2026-11-02'), holiday('2026-11-07', { ordinary_day: 'saturday', day_fraction: 1 })])));
    expect(data.workers![0]).toMatchObject({ status: 'sent', heldLines: [] });
    expect(await cells()).toEqual([]);
  });

  it.each([
    ['a Saturday', '2026-11-07', { ordinary_day: 'saturday', day_fraction: 1 } as Partial<Line>, /Saturday/],
    ['a part-timer', '2026-11-03', { ordinary_day: 'part_time', day_fraction: 1 } as Partial<Line>, /Part-time/],
    ['a line that does not say', '2026-11-03', {} as Partial<Line>, /did not say/],
  ])('%s is held with the reason', async (_name, date, more, reason) => {
    const data = ok(await post(body([holiday(date, more)])));
    expect(data).toMatchObject({ sent: 0, held: 1 });
    expect(heldOf(data)).toEqual([expect.objectContaining({ workDate: date, reason: expect.stringMatching(reason) })]);
    expect(await cells()).toEqual([]);
  });
});

describe('a day-paid worker', () => {
  beforeEach(makeDaily);

  it('a full approved day counts one day, worked or a holiday on an ordinary weekday', async () => {
    const data = ok(await post(body([worked('2026-11-02'), worked('2026-11-03', ordinaryDay, 4), holiday('2026-11-04')])));
    expect(data).toMatchObject({ sent: 1, held: 0 });
    expect(await cells()).toEqual([days(3)]);
  });

  it('part of a day, a Saturday, a part-timer and an unsaid day are held; the full days are sent', async () => {
    const data = ok(await post(body([
      worked('2026-11-02'), worked('2026-11-03', { ordinary_day: 'yes', day_fraction: 0.5 }, 4),
      worked('2026-11-04', { ordinary_day: 'yes', day_fraction: null }), worked('2026-11-05', { ordinary_day: 'part_time', day_fraction: 1 }),
      worked('2026-11-07', { ordinary_day: 'saturday', day_fraction: 1 }, 5),
    ])));
    expect(data.workers![0]).toMatchObject({ status: 'sent' });
    expect(heldOf(data).map((l) => [l.workDate, l.reason])).toEqual([
      ['2026-11-03', expect.stringMatching(/Part of a day/)], ['2026-11-04', expect.stringMatching(/full day/)],
      ['2026-11-05', expect.stringMatching(/Part-time/)], ['2026-11-07', expect.stringMatching(/Saturday/)],
    ]);
    expect(await cells()).toEqual([days(1)]);
  });

  it('overtime is sent beside the days, at the hourly rate of the day rate', async () => {
    ok(await post(body([worked('2026-11-02'), line('2026-11-02', 'overtime', 2)])));
    expect(await cells()).toEqual([days(1), { code: '3607', quantity: 2, amount: 300, multiplier: 1.5 }]);
  });

  it('a re-lock replaces the days, and the days that come off a held worker are said as days', async () => {
    ok(await post(body([worked('2026-11-02'), worked('2026-11-03')])));
    ok(await post(body([worked('2026-11-02')], 2)));
    expect(await cells()).toEqual([days(1)]);
    const data = ok(await post(body([worked('2026-11-02', { ordinary_day: 'part_time', day_fraction: 1 })], 3)));
    expect(data).toMatchObject({ sent: 0, held: 1 });
    expect(String(data.workers![0]!.reason)).toContain('1.00 days from the previous push were removed');
    expect(await cells()).toEqual([]);
  });
});

describe('a public holiday worked: 2x only where 2x meets BCEA s18', () => {
  const at = (date: string, hours: number, more: Partial<Line> = {}) => line(date, 'public_holiday', hours, { ordinary_day: 'yes', day_hours: 8, ...more });

  it('s18(2)(b): a full day is paid at 2x; s18(2)(b) and (3): a short shift and a 5 hour Saturday are held with the minimum', async () => {
    const data = ok(await post(body([at('2026-11-02', 8), at('2026-11-03', 4), at('2026-11-07', 5, { ordinary_day: 'saturday' })])));
    expect(heldOf(data).map((l) => [l.workDate, l.reason])).toEqual([
      ['2026-11-03', expect.stringMatching(/at least 16\.00 hours/)], ['2026-11-07', expect.stringMatching(/at least 13\.00 hours/)]]);
    expect(await cells()).toEqual([{ code: '3607', quantity: 8, amount: 1600, multiplier: 2 }]);
  });

  it('s18(2)(b): on a monthly salary nothing is put on top; the line is held with what payroll must add', async () => {
    await pool.query(`UPDATE payroll_employees SET pay_basis = 'monthly', hourly_rate = NULL WHERE id = $1`, [state.employee]);
    const data = ok(await post(body([at('2026-11-02', 8)])));
    expect(data).toMatchObject({ sent: 0, held: 1 });
    expect(heldOf(data)[0]!.reason).toMatch(/monthly salary.*at least 8\.00 hours' pay on top/);
    expect(await cells()).toEqual([]);
  });

  it('on a monthly salary the banner proposes what the holiday entry would add, and writes nothing', async () => {
    await pool.query(`UPDATE payroll_employees SET pay_basis = 'monthly', hourly_rate = NULL, hours_per_week = 40, hours_per_day = 8 WHERE id = $1`, [state.employee]);
    const basic = (await pool.query(`SELECT id FROM payroll_components WHERE company_id = $1 AND sars_source_code = '3601'`, [state.coA])).rows[0]!.id as string;
    await h.fx.addRow(basic, 20000, '2026-01-01', '2026-12-19', true);
    await h.fx.addRow(basic, 30000, '2026-12-20', null, true); // a raise after the holiday: not the rate of the 16th
    const dec = await calculatedRun(h.fx.call, 12);
    ok(await post(body([at('2026-12-16', 8)], 1, 'ff-week:2026-12-14', { start: '2026-12-14', end: '2026-12-20' })));
    const banner = (await h.held(dec)).body.data as unknown as { held: Array<{ lines: Array<{ proposal?: unknown }> }> };
    // R20 000 over 40 hours a week; one day of 8 hours on top, rounded once.
    expect(banner.held[0]!.lines[0]!.proposal).toEqual({ amount: 923.08, basis: expect.stringMatching(/8\.00 h added/) });
    expect(await cells()).toEqual([]);
  });
});

describe('holiday work is recorded on monthly runs only', () => {
  it('a weekly run proposes nothing and does not send payroll to an entry it does not have', async () => {
    await pool.query(`UPDATE payroll_employees SET pay_basis = 'monthly', pay_frequency = 'weekly', hourly_rate = NULL, hours_per_week = 40, hours_per_day = 8
                       WHERE id = $1`, [state.employee]);
    const basic = (await pool.query(`SELECT id FROM payroll_components WHERE company_id = $1 AND sars_source_code = '3601'`, [state.coA])).rows[0]!.id as string;
    await h.fx.addRow(basic, 5000, '2026-01-01', null, true);
    const made = await h.fx.call(createRun as Route, 'POST', '/api/payroll/runs', undefined, { body: { frequency: 'weekly', periodStart: '2026-12-14' } });
    expect(made.statusCode, JSON.stringify(made.body)).toBe(201);
    const week = String(made.body.data!.id);
    expect((await h.fx.recalculate(week)).statusCode).toBe(200);
    const sent = line('2026-12-16', 'public_holiday', 8, { ordinary_day: 'yes', day_hours: 8 });
    const data = ok(await post(body([sent], 1, 'ff-week:2026-12-14', { start: '2026-12-14', end: '2026-12-20' })));
    expect(heldOf(data)[0]!.reason).toMatch(/monthly pay run.*weekly or fortnightly/);
    const banner = (await h.held(week)).body.data as unknown as { held: Array<{ lines: Array<{ proposal?: unknown }> }> };
    expect(banner.held[0]!.lines).toHaveLength(1);
    expect(banner.held[0]!.lines[0]!.proposal).toBeUndefined();
  });
});

describe('hours are never written as days, nor days as hours', () => {
  it.each([
    ['hours meant for a day-paid worker', 'daily', 'hourly', /now paid by the day/],
    ['days meant for an hourly worker', 'hourly', 'daily', /now paid by the hour/],
  ] as const)('%s: the worker is held and the run is untouched', async (_name, is, read, why) => {
    if (is === 'daily') await makeDaily();
    stale.basis = read;
    const data = ok(await post(body([worked('2026-11-02')])));
    expect(data).toMatchObject({ sent: 0, held: 1 });
    expect(String(data.workers![0]!.reason)).toMatch(why);
    expect(await cells()).toEqual([]);
  });
});

describe('the company schedule standing in for shift or flexible staff', () => {
  it('counts the written lines that rest on it, for the run banner', async () => {
    await makeDaily();
    const assumed = { ...ordinaryDay, assumed_schedule: true };
    ok(await post(body([worked('2026-11-02', assumed), worked('2026-11-03', assumed), line('2026-11-02', 'overtime', 1, assumed)])));
    const banner = await h.held(state.nov);
    expect(banner.body.data).toEqual({ held: [], dismissed: [], onCompanySchedule: { workers: 1, lines: 2 }, assumedFullTime: [], idNotChecked: [] });
  });

  it('names a permanent worker taken as full-time once, over the weekly locks of one run', async () => {
    await makeDaily();
    const assumed = { ...ordinaryDay, assumed_full_time: true, assumed_schedule: true };
    ok(await post(body([worked('2026-11-02', assumed)])));
    ok(await post(body([worked('2026-11-09', assumed), worked('2026-11-10', assumed)], 1, 'ff-week:2026-11-09', { start: '2026-11-09', end: '2026-11-15' })));
    const banner = await h.held(state.nov);
    expect(banner.body.data).toEqual({
      held: [], dismissed: [], onCompanySchedule: { workers: 1, lines: 3 },
      assumedFullTime: [{ workerRef: 'ff-staff-1', workerName: 'Wanda Test', payrollCode: 'W301-1', employeeId: expect.any(String), lines: 3 }], idNotChecked: [],
    });
  });
});
