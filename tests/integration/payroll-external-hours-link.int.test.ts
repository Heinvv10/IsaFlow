/**
 * The stored link between a FibreFlow worker and an IsaFlow employee (#1662, plan ruling 6): it wins over the payroll code,
 * the ID numbers are checked at every push, a leaver is paid to the last working day, and a worker who becomes held has the
 * earlier hours taken off the draft run, with the number said on the banner. Fixture: payroll-external-hours.helpers.ts.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { externalHoursFixture } from './payroll-external-hours.helpers';
import { calculatedRun } from './w3-01-payroll.helpers';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
const h = externalHoursFixture(pool);
const { state, line, body, post, cells } = h;

beforeAll(h.fx.setUp);
beforeEach(h.each);
afterEach(h.drop);
afterAll(h.fx.tearDown);

const ok = (res: Awaited<ReturnType<typeof post>>) => { expect(res.statusCode, JSON.stringify(res.body)).toBe(200); return res.body.data!; };
const ordinary = (hours: number) => ({ code: '3601', quantity: hours, amount: hours * 100, multiplier: null });
const reasonOf = (data: ReturnType<typeof ok>, ref = 'ff-staff-1') => String(data.workers!.find((w) => w.workerRef === ref)!.reason);
const banner = async () => (await h.held(state.nov)).body.data!.held as Array<{ workerRef: string; reason: string | null; lines: Array<{ workDate: string }> }>;
const removed = (hours: string) => `${hours} hours from the previous push were removed; enter them by hand or fix the link.`;
const week = (more: Parameters<typeof line>[3] = {}) => ['2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06']
  .map((d) => line(d, 'ordinary', 8, more));
const leave = (lastDay: string) => pool.query(
  `UPDATE payroll_employees SET end_date = $2::date, status = 'terminated' WHERE id = $1`, [state.employee, lastDay]);

describe('the link holds', () => {
  it('a leaver is sent up to and including the last working day; later lines are held with the reason', async () => {
    await leave('2026-11-04');
    const data = ok(await post(body(week())));
    expect(data).toMatchObject({ sent: 1, held: 0 });
    expect(data.workers![0]!.heldLines).toEqual(['2026-11-05', '2026-11-06'].map((workDate) => ({
      workDate, hourType: 'ordinary', hours: 8, reason: expect.stringMatching(/last working day in IsaFlow \(2026-11-04\)/),
    })));
    expect(await cells()).toEqual([ordinary(24)]);
    expect((await banner())[0]!.lines.map((l) => l.workDate)).toEqual(['2026-11-05', '2026-11-06']);
  });

  it('a week wholly after the last working day reads held, not sent, and earlier hours come off', async () => {
    ok(await post(body(week())));
    await leave('2026-11-01');
    const data = ok(await post(body(week(), 2)));
    expect(data).toMatchObject({ sent: 0, held: 1 });
    expect(reasonOf(data)).toBe(`None of their hours were sent: each line says why. ${removed('40.00')}`);
    expect((await banner())[0]!.lines).toHaveLength(5);
    expect(await cells()).toEqual([]);
  });

  it('a week of leave only reads held, with each line and why', async () => {
    const data = ok(await post(body([line('2026-11-02', 'leave', 8), line('2026-11-03', 'sick', 8)])));
    expect(data).toMatchObject({ sent: 0, held: 1 });
    expect(data.workers![0]).toMatchObject({ status: 'held', reason: 'None of their hours were sent: each line says why.' });
    expect(data.workers![0]!.heldLines).toHaveLength(2);
    expect((await banner())[0]!.lines).toHaveLength(2);
  });
});

describe('everything is held', () => {
  it('when the final pay is already out: nothing is written and the reason names it', async () => {
    const october = await calculatedRun(h.fx.call, 10);
    await pool.query(`UPDATE payroll_run_lines SET component_breakdown = component_breakdown || $2::jsonb WHERE run_id = $1`,
      [october, JSON.stringify([{ componentId: 'synthetic:termination:leave', amount: 100 }])]);
    await pool.query(`UPDATE payroll_run_headers SET status = 'paid' WHERE id = $1`, [october]);
    await leave('2026-11-04');
    const data = ok(await post(body(week())));
    expect(data).toMatchObject({ sent: 0, held: 1 });
    expect(reasonOf(data)).toMatch(/final pay has already been paid/);
    expect(await cells()).toEqual([]);
  });

  it('when the run no longer includes them', async () => {
    await pool.query(`UPDATE payroll_employees SET status = 'inactive' WHERE id = $1`, [state.employee]);
    const data = ok(await post(body(week())));
    expect(data).toMatchObject({ sent: 0, held: 1 });
    expect(reasonOf(data)).toContain('Not on the monthly pay run');
    expect(await cells()).toEqual([]);
  });
});

describe('the link no longer holds: held, and the earlier hours come off the draft run', () => {
  it('the ID numbers differ after the match; the banner keeps saying how many hours came off', async () => {
    await h.makeHourly(state.employee, { idNumber: '8001015009087' });
    const id = { id_number: '8001015009087' };
    ok(await post(body([line('2026-11-02', 'ordinary', 8, id)])));
    await pool.query(`UPDATE payroll_employees SET id_number = '9001015009086' WHERE id = $1`, [state.employee]);
    const data = ok(await post(body([line('2026-11-02', 'ordinary', 8, id)], 2)));
    expect(data).toMatchObject({ sent: 0, held: 1 });
    expect(reasonOf(data)).toMatch(/passport number/);
    expect(reasonOf(data)).toContain(removed('8.00'));
    expect(await cells()).toEqual([]);
    expect((await banner())[0]!.reason).toContain(removed('8.00'));
    // Locked again while still held: nothing more comes off, and the banner still shows what did.
    ok(await post(body([line('2026-11-02', 'ordinary', 7, id)], 3)));
    expect((await banner())[0]!.reason).toContain(removed('8.00'));
  });

  it('the stored link was deleted: held, not matched again by its code', async () => {
    ok(await post(body([line('2026-11-02', 'ordinary', 8)])));
    await pool.query('DELETE FROM payroll_external_employee_links WHERE company_id = $1', [state.coA]);
    const data = ok(await post(body([line('2026-11-02', 'ordinary', 8)], 2)));
    expect(data).toMatchObject({ sent: 0, held: 1 });
    expect(reasonOf(data)).toMatch(/link .* is gone/);
    expect(reasonOf(data)).toContain(removed('8.00'));
    expect(await cells()).toEqual([]);
    expect(await h.links()).toEqual([]);
  });

  it('a second FibreFlow worker reaching a linked employee holds BOTH', async () => {
    ok(await post(body([line('2026-11-02', 'ordinary', 8)])));
    const data = ok(await post(body([line('2026-11-02', 'ordinary', 8), line('2026-11-03', 'ordinary', 8, { worker_ref: 'ff-9' })], 2)));
    expect(data).toMatchObject({ sent: 0, held: 2 });
    for (const ref of ['ff-staff-1', 'ff-9']) expect(reasonOf(data, ref)).toMatch(/Two FibreFlow workers/);
    expect(reasonOf(data)).toContain(removed('8.00'));
    expect(reasonOf(data, 'ff-9')).not.toContain('removed');
    expect(await cells()).toEqual([]);
  });
});
