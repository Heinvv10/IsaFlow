/**
 * "Link again" (#1662): a worker whose stored link to an employee is gone is linked again by a person, with the ID numbers
 * compared and an audit row, and the next version of the week is sent. Fixture: payroll-external-hours.helpers.ts.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import runHeld from '../../pages/api/payroll/runs/[id]/external-hours';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { externalHoursFixture } from './payroll-external-hours.helpers';
import type { Route } from './w3-01-payroll.helpers';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
const h = externalHoursFixture(pool);
const { state, line, body, post, cells, links } = h;
const ID = '8001015009087';

beforeAll(h.fx.setUp);
beforeEach(h.each);
afterEach(h.drop);
afterAll(h.fx.tearDown);

const ok = (res: Awaited<ReturnType<typeof post>>) => { expect(res.statusCode, JSON.stringify(res.body)).toBe(200); return res.body.data!; };
const monday = () => [line('2026-11-02', 'ordinary', 8, { id_number: ID })];
const relink = (employeeNumber: string, opts: { user?: string; workerRef?: string } = {}) => h.fx.call(
  runHeld as Route, 'POST', `/api/payroll/runs/${state.nov}/external-hours`, state.nov,
  { user: opts.user, body: { workerRef: opts.workerRef ?? 'ff-staff-1', employeeNumber } });
const held = async () => (await h.held(state.nov)).body.data!.held as Array<{ workerRef: string; link: string | null }>;
const audits = async () => (await pool.query(
  `SELECT entity_ref, entity_id::text AS entity_id, changes FROM audit_log WHERE company_id = $1 AND entity_type = 'payroll_external_link'`, [state.coA])).rows;
/** The link is made by a first push, then lost; the next version holds the worker. */
const loseLink = async () => {
  ok(await post(body(monday())));
  await pool.query('DELETE FROM payroll_external_employee_links WHERE company_id = $1', [state.coA]);
  expect(ok(await post(body(monday(), 2)))).toMatchObject({ sent: 0, held: 1 });
};
const setId = (idNumber: string | null) => pool.query('UPDATE payroll_employees SET id_number = $2 WHERE id = $1', [state.employee, idNumber]);

describe('link again', () => {
  it('links the worker, records who and whether ID numbers were compared, and the next version is sent', async () => {
    await setId(ID);
    await loseLink();
    expect((await held())[0]).toMatchObject({ workerRef: 'ff-staff-1', link: 'missing' });
    const res = await relink('W301-1');
    expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data).toEqual({ employeeNumber: 'W301-1', employeeName: 'Wanda Test', idNumberChecked: true });
    expect(await links()).toEqual([{ external_ref: 'ff-staff-1', employee_id: state.employee }]);
    expect(await audits()).toEqual([expect.objectContaining({ entity_ref: 'W301-1', entity_id: state.employee })]);
    expect((await held())[0]).toMatchObject({ link: 'relinked' });
    expect(await cells()).toEqual([]);
    expect(ok(await post(body(monday(), 3)))).toMatchObject({ sent: 1, held: 0 });
    expect(await cells()).toEqual([{ code: '3601', quantity: 8, amount: 800, multiplier: null }]);
  });

  it('refuses an employee whose ID number is not the one FibreFlow sent, and writes nothing', async () => {
    await loseLink();
    await setId('9001015009086');
    const res = await relink('W301-1');
    expect(res.statusCode).toBe(409);
    expect(res.body.error!.message).toMatch(/ID number/);
    expect([await links(), await audits()]).toEqual([[], []]);
  });

  it('refuses a number no employee has, and a worker whose link is not missing', async () => {
    await loseLink();
    expect((await relink('NOBODY')).statusCode).toBe(400);
    expect((await relink('W301-1', { workerRef: 'ff-never-seen' })).statusCode).toBe(409);
    expect((await relink('W301-1')).statusCode).toBe(200);
    expect((await relink('W301-1')).statusCode).toBe(409);
    expect(await links()).toHaveLength(1);
  });

  it('a user without payroll write cannot link', async () => {
    await loseLink();
    expect((await relink('W301-1', { user: h.fx.viewer })).statusCode).toBe(403);
    expect(await links()).toEqual([]);
  });
});
