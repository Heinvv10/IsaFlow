/**
 * "Link again" (#1662): a worker whose stored link to an employee is gone is linked again by a person. Where FibreFlow and
 * IsaFlow both have an ID or passport number they must agree; where either has none the person confirms who it is and says
 * why, and the worker stays marked until a later push's number agrees. No copy of a number is kept.
 * Fixture: payroll-external-hours.helpers.ts.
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
const OTHER = '9001015009086';

beforeAll(h.fx.setUp);
beforeEach(h.each);
afterEach(h.drop);
afterAll(h.fx.tearDown);

const ok = (res: Awaited<ReturnType<typeof post>>) => { expect(res.statusCode, JSON.stringify(res.body)).toBe(200); return res.body.data!; };
const monday = (idNumber: string | null = ID) => [line('2026-11-02', 'ordinary', 8, { id_number: idNumber })];
type Extra = { confirmed?: boolean; reason?: string; user?: string; workerRef?: string };
const relink = (employeeNumber: string, { user, workerRef, ...extra }: Extra = {}) => h.fx.call(
  runHeld as Route, 'POST', `/api/payroll/runs/${state.nov}/external-hours`, state.nov,
  { user, body: { workerRef: workerRef ?? 'ff-staff-1', employeeNumber, ...extra } });
const SURE = { confirmed: true, reason: 'Same person, seen on site' };
type Seen = { held: Array<{ link: string | null }>; idNotChecked: Array<{ workerRef: string; employeeId: string; employeeNumber: string }> };
const seen = async () => (await h.held(state.nov)).body.data as unknown as Seen;
const marked = async () => (await seen()).idNotChecked.map((w) => w.workerRef);
const audits = async () => (await pool.query(
  `SELECT entity_ref, entity_id::text AS entity_id, user_id::text AS user_id, changes FROM audit_log
    WHERE company_id = $1 AND entity_type = 'payroll_external_link'`, [state.coA])).rows;
const loseLink = async (idNumber: string | null = ID) => {
  ok(await post(body(monday(idNumber))));
  await pool.query('DELETE FROM payroll_external_employee_links WHERE company_id = $1', [state.coA]);
  expect(ok(await post(body(monday(idNumber), 2)))).toMatchObject({ sent: 0, held: 1 });
};
const setId = (idNumber: string | null, passport: string | null = null) => pool.query(
  'UPDATE payroll_employees SET id_number = $2, passport_number = $3 WHERE id = $1', [state.employee, idNumber, passport]);
const another = async (number: string, idNumber: string | null) => (await pool.query(
  `INSERT INTO payroll_employees (company_id, employee_number, first_name, last_name, start_date, date_of_birth, id_number)
   VALUES ($1, $2, 'Other', 'Person', '2020-01-01', '1985-01-01', $3) RETURNING id`, [state.coA, number, idNumber])).rows[0]!.id as string;
const refusedWith = async (res: Awaited<ReturnType<typeof relink>>, message: RegExp) => {
  expect(res.statusCode, JSON.stringify(res.body)).toBeGreaterThanOrEqual(400);
  expect(res.body.error!.message).toMatch(message);
  expect(JSON.stringify(res.body)).not.toMatch(/\d{13}/);
  expect([await links(), await audits()]).toEqual([[], []]);
};

describe('link again: both sides have a number', () => {
  it('agreeing numbers link at once, unmarked, with who did it on record', async () => {
    await setId(ID);
    await loseLink();
    expect((await seen()).held[0]).toMatchObject({ workerRef: 'ff-staff-1', link: 'missing' });
    const res = await relink('W301-1');
    expect(res.body.data).toEqual({ linked: true, employeeNumber: 'W301-1', employeeName: 'Wanda Test', idNumberChecked: true });
    expect(await links()).toEqual([{ external_ref: 'ff-staff-1', employee_id: state.employee }]);
    expect(await audits()).toEqual([expect.objectContaining({ entity_ref: 'W301-1', entity_id: state.employee, user_id: h.fx.admin })]);
    expect(await marked()).toEqual([]);
    expect((await seen()).held[0]).toMatchObject({ link: 'relinked' });
    expect(ok(await post(body(monday(), 3)))).toMatchObject({ sent: 1, held: 0 });
    expect(await cells()).toEqual([{ code: '3601', quantity: 8, amount: 800, multiplier: null }]);
  });

  it('different numbers refuse, confirmed or not', async () => {
    await loseLink();
    await setId(OTHER);
    await refusedWith(await relink('W301-1'), /not the one on employee W301-1/);
    await refusedWith(await relink('W301-1', SURE), /not the one on employee W301-1/);
  });

  it('a later push without a number does not make the check pass', async () => {
    ok(await post(body(monday(ID))));
    await pool.query('DELETE FROM payroll_external_employee_links WHERE company_id = $1', [state.coA]);
    expect(ok(await post(body(monday(null), 2)))).toMatchObject({ held: 1 });
    await setId(OTHER);
    await refusedWith(await relink('W301-1', SURE), /not the one on employee W301-1/);
  });

  it('a number that belongs to another employee refuses an employee with none', async () => {
    await another('E-ID', ID);
    await setId(null);
    ok(await post(body([line('2026-11-02', 'ordinary', 8, { id_number: ID, payroll_code: null })])));
    await pool.query(`INSERT INTO payroll_external_hours_pushes (company_id, source, external_lock_id, version, period_start, period_end, payload_sha256, result)
      VALUES ($1, 'fibreflow', 'ff-week:old', 1, '2026-11-02', '2026-11-08', repeat('0', 64), '{}')`, [state.coA]);
    await pool.query(`INSERT INTO payroll_external_hours_workers (push_id, company_id, worker_ref, worker_name, employee_id, status)
      SELECT id, company_id, 'ff-staff-1', 'Wanda Test', $2, 'sent' FROM payroll_external_hours_pushes WHERE company_id = $1 AND external_lock_id = 'ff-week:old'`, [state.coA, state.employee]);
    await refusedWith(await relink('W301-1', SURE), /belongs to another employee/);
  });

  it('a passport number is compared without spaces or case', async () => {
    await setId(null, 'ab 123 456');
    await loseLink('AB123456');
    expect((await relink('W301-1')).body.data).toMatchObject({ linked: true, idNumberChecked: true });
  });

  it('a different passport number refuses', async () => {
    await loseLink('ab 123456');
    await setId(null, 'AB999999');
    await refusedWith(await relink('W301-1', SURE), /not the one on employee W301-1/);
  });

  it('the first push compares passports the same way', async () => {
    await setId(null, 'AB999999');
    expect(ok(await post(body(monday('AB123456'))))).toMatchObject({ sent: 0, held: 1 });
    expect(ok(await post(body(monday('ab 999 999'), 2)))).toMatchObject({ sent: 1, held: 0 });
  });
});

describe('a number the push itself cannot be trusted on', () => {
  const sent = async (idNumber: string, version: number) => ok(await post(body(monday(idNumber), version))) as { sent: number; held: number; workers?: unknown };
  const reason = async () => JSON.stringify((await seen()).held);

  it('holds a worker whose number belongs to another employee, though their own has none', async () => {
    await another('E-ID', ID);
    expect(await sent(ID, 1)).toMatchObject({ sent: 0, held: 1 });
    expect(await reason()).toMatch(/belongs to another employee/);
    expect(await cells()).toEqual([]);
  });

  it('compares a hyphenated number as the number it is', async () => {
    await setId(ID); // the column holds 13 characters, so the separators arrive from FibreFlow
    expect(await sent('800101-5009-087', 1)).toMatchObject({ sent: 1, held: 0 });
    await setId(OTHER);
    expect(await sent('800101-5009-087', 2)).toMatchObject({ sent: 0, held: 1 });
  });

  it('holds a malformed ID number instead of taking it for a passport', async () => {
    await setId(ID);
    expect(await sent('800101500908', 1)).toMatchObject({ sent: 0, held: 1 });
    expect(await reason()).toMatch(/does not match/);
    // Called a passport, another 13 digit number is still an ID number: as a passport it would compare with nothing and pass.
    const asPassport = line('2026-11-02', 'ordinary', 8, { id_number: OTHER, id_kind: 'passport' });
    expect(ok(await post(body([asPassport], 2)))).toMatchObject({ sent: 0, held: 1 });
  });

  it('holds a number that is nearly an ID number even where IsaFlow has none to compare it with', async () => {
    await setId(null);
    expect(await sent('800101500908', 1)).toMatchObject({ sent: 0, held: 1 });
    expect(await reason()).toMatch(/not 13 digits/);
  });

  it('refuses a line with a number and no word on its kind', async () => {
    const res = await post(body([line('2026-11-02', 'ordinary', 8, { id_number: ID, id_kind: null })]));
    expect([res.statusCode, /id_kind/.test(JSON.stringify(res.body))], JSON.stringify(res.body)).toEqual([400, true]);
  });

  it.each([
    ['changed', () => setId(OTHER)],
    ['removed', () => setId(null)],
    ['changed and changed back', async () => { await setId(OTHER); await setId(ID); }],
  ])('asks for the confirmation when the employee\'s number was %s after the push that compared it', async (_how, change) => {
    await setId(ID);
    await loseLink();
    await change();
    expect((await relink('W301-1')).body.data).toMatchObject({ linked: false, idNumberChecked: false });
    expect((await relink('W301-1', SURE)).body.data).toMatchObject({ linked: true, idNumberChecked: false });
    expect(await marked()).toEqual(['ff-staff-1']);
  });
});

describe('link again: a number is missing on either side', () => {
  it.each([
    ['FibreFlow sent none', () => setId(ID), null],
    ['IsaFlow has none', () => setId(null), ID],
  ])('%s: nothing is linked without the confirmation and a reason', async (_name, arrange, sent) => {
    await arrange();
    await loseLink(sent);
    for (const extra of [{}, { confirmed: true }, { reason: 'Same person' }]) {
      const res = await relink('W301-1', extra);
      expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
      expect(res.body.data).toEqual({ linked: false, employeeNumber: 'W301-1', employeeName: 'Wanda Test', idNumberChecked: false });
    }
    expect([await links(), await audits()]).toEqual([[], []]);
    expect((await relink('W301-1', SURE)).body.data).toMatchObject({ linked: true, idNumberChecked: false });
    const [audit] = await audits();
    expect(audit).toMatchObject({ user_id: h.fx.admin, entity_ref: 'W301-1' });
    expect(JSON.stringify(audit.changes)).toContain('no ID check');
    expect(JSON.stringify(audit.changes)).toContain(SURE.reason);
  });

  it('a reason holding an ID or passport number is refused', async () => {
    await setId(null, 'AB123456');
    await loseLink(null);
    for (const reason of ['ID 800101 5009 087 checked', 'passport ab 123456 seen']) {
      await refusedWith(await relink('W301-1', { confirmed: true, reason }), /Leave ID and passport numbers out/);
    }
  });

  it('the worker stays named on every push until a number agrees, and a different one holds the hours', async () => {
    await setId(null);
    await loseLink(ID);
    await relink('W301-1', SURE);
    expect(await marked()).toEqual(['ff-staff-1']);
    expect(ok(await post(body(monday(ID), 3)))).toMatchObject({ sent: 1 });
    expect(await marked()).toEqual(['ff-staff-1']);
    expect((await seen()).idNotChecked[0]).toMatchObject({ employeeId: state.employee, employeeNumber: 'W301-1' });
    await setId(OTHER);
    expect(ok(await post(body(monday(ID), 4)))).toMatchObject({ sent: 0, held: 1 });
    expect(await marked()).toEqual(['ff-staff-1']);
    await setId(ID);
    expect(ok(await post(body(monday(ID), 5)))).toMatchObject({ sent: 1 });
    expect(await marked()).toEqual([]);
  });
});

describe('what is kept and who may link', () => {
  it('no table holds a copy of a number FibreFlow sent', async () => {
    await setId(null);
    await loseLink(ID);
    await relink('W301-1', SURE);
    ok(await post(body(monday(ID), 3)));
    for (const table of ['payroll_external_hours_pushes', 'payroll_external_hours_workers', 'payroll_external_employee_links', 'audit_log']) {
      const found = await pool.query(`SELECT count(*)::int AS n FROM ${table} t WHERE t.company_id = $1 AND to_jsonb(t)::text LIKE '%' || $2 || '%'`, [state.coA, ID]);
      expect([table, found.rows[0].n]).toEqual([table, 0]);
    }
  });

  it('refuses a number no employee has, and a worker whose link is not missing', async () => {
    await setId(ID);
    await loseLink();
    expect((await relink('NOBODY')).statusCode).toBe(400);
    expect((await relink('W301-1', { workerRef: 'ff-never-seen' })).statusCode).toBe(409);
    expect((await relink('W301-1')).statusCode).toBe(200);
    expect((await relink('W301-1')).statusCode).toBe(409);
    expect(await links()).toHaveLength(1);
  });

  it('two users at once make one link for a worker, and one for an employee', async () => {
    await setId(ID);
    await loseLink();
    const same = await Promise.all([relink('W301-1'), relink('W301-1', { user: h.fx.approver })]);
    expect(same.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(await links()).toHaveLength(1);
    await expect(pool.query(`INSERT INTO payroll_external_employee_links (company_id, source, external_ref, employee_id)
      VALUES ($1, 'fibreflow', 'ff-staff-2', $2)`, [state.coA, state.employee])).rejects.toMatchObject({ constraint: 'payroll_external_employee_links_employee_uq' });
    await expect(pool.query(`INSERT INTO payroll_external_employee_links (company_id, source, external_ref, employee_id)
      VALUES ($1, 'fibreflow', 'ff-staff-1', $2)`, [state.coA, await another('E-2', null)])).rejects.toMatchObject({ constraint: 'payroll_external_employee_links_ref_uq' });
  });

  it('a user without payroll write cannot link', async () => {
    await loseLink();
    expect((await relink('W301-1', { user: h.fx.viewer })).statusCode).toBe(403);
    expect(await links()).toEqual([]);
  });
});
