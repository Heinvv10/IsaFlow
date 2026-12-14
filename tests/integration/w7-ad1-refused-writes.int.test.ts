/**
 * Wave 7 AD1 (migration 1063): a definer's PR002 answers 403 (respondIfPayrollRunRoleRefused), and withAuth COMMITs
 * below a 500, so nothing the request wrote before the definer may survive the refusal. Two shapes, one probe each, both
 * as a caller demoted after withAuth read the membership (the service called straight, past the route's role gate):
 *   reopen (review round 1, L1): the definer is a plain statement in the request transaction; the error aborts it, and
 *     COMMIT of an aborted transaction is a rollback;
 *   cancel (review round 2, L-403): every write sits in one savepoint (withTransaction under als), which the error rolls
 *     back, leaving the request transaction alive for withAuth's COMMIT. Disposable fixture (rig -> assertDisposable).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PoolClient } from 'pg';
import cancel from '../../pages/api/payroll/runs/[id]/cancel';
import { als } from '@/lib/als';
import { reopenPayrollRun } from '@/modules/accounting/services/payroll/payrollRunReopen';
import { cancelPayrollRun } from '@/modules/accounting/services/payroll/payrollRunCancelRegular';
import { rig, type Route } from './brkr.helpers';
import { approvedRun, cleanup, type R } from './payroll-bank-file.helpers';
import { row } from './w7-ad1.helpers';

let a: R;

beforeAll(async () => {
  a = await rig('w7-ad1-refused');
  await a.setup();
  await a.employee(25000);
}, 240_000);
afterAll(async () => {
  if (a) await cleanup(a);
}, 120_000);

/** `fn` as `user` in an app_user transaction under als, then COMMIT, as withAuth ends a request below 500. */
async function asRequest(user: string, fn: () => Promise<unknown>): Promise<{ code?: string } | null> {
  const c = await a.pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('SET LOCAL ROLE app_user');
    await c.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: user, role: 'authenticated' })]);
    await c.query("SELECT set_config('app.current_company_id', $1, true)", [a.company]);
    const ctx = { client: c as PoolClient, userId: user, companyId: a.company, claims: { sub: user }, afterCommit: [] };
    const err = await als.run(ctx as never, fn).then(() => null, (e: { code?: string }) => e);
    await c.query('COMMIT');
    return err;
  } finally { c.release(); }
}

const lineCount = async (run: string) => Number((await a.pool.query('SELECT count(*)::int AS n FROM payroll_run_lines WHERE run_id = $1', [run])).rows[0]!.n);
const cancelAudits = async (run: string) => Number((await a.pool.query(
  "SELECT count(*)::int AS n FROM audit_log WHERE company_id = $1 AND entity_type = 'payroll_run' AND entity_id::text = $2 AND action = 'delete'",
  [a.company, run])).rows[0]!.n);

describe('a refused definer leaves nothing behind', () => {
  it('reopen (L1): a demoted caller gets PR002, and the approved_taxed_employees UPDATE before it is undone', async () => {
    const run = await approvedRun(a, 4);
    const viewer = await a.addUser('viewer');
    const before = await row(a, run);
    expect(before).toMatchObject({ status: 'approved', approved_taxed_employees: null });
    const err = await asRequest(viewer, () => reopenPayrollRun({ runId: run, companyId: a.company, userId: viewer, reason: 'AD1 L1 probe' }));
    expect(err?.code).toBe('PR002');
    expect(await row(a, run)).toEqual(before);
    // The same reopen by the admin does write approved_taxed_employees (the probe above is not vacuous).
    expect((await a.api.reopen(run)).statusCode).toBe(200);
    expect((await row(a, run)).approved_taxed_employees).toHaveLength(1);
  }, 120_000);

  it('cancel (savepoint caller): a demoted manager gets PR002, and the line delete and audit row before it are rolled back', async () => {
    // Created and calculated, never put up for approval (calculatedRun also authorises it, which cancel refuses).
    const run = String((await a.api.createRun(5)).body.data!.id);
    expect((await a.api.calculate(run)).statusCode).toBe(200);
    const manager = await a.addUser('manager');
    const before = await row(a, run);
    expect(before).toMatchObject({ status: 'calculated' });
    const lines = await lineCount(run);
    expect(lines).toBeGreaterThan(0);
    const err = await asRequest(manager, () => cancelPayrollRun(a.company, run, { userId: manager, userEmail: 'ad1@example.invalid' }));
    expect(err?.code, String((err as Error | null)?.message)).toBe('PR002');
    expect(await row(a, run)).toEqual(before);
    expect(await lineCount(run)).toBe(lines);
    expect(await cancelAudits(run)).toBe(0);
    // The same cancel by the admin, through the route, deletes the lines and the header and writes its audit row.
    const res = await a.call(cancel as Route, 'POST', `/api/payroll/runs/${run}/cancel`, run);
    expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
    expect(await row(a, run)).toBeNull();
    expect(await lineCount(run)).toBe(0);
    expect(await cancelAudits(run)).toBe(1);
  }, 120_000);
});
