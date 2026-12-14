/**
 * Wave 7 AD1 (W6 part 1; migration 1063): every pay run status write goes through one SECURITY DEFINER per transition,
 * which re-checks the caller, the actor it names and the state rule in SQL. Disposable fixture (rig ->
 * assertDisposable), two tenants (B at 10x, a later pay month).
 *
 *  - each transition through the real route (calculate, approve, reopen, mark paid, regular cancel, draft delete) and,
 *    for the two off-cycle ones, through the function as app_user;
 *  - a forged transition (wrong state, wrong company, no session user, a role that may not write, a forged actor) is
 *    refused in SQL with nothing written;
 *  - the header triggers still bind inside the definers (1053's payment evidence), and the definer's marker is put back;
 *  - EXECUTE: app_user on the eight definers, nobody on the helpers, never PUBLIC;
 *  - old colour: app_user still writes the status directly (AD1 revokes nothing; AD2 does).
 */
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import markPaid from '../../pages/api/payroll/runs/[id]/mark-paid';
import cancel from '../../pages/api/payroll/runs/[id]/cancel';
import runDetail from '../../pages/api/payroll/runs/[id]';
import { todayInSast } from '@/lib/saDateParser';
import { rig, type Route } from './brkr.helpers';
import { approvedRun, cleanup, type R } from './payroll-bank-file.helpers';

let a: R;
let b: R;
const TODAY = todayInSast();
const ZERO = '00000000-0000-4000-8000-000000000000';

type Session = { company?: string | null; user?: string | null };

/** As app_user under RLS, with the session withAuth sets (a company and a user), unless `s` says otherwise. */
async function asApp<T>(r: R, fn: (c: Client) => Promise<T>, s: Session = {}): Promise<T> {
  const c = new Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  try {
    await c.query('BEGIN');
    await c.query('SET LOCAL ROLE app_user');
    const user = s.user === undefined ? r.admin : s.user;
    const company = s.company === undefined ? r.company : s.company;
    if (user) await c.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: user, role: 'authenticated' })]);
    if (company) await c.query("SELECT set_config('app.current_company_id', $1, true)", [company]);
    const out = await fn(c);
    await c.query('COMMIT');
    return out;
  } catch (err) {
    await c.query('ROLLBACK');
    throw err;
  } finally { await c.end(); }
}

const row = async (r: R, id: string) => (await r.pool.query('SELECT * FROM payroll_run_headers WHERE id = $1', [id])).rows[0] ?? null;

/** Refused in SQL with `code`; the header is exactly as before (or still absent). */
async function refused(r: R, id: string, text: string, params: unknown[], code: string, s: Session = {}): Promise<void> {
  const before = await row(r, id);
  const err = await asApp(r, (c) => c.query(text, params), s).then(() => null, (e: { code?: string; message?: string }) => e);
  expect(err?.code, `${text}: ${err?.message ?? 'not refused'}`).toBe(code);
  expect(await row(r, id)).toEqual(before);
}

/** An off-cycle bonus header for (month), straight in (the off-cycle route needs a 3605 earning; the header is enough). */
async function offCycle(r: R, month: number, status = 'draft'): Promise<string> {
  const end = new Date(Date.UTC(2026, month, 0)).toISOString().slice(0, 10);
  return String((await r.pool.query(
    `INSERT INTO payroll_run_headers (company_id, period_month, period_year, pay_frequency, run_kind, off_cycle_reason,
       period_start, period_end, run_date, status, created_by)
     VALUES ($1, $2, 2026, 'monthly', 'off_cycle', 'bonus', $3::date, $4::date, $4::date, $5, $6) RETURNING id`,
    [r.company, month, `2026-${String(month).padStart(2, '0')}-01`, end, status, r.admin])).rows[0]!.id);
}

beforeAll(async () => {
  a = await rig('w7-ad1-a');
  b = await rig('w7-ad1-b');
  await a.setup();
  await b.setup();
  await a.employee(25000);
  await b.employee(250000);
}, 240_000);
afterAll(async () => {
  if (b) await cleanup(b);
  if (a) await cleanup(a);
}, 120_000);

describe('each transition through its definer', () => {
  it('calculate, approve (approver = the decider), reopen (history grows), approve again, mark paid', async () => {
    const id = await approvedRun(a, 1);
    let h = await row(a, id);
    expect(h).toMatchObject({ status: 'approved', approved_by: a.approver, prepared_by: a.admin });
    expect(h.approved_at).not.toBeNull();
    expect((await a.api.reopen(id)).statusCode).toBe(200);
    h = await row(a, id);
    expect(h).toMatchObject({ status: 'calculated', approved_by: null, approved_at: null, approval_plan_hash: null });
    expect(String(h.approval_history)).not.toBe('{}');
    expect(h.approved_taxed_employees).toHaveLength(1);
    expect((await a.api.calculate(id)).statusCode).toBe(200);
    await a.authorise(id);
    expect((await a.api.approve(id)).statusCode).toBe(200);
    const res = await a.call(markPaid as Route, 'POST', `/api/payroll/runs/${id}/mark-paid`, id, { body: { reference: 'AD1 EFT', paidOn: TODAY } });
    expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
    expect(await row(a, id)).toMatchObject({ status: 'paid', paid_by: a.admin, paid_reference: 'AD1 EFT' });
  }, 240_000);

  it('the second tenant at 10x, a later month: its own run only', async () => {
    const id = await approvedRun(b, 6);
    const h = await row(b, id);
    expect(h).toMatchObject({ status: 'approved', company_id: b.company });
    expect(Number(h.total_gross)).toBe(250000);
    // A's session cannot touch it through any definer.
    await refused(a, id, 'SELECT * FROM payroll_run_reopen($1, $2)', [b.company, id], 'PR001');
    await refused(a, id, 'SELECT * FROM payroll_run_reopen($1, $2)', [a.company, id], 'PR003');
  }, 240_000);

  it('a calculated regular run is cancelled (deleted) and a never-calculated draft is deleted', async () => {
    // Created and costed, never put up for approval (calculatedRun also clears it, which cancel refuses).
    const calc = String((await a.api.createRun(2)).body.data!.id);
    expect((await a.api.calculate(calc)).statusCode).toBe(200);
    const res = await a.call(cancel as Route, 'POST', `/api/payroll/runs/${calc}/cancel`, calc, { body: {} });
    expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
    expect(await row(a, calc)).toBeNull();
    const made = await a.api.createRun(3);
    const draft = String(made.body.data!.id);
    const del = await a.call(runDetail as Route, 'DELETE', `/api/payroll/runs/${draft}`, draft);
    expect(del.statusCode, JSON.stringify(del.body)).toBe(200);
    expect(await row(a, draft)).toBeNull();
  }, 240_000);

  it('the off-cycle transitions as app_user: back to draft, then cancelled with cancelled_by the caller', async () => {
    const id = await offCycle(a, 4, 'calculated');
    await asApp(a, (c) => c.query('SELECT * FROM payroll_run_reset_off_cycle_draft($1, $2)', [a.company, id]));
    expect(await row(a, id)).toMatchObject({ status: 'draft' });
    expect(Number((await row(a, id)).total_gross)).toBe(0);
    const out = (await asApp(a, (c) => c.query('SELECT * FROM payroll_run_cancel_off_cycle($1, $2, $3)', [a.company, id, a.admin]))).rows[0];
    expect(out).toMatchObject({ id, status: 'cancelled', cancelled_by: a.admin });
    expect((await row(a, id)).cancelled_at).not.toBeNull();
  }, 120_000);
});

describe('a forged transition is refused in SQL, nothing written', () => {
  it('the state rule of every transition', async () => {
    const approved = await approvedRun(a, 5);
    const calc = await a.calculatedRun(7);
    const regularDraft = String((await a.api.createRun(8)).body.data!.id);
    const off = await offCycle(a, 9);
    const t = [a.company];
    await refused(a, approved, 'SELECT * FROM payroll_run_set_calculated($1,$2,1,0,0,0,0,1,1,NULL,1)', [...t, approved], 'PR003');
    await refused(a, calc, 'SELECT * FROM payroll_run_reopen($1, $2)', [...t, calc], 'PR003');
    await refused(a, calc, "SELECT * FROM payroll_run_mark_paid($1, $2, $3, 'X', CURRENT_DATE)", [...t, calc, a.admin], 'PR003');
    await refused(a, calc, 'SELECT payroll_run_delete_draft($1, $2)', [...t, calc], 'PR003');
    await refused(a, calc, 'SELECT * FROM payroll_run_cancel_off_cycle($1, $2, $3)', [...t, calc, a.admin], 'PR003');
    await refused(a, calc, 'SELECT * FROM payroll_run_reset_off_cycle_draft($1, $2)', [...t, calc], 'PR003');
    await refused(a, approved, 'SELECT payroll_run_cancel_regular($1, $2)', [...t, approved], 'PR003');
    // Costed, never put up for approval: only its lines (still there) stop a cancel.
    const bare = String((await a.api.createRun(6)).body.data!.id);
    expect((await a.api.calculate(bare)).statusCode).toBe(200);
    await refused(a, bare, 'SELECT payroll_run_cancel_regular($1, $2)', [...t, bare], 'PR003');
    // A regular draft (no lines, no request): not an off-cycle run, so neither off-cycle transition takes it.
    await refused(a, regularDraft, 'SELECT * FROM payroll_run_cancel_off_cycle($1, $2, $3)', [...t, regularDraft, a.admin], 'PR003');
    await refused(a, regularDraft, 'SELECT * FROM payroll_run_reset_off_cycle_draft($1, $2)', [...t, regularDraft], 'PR003');
    await refused(a, off, 'SELECT payroll_run_cancel_regular($1, $2)', [...t, off], 'PR003');
    await refused(a, approved, "SELECT * FROM payroll_run_approve($1, $2, $3, 'h')", [...t, approved, a.admin], 'PR003'); // has a journal
    await refused(a, calc, 'SELECT * FROM payroll_run_approve($1, $2, $3, NULL)', [...t, calc, a.admin], 'PR003');
    await refused(a, ZERO, 'SELECT * FROM payroll_run_reopen($1, $2)', [...t, ZERO], 'PR003');
    // A paid run is not reopened; a cancelled one is not approved or recalculated.
    await a.call(markPaid as Route, 'POST', `/api/payroll/runs/${approved}/mark-paid`, approved, { body: { reference: 'P', paidOn: TODAY } });
    expect((await row(a, approved)).status).toBe('paid');
    await refused(a, approved, 'SELECT * FROM payroll_run_reopen($1, $2)', [...t, approved], 'PR003');
    await refused(a, approved, "SELECT * FROM payroll_run_mark_paid($1, $2, $3, 'AGAIN', CURRENT_DATE)", [...t, approved, a.admin], 'PR003');
    await asApp(a, (c) => c.query('SELECT * FROM payroll_run_cancel_off_cycle($1, $2, $3)', [a.company, off, a.admin]));
    await refused(a, off, "SELECT * FROM payroll_run_approve($1, $2, $3, 'h')", [...t, off, a.admin], 'PR003');
    await refused(a, off, 'SELECT * FROM payroll_run_set_calculated($1,$2,1,0,0,0,0,1,1,NULL,1)', [...t, off], 'PR003');
    // A draft put up for approval is not deleted.
    await a.pool.query(`INSERT INTO approval_requests (company_id, document_type, document_id, requested_by, status)
                        VALUES ($1, 'pay_run', $2, $3, 'rejected')`, [a.company, regularDraft, a.admin]);
    await refused(a, regularDraft, 'SELECT payroll_run_delete_draft($1, $2)', [...t, regularDraft], 'PR003');
  }, 300_000);

  it('the caller: another company, no session user, a role that may not write, a non-member, a forged actor', async () => {
    const calc = await a.calculatedRun(10);
    const reset = 'SELECT * FROM payroll_run_set_calculated($1,$2,1,0,0,0,0,1,1,$3,1)';
    await refused(a, calc, reset, [a.company, calc, null], 'PR001', { company: b.company });
    await refused(a, calc, reset, [a.company, calc, null], 'PR001', { company: null });
    await refused(a, calc, reset, [a.company, calc, null], 'PR001', { user: null });
    const viewer = await a.addUser('viewer');
    await refused(a, calc, reset, [a.company, calc, null], 'PR002', { user: viewer });
    await refused(a, calc, reset, [a.company, calc, null], 'PR002', { user: b.admin });
    // Actors: a preparer who is neither the caller nor the creator; an approver who decided no request for this plan.
    await refused(a, calc, reset, [a.company, calc, a.approver], 'PR001');
    await refused(a, calc, "SELECT * FROM payroll_run_approve($1, $2, $3, 'not-the-plan')", [a.company, calc, a.approver], 'PR001');
    const approved = await approvedRun(a, 11);
    await refused(a, approved, "SELECT * FROM payroll_run_mark_paid($1, $2, $3, 'X', CURRENT_DATE)", [a.company, approved, a.approver], 'PR001');
    // Matched without case, as the session's subject is.
    const out = await asApp(a, (c) => c.query(reset, [a.company, calc, a.admin.toUpperCase()]));
    expect(out.rows[0]).toMatchObject({ status: 'calculated' });
  }, 300_000);
});

describe('the triggers still bind inside the definers', () => {
  it('1053: mark paid with no reference and no confirmed bank file is refused by the evidence trigger', async () => {
    const id = await approvedRun(a, 12);
    await refused(a, id, 'SELECT * FROM payroll_run_mark_paid($1, $2, $3, NULL, CURRENT_DATE)', [a.company, id, a.admin], '23514');
  }, 240_000);

  it('the marker is on only inside a definer, and put back as it was', async () => {
    const id = await offCycle(a, 3, 'calculated');
    const seen = await asApp(a, async (c) => {
      await c.query("SELECT set_config('app.payroll_run_status_definer', 'before', true)");
      await c.query('SELECT * FROM payroll_run_reset_off_cycle_draft($1, $2)', [a.company, id]);
      return (await c.query("SELECT current_setting('app.payroll_run_status_definer', true) AS v")).rows[0]!.v;
    });
    expect(seen).toBe('before');
    // As the table's owner (a trusted restore identity, 999x) payroll_run_trusted_restore says yes, except while marked.
    const c = await a.pool.connect();
    try {
      await c.query('BEGIN');
      expect((await c.query("SELECT payroll_run_trusted_restore('payroll_run_headers') AS t")).rows[0]!.t).toBe(true);
      await c.query("SELECT set_config('app.payroll_run_status_definer', 'on', true)");
      expect((await c.query("SELECT payroll_run_trusted_restore('payroll_run_headers') AS t")).rows[0]!.t).toBe(false);
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  }, 120_000);
});

describe('privileges', () => {
  const DEFINERS = [
    'payroll_run_set_calculated(uuid,uuid,numeric,numeric,numeric,numeric,numeric,numeric,integer,text,integer)',
    'payroll_run_approve(uuid,uuid,text,text)', 'payroll_run_reopen(uuid,uuid)', 'payroll_run_mark_paid(uuid,uuid,text,text,date)',
    'payroll_run_cancel_off_cycle(uuid,uuid,text)', 'payroll_run_reset_off_cycle_draft(uuid,uuid)',
    'payroll_run_delete_draft(uuid,uuid)', 'payroll_run_cancel_regular(uuid,uuid)'];
  const HELPERS = ['payroll_run_status_caller_bypasses()', 'payroll_run_status_assert_caller(uuid,text)', 'payroll_run_status_definer_enter()'];

  it('EXECUTE: app_user on the definers only, PUBLIC on none; each definer registered with its hash, owned by migration_admin', async () => {
    for (const fn of [...DEFINERS, ...HELPERS]) {
      const q = (await a.pool.query(
        `SELECT has_function_privilege('app_user', $1, 'EXECUTE') AS app, has_function_privilege('public', $1, 'EXECUTE') AS pub,
                pg_get_userbyid(p.proowner) AS owner, p.prosecdef AS definer,
                EXISTS (SELECT 1 FROM app_definer_reviews r WHERE r.signature = $2 AND r.body_md5 = app_definer_hash(p.oid)) AS registered
           FROM pg_proc p WHERE p.oid = $1::regprocedure`, [`public.${fn}`, fn])).rows[0]!;
      const isDefiner = DEFINERS.includes(fn);
      expect({ fn, ...q }).toEqual({ fn, app: isDefiner, pub: false, owner: 'migration_admin', definer: isDefiner, registered: isDefiner });
    }
  });

  it('old colour: app_user still writes the status directly (AD2 revokes it)', async () => {
    const calc = await a.calculatedRun(1, 2027);
    const n = await asApp(a, async (c) => {
      const res = await c.query("UPDATE payroll_run_headers SET status = 'draft' WHERE id = $1 AND company_id = $2", [calc, a.company]);
      await c.query('ROLLBACK');
      await c.query('BEGIN');
      return res.rowCount;
    });
    expect(n).toBe(1);
    expect((await row(a, calc)).status).toBe('calculated');
  }, 240_000);
});
