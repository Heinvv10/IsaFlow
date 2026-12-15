/**
 * Wave 7 AD2 (W6 part 2; migration 1066; F14): app_user holds UPDATE on exactly the four payroll_run_headers columns
 * the application writes directly (APP_WRITES), and no DELETE; the 1063 definers (owned by migration_admin) still do
 * every transition. The breaker's direct-write and insert-status cases are in w7-ad2-breaker.int.test.ts. Disposable fixture (rig -> assertDisposable), two tenants (B at 10x, a
 * later month).
 *
 *  - privileges: information_schema.column_privileges and has_*_privilege for every runtime role;
 *  - a direct UPDATE of status or approval_history, or a DELETE, as app_user: 42501, nothing written;
 *  - an UPDATE of an APP_WRITES column still works, inside its own tenant only;
 *  - SELECT ... FOR UPDATE (and FOR NO KEY UPDATE, FOR SHARE, FOR UPDATE OF h over a join) still locks as app_user;
 *  - every transition through its real route (withAuth runs it as app_user): calculate, approve, reopen, mark paid,
 *    regular cancel, draft delete, off-cycle amount change (back to draft) and off-cycle cancel.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Client } from 'pg';
import markPaid from '../../pages/api/payroll/runs/[id]/mark-paid';
import cancel from '../../pages/api/payroll/runs/[id]/cancel';
import runDetail from '../../pages/api/payroll/runs/[id]';
import offCycle from '../../pages/api/payroll/runs/off-cycle';
import amounts from '../../pages/api/payroll/runs/[id]/off-cycle-amounts';
import { todayInSast } from '@/lib/saDateParser';
import { rig, type Route } from './brkr.helpers';
import { approvedRun, cleanup, type R } from './payroll-bank-file.helpers';
import { asApp, refused, row } from './w7-ad1.helpers';

const TABLE = 'public.payroll_run_headers';
/** The only columns app code updates directly (census in 1066's header and the PR). */
const APP_WRITES = ['approval_plan_hash', 'approved_taxed_employees', 'journal_entry_id', 'updated_at'];
const RUNTIME = ['app_user', 'app_service', 'isaflow_app', 'isaflow_service'];

let a: R;
let b: R;
let mid = '';
let bonus = '';

beforeAll(async () => {
  a = await rig('w7-ad2-a');
  b = await rig('w7-ad2-b');
  await a.setup();
  await b.setup();
  mid = (await a.employee(25000)).employee;
  await b.employee(250000);
  bonus = String((await a.pool.query(`INSERT INTO payroll_components (company_id, name, sars_source_code, component_type)
    VALUES ($1, 'Annual bonus', '3605', 'earning') RETURNING id`, [a.company])).rows[0].id);
}, 240_000);
afterAll(async () => {
  for (const r of [b, a]) {
    if (!r) continue;
    await r.pool.query('DELETE FROM payroll_off_cycle_employees WHERE company_id = $1', [r.company]);
    await cleanup(r);
  }
}, 120_000);

describe('privileges (1066)', () => {
  it('app_user holds UPDATE on exactly the four APP_WRITES columns (column_privileges)', async () => {
    const columns = (await a.pool.query(
      `SELECT column_name AS c FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'payroll_run_headers'`,
    )).rows.map((x) => String(x.c)).sort();
    const updatable = (await a.pool.query(
      `SELECT column_name AS c FROM information_schema.column_privileges
        WHERE table_schema = 'public' AND table_name = 'payroll_run_headers' AND grantee = 'app_user' AND privilege_type = 'UPDATE'`,
    )).rows.map((x) => String(x.c)).sort();
    expect(columns).toEqual(expect.arrayContaining(APP_WRITES));
    expect(updatable).toEqual(APP_WRITES);
    const tableLevel = (await a.pool.query(
      `SELECT grantee, privilege_type FROM information_schema.role_table_grants
        WHERE table_schema = 'public' AND table_name = 'payroll_run_headers' AND grantee IN ('app_user', 'PUBLIC')
        ORDER BY 1, 2`,
    )).rows;
    expect(tableLevel).toEqual([{ grantee: 'app_user', privilege_type: 'INSERT' }, { grantee: 'app_user', privilege_type: 'SELECT' }]);
  });

  it('no runtime role can update a column outside APP_WRITES, or delete, by any path; the definers\' owner still can', async () => {
    for (const role of RUNTIME) {
      const q = (await a.pool.query(
        `SELECT has_table_privilege($1, $2, 'UPDATE') AS upd, has_table_privilege($1, $2, 'DELETE') AS del,
                ARRAY(SELECT a.attname::text FROM pg_attribute a WHERE a.attrelid = $2::regclass AND a.attnum > 0 AND NOT a.attisdropped
                        AND has_column_privilege($1, $2, a.attname::text, 'UPDATE') ORDER BY 1) AS cols`,
        [role, TABLE])).rows[0];
      // isaflow_app is a SET-only member of app_user: it inherits nothing.
      expect({ role, ...q }).toEqual({ role, upd: false, del: false, cols: role === 'isaflow_app' ? [] : APP_WRITES });
    }
    const owner = (await a.pool.query(
      `SELECT has_table_privilege('migration_admin', $1, 'UPDATE') AS upd, has_table_privilege('migration_admin', $1, 'DELETE') AS del`,
      [TABLE])).rows[0];
    expect(owner).toEqual({ upd: true, del: true });
  });

  it('only the eight 1063 definers (SECURITY DEFINER, owner migration_admin) update or delete headers in any function', async () => {
    // UPDATE [ONLY], DELETE FROM [ONLY], an INSERT ... ON CONFLICT DO UPDATE; schema and quotes optional (review L2).
    const name = String.raw`("?public"?\.)?"?payroll_run_headers"?($|[^a-z0-9_"])`;
    const writes = String.raw`(update\s+(only\s+)?|delete\s+from\s+(only\s+)?)${name}|insert\s+into\s+${name}[^;]*do\s+update`;
    const probe = async (text: string) => (await a.pool.query('SELECT $1::text ~* $2 AS hit', [text, writes])).rows[0].hit;
    for (const hit of ["UPDATE ONLY public.payroll_run_headers SET status = 'x'", 'DELETE FROM ONLY "payroll_run_headers" WHERE true',
      'update public."payroll_run_headers" h set notes = 1', 'INSERT INTO payroll_run_headers (id) VALUES (p) ON CONFLICT (id) DO UPDATE SET status = 1']) {
      expect({ hit, matched: await probe(hit) }).toEqual({ hit, matched: true });
    }
    for (const miss of ['UPDATE payroll_run_headers_archive SET status = 1', 'SELECT 1 FROM payroll_run_headers FOR UPDATE',
      'INSERT INTO payroll_run_headers (id) VALUES (p) ON CONFLICT DO NOTHING']) {
      expect({ miss, matched: await probe(miss) }).toEqual({ miss, matched: false });
    }
    const writers = (await a.pool.query(
      `SELECT p.proname, p.prosecdef, pg_get_userbyid(p.proowner) AS owner FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND p.prosrc ~* $1 ORDER BY 1`, [writes])).rows;
    expect(writers).toEqual(['payroll_run_approve', 'payroll_run_cancel_off_cycle', 'payroll_run_cancel_regular', 'payroll_run_delete_draft',
      'payroll_run_mark_paid', 'payroll_run_reopen', 'payroll_run_reset_off_cycle_draft', 'payroll_run_set_calculated']
      .map((proname) => ({ proname, prosecdef: true, owner: 'migration_admin' })));
  });
});

describe('a direct write as app_user', () => {
  it('status, approval_history, or either beside an allowed column: 42501, nothing written; DELETE: 42501', async () => {
    const calc = await a.calculatedRun(1);
    const draft = String((await a.api.createRun(2)).body.data!.id);
    const at = [calc, a.company];
    await refused(a, calc, "UPDATE payroll_run_headers SET status = 'draft' WHERE id = $1 AND company_id = $2", at, '42501');
    await refused(a, calc, "UPDATE payroll_run_headers SET notes = 'x', status = 'approved' WHERE id = $1 AND company_id = $2", at, '42501');
    await refused(a, calc, 'UPDATE payroll_run_headers SET approval_history = NULL WHERE id = $1 AND company_id = $2', at, '42501');
    await refused(a, calc, "UPDATE payroll_run_headers h SET approval_history = tstzmultirange(tstzrange('2020-01-01', '2020-01-02')), notes = 'x' WHERE h.id = $1 AND h.company_id = $2", at, '42501');
    await refused(a, draft, 'DELETE FROM payroll_run_headers WHERE id = $1 AND company_id = $2', [draft, a.company], '42501');
    await refused(a, calc, 'DELETE FROM payroll_run_headers WHERE id = $1 AND company_id = $2', at, '42501');
    // Through the pool members too: app_service inherits app_user and holds nothing of its own.
    const c = new Client({ connectionString: process.env.DATABASE_URL });
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query('SET LOCAL ROLE app_service');
      await expect(c.query("UPDATE payroll_run_headers SET status = 'draft' WHERE id = $1", [calc])).rejects.toMatchObject({ code: '42501' });
    } finally {
      await c.query('ROLLBACK');
      await c.end();
    }
    expect((await row(a, calc)).status).toBe('calculated');
  }, 240_000);

  it('an APP_WRITES column still updates, in its own tenant only (RLS still binds)', async () => {
    const own = await a.calculatedRun(3);
    const other = await b.calculatedRun(9);
    const set = "SET approval_plan_hash = 'ad2', journal_entry_id = journal_entry_id, approved_taxed_employees = approved_taxed_employees, updated_at = now()";
    const n = await asApp(a, async (c) => [
      (await c.query(`UPDATE payroll_run_headers ${set} WHERE id = $1`, [own])).rowCount,
      (await c.query(`UPDATE payroll_run_headers ${set} WHERE id = $1`, [other])).rowCount,
    ]);
    expect(n).toEqual([1, 0]);
    expect((await row(a, own)).approval_plan_hash).toBe('ad2');
    expect((await row(b, other)).approval_plan_hash).not.toBe('ad2');
  }, 240_000);

  it('SELECT ... FOR UPDATE, FOR NO KEY UPDATE, FOR SHARE and FOR UPDATE OF h over a join still lock as app_user', async () => {
    const id = await a.calculatedRun(4);
    const holder = new Client({ connectionString: process.env.DATABASE_URL });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SET LOCAL ROLE app_user');
      await holder.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: a.admin, role: 'authenticated' })]);
      await holder.query("SELECT set_config('app.current_company_id', $1, true)", [a.company]);
      expect((await holder.query('SELECT status FROM payroll_run_headers WHERE id = $1 FOR UPDATE', [id])).rows).toEqual([{ status: 'calculated' }]);
      expect((await holder.query('SELECT id FROM payroll_run_headers WHERE id = $1 FOR NO KEY UPDATE', [id])).rowCount).toBe(1);
      expect((await holder.query('SELECT id FROM payroll_run_headers WHERE id = $1 FOR SHARE', [id])).rowCount).toBe(1);
      expect((await holder.query('SELECT id FROM payroll_run_headers WHERE id = $1 FOR KEY SHARE', [id])).rowCount).toBe(1);
      expect((await holder.query(`SELECT h.id FROM payroll_run_headers h JOIN payroll_run_lines l ON l.run_id = h.id
                                   WHERE h.id = $1 FOR UPDATE OF h`, [id])).rowCount).toBeGreaterThan(0);
      // The lock is real: another session cannot take it.
      const err = await asApp(a, (c) => c.query('SELECT 1 FROM payroll_run_headers WHERE id = $1 FOR UPDATE NOWAIT', [id]))
        .then(() => null, (e: { code?: string }) => e);
      expect(err?.code).toBe('55P03');
    } finally {
      await holder.query('ROLLBACK');
      await holder.end();
    }
  }, 240_000);
});

describe('every 1063 definer, through its route as app_user', () => {
  it('calculate, approve, reopen, approve again, mark paid', async () => {
    const id = await approvedRun(a, 5);
    expect(await row(a, id)).toMatchObject({ status: 'approved', approved_by: a.approver });
    expect((await a.api.reopen(id)).statusCode).toBe(200);
    const reopened = await row(a, id);
    expect(reopened).toMatchObject({ status: 'calculated', approved_by: null, approved_at: null });
    expect(String(reopened.approval_history)).not.toBe('{}');
    expect((await a.api.calculate(id)).statusCode).toBe(200);
    expect((await row(a, id)).status).toBe('calculated');
    await a.authorise(id);
    expect((await a.api.approve(id)).statusCode).toBe(200);
    const res = await a.call(markPaid as Route, 'POST', `/api/payroll/runs/${id}/mark-paid`, id, { body: { reference: 'AD2 EFT', paidOn: todayInSast() } });
    expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
    expect(await row(a, id)).toMatchObject({ status: 'paid', paid_reference: 'AD2 EFT' });
  }, 300_000);

  it('the second tenant at 10x, a later month: approved through the same definers', async () => {
    const id = await approvedRun(b, 6);
    const h = await row(b, id);
    expect(h).toMatchObject({ status: 'approved', company_id: b.company });
    expect(Number(h.total_gross)).toBe(250000);
  }, 240_000);

  it('a calculated regular run is cancelled and a never-calculated draft deleted', async () => {
    const calc = String((await a.api.createRun(7)).body.data!.id);
    expect((await a.api.calculate(calc)).statusCode).toBe(200);
    const res = await a.call(cancel as Route, 'POST', `/api/payroll/runs/${calc}/cancel`, calc, { body: {} });
    expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
    expect(await row(a, calc)).toBeNull();
    const draft = String((await a.api.createRun(8)).body.data!.id);
    const del = await a.call(runDetail as Route, 'DELETE', `/api/payroll/runs/${draft}`, draft);
    expect(del.statusCode, JSON.stringify(del.body)).toBe(200);
    expect(await row(a, draft)).toBeNull();
  }, 240_000);

  it('off-cycle: an amount change sends a calculated bonus run back to draft, then it is cancelled', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-17T08:00:00Z'), shouldAdvanceTime: true, toFake: ['Date'] });
    try { await offCycleRoutes(); } finally { vi.useRealTimers(); }
  }, 300_000);
});

/** On SAST 2026-11-17 (Date only, advancing), so the off-cycle pay-date rules hold whatever day the suite runs. */
async function offCycleRoutes(): Promise<void> {
  const regular = await a.calculatedRun(11);
  expect((await a.api.approve(regular)).statusCode).toBe(200);
  const made = await a.call(offCycle as Route, 'POST', '/api/payroll/runs/off-cycle', undefined, {
    body: { month: 11, year: 2026, reason: 'bonus', runDate: '2026-11-24', employees: [{ employeeId: mid, componentId: bonus, amount: 5000 }] },
  });
  expect(made.statusCode, JSON.stringify(made.body)).toBe(201);
  const id = String(made.body.data!.id);
  expect((await a.api.calculate(id)).statusCode).toBe(200);
  expect((await row(a, id)).status).toBe('calculated');
  const patched = await a.call(amounts as Route, 'PATCH', `/api/payroll/runs/${id}/off-cycle-amounts`, id, {
    body: { employeeId: mid, amount: 4000, expectedAmount: 5000 },
  });
  expect(patched.statusCode, JSON.stringify(patched.body)).toBe(200);
  expect((await row(a, id)).status).toBe('draft');
  const done = await a.call(cancel as Route, 'POST', `/api/payroll/runs/${id}/cancel`, id, { body: {} });
  expect(done.statusCode, JSON.stringify(done.body)).toBe(200);
  expect(await row(a, id)).toMatchObject({ status: 'cancelled', cancelled_by: a.admin });
}
