/**
 * Wave 7 AD1 (migration 1063), review round 1 (M1, M3, L1): every clause of every definer's state rule and caller check,
 * one row per clause, each on a run that fails ONLY that clause. Each definer's base run is first shown to pass
 * (the control), then each row forges one fault onto a fresh base (w7-ad1.helpers forge: triggers and foreign keys off)
 * and is refused in SQL with the header unchanged. Disposable fixture (rig -> assertDisposable).
 *
 * Not a row: cancel_regular's paid_at clause. payroll_run_headers_paid_at_set (paid_at IS NOT NULL only when paid) makes
 * a calculated run with paid_at impossible, so that clause cannot be failed alone.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PoolClient } from 'pg';
import calculate from '../../pages/api/payroll/runs/[id]/calculate';
import { als } from '@/lib/als';
import { reopenPayrollRun } from '@/modules/accounting/services/payroll/payrollRunReopen';
import { rig, type Route } from './brkr.helpers';
import { approvedRun, cleanup, type R } from './payroll-bank-file.helpers';
import { asApp, forge, offCycle, refused, regular, row, unforge } from './w7-ad1.helpers';

let a: R;
let b: R;
let journal: string;
let employee: string;
let order: string;
const forged: string[] = [];
const SHA = 'a'.repeat(64);

beforeAll(async () => {
  a = await rig('w7-ad1-rules-a');
  b = await rig('w7-ad1-rules-b');
  await a.setup();
  await b.setup();
  await a.employee(25000);
  const src = await approvedRun(a, 1);
  journal = String((await row(a, src)).journal_entry_id);
  employee = String((await a.pool.query('SELECT employee_id FROM payroll_run_lines WHERE run_id = $1 LIMIT 1', [src])).rows[0]!.employee_id);
  order = crypto.randomUUID();
  await forge(a, [[`INSERT INTO payroll_garnishee_orders (id, company_id, employee_id, kind, reference, creditor_name, instalment, start_date,
                      payable_account_id, created_by)
                    SELECT $1, $2, $3, 'maintenance', 'AD1', 'AD1 creditor', 1, '2040-01-01', g.id, $4
                      FROM gl_accounts g WHERE g.company_id = $2 AND g.account_type = 'liability' LIMIT 1`, [order, a.company, employee, a.admin]]]);
}, 240_000);
afterAll(async () => {
  if (a) await unforge(a, forged);
  if (a && order) await forge(a, [['DELETE FROM payroll_garnishee_orders WHERE id = $1', [order]]]);
  if (b) await cleanup(b);
  if (a) await cleanup(a);
}, 120_000);

const base = async (kind: 'draft' | 'calculated' | 'approved' | 'offcycle'): Promise<string> => {
  const id = kind === 'offcycle' ? await offCycle(a, 1 + (forged.length % 12), 'calculated', 2040 + forged.length) : await regular(a, kind);
  forged.push(id);
  return id;
};
const set = (column: string, value = 'now()') => (run: string) => forge(a, [[`UPDATE payroll_run_headers SET ${column} = ${value} WHERE id = $1`, [run]]]);
const insert = (text: string, extra: (run: string) => unknown[] = () => []) => (run: string) => forge(a, [[text, [run, ...extra(run)]]]);
const history = set('approval_history', "tstzmultirange(tstzrange(now() - interval '1 day', now()))");
const line = insert('INSERT INTO payroll_run_lines (run_id, employee_id) VALUES ($1, $2)', () => [employee]);
const request = (status: string) => insert(
  "INSERT INTO approval_requests (company_id, document_type, document_id, requested_by, status) VALUES ($2, 'pay_run', $1, $3, $4)",
  () => [a.company, a.admin, status]);
const directiveUse = insert(`INSERT INTO payroll_run_directive_uses (run_id, company_id, employee_id, directive_id, period_year, period_month, judge_date)
  VALUES ($1, $2, $3, gen_random_uuid(), 2040, 1, CURRENT_DATE)`, () => [a.company, employee]);
const directivePayment = insert(`INSERT INTO tax_directive_payments (payroll_run_id, company_id, tax_directive_id, payment_date, gross_amount, paye_amount, net_amount)
  VALUES ($1, $2, gen_random_uuid(), CURRENT_DATE, 1, 0, 1)`, () => [a.company]);
const loanPayment = insert(`INSERT INTO payroll_loan_payments (run_id, loan_id, period_year, period_month, opening_balance, principal_paid, closing_balance)
  VALUES ($1, gen_random_uuid(), 2040, 1, 10, 1, 9)`);
const deduction = insert(`INSERT INTO payroll_garnishee_deductions (run_id, company_id, order_id, employee_id, amount, requested)
  VALUES ($1, $2, $3, $4, 1, 1)`, () => [a.company, order, employee]);
/**
 * A bank file and a payslip delivery are recorded only for an approved run at its approval (their guards fire even under
 * replica), and approving the base for a moment would stamp approval_evidence_at for good (1054). So the one guard is
 * switched off for the one INSERT and put back in the mode it was found in (ENABLE ALWAYS as migrated; a peer suite,
 * w7-gc2-reapproval, leaves payroll_bank_files' at ENABLE), in the same transaction.
 */
const GUARDS = { payroll_bank_files: 'payroll_bank_files_guard', payslip_deliveries: 'payslip_deliveries_guard' } as const;
const MODE: Record<string, string> = { A: 'ENABLE ALWAYS', O: 'ENABLE', R: 'ENABLE REPLICA', D: 'DISABLE' };
const unguarded = (table: keyof typeof GUARDS, text: string, extra: () => unknown[]) => async (run: string) => {
  const found = String((await a.pool.query('SELECT tgenabled FROM pg_trigger WHERE tgrelid = $1::regclass AND tgname = $2',
    [table, GUARDS[table]])).rows[0]!.tgenabled);
  await forge(a, [
    [`ALTER TABLE ${table} DISABLE TRIGGER ${GUARDS[table]}`, []],
    [text, [run, ...extra()]],
    [`ALTER TABLE ${table} ${MODE[found]!} TRIGGER ${GUARDS[table]}`, []],
  ]);
};
const bankFile = unguarded('payroll_bank_files', `INSERT INTO payroll_bank_files (run_id, company_id, sha256, line_count, total_cents, action_date, layout, created_by, run_approved_at)
  VALUES ($1, $2, $3, 1, 100, CURRENT_DATE, 'fnb_obe_2023_02', $4, now())`, () => [a.company, SHA, a.admin]);
const delivery = unguarded('payslip_deliveries', `INSERT INTO payslip_deliveries (run_id, company_id, employee_id, sent_by, run_approved_at, recipient_email, pdf_sha256, status)
  VALUES ($1, $2, $3, $4, now(), 'ad1@example.invalid', $5, 'sent')`, () => [a.company, employee, a.admin, SHA]);

type Kind = 'draft' | 'calculated' | 'offcycle';
const DEFINERS: Record<string, { kind: Kind; call: string; params: (run: string) => unknown[] }> = {
  payroll_run_delete_draft: { kind: 'draft', call: 'SELECT payroll_run_delete_draft($1, $2)', params: (run) => [a.company, run] },
  payroll_run_cancel_regular: { kind: 'calculated', call: 'SELECT payroll_run_cancel_regular($1, $2)', params: (run) => [a.company, run] },
  payroll_run_cancel_off_cycle: { kind: 'offcycle', call: 'SELECT * FROM payroll_run_cancel_off_cycle($1, $2, $3)', params: (run) => [a.company, run, a.admin] },
};

const CLAUSES: Array<[string, string, (run: string) => Promise<void>]> = [
  ['payroll_run_delete_draft', 'calculated_at', set('calculated_at')],
  ['payroll_run_delete_draft', 'approved_at', set('approved_at')],
  ['payroll_run_delete_draft', 'approval_grandfathered_at', set('approval_grandfathered_at')],
  ['payroll_run_delete_draft', 'approval_evidence_at', set('approval_evidence_at')],
  ['payroll_run_delete_draft', 'reopened_at', set('reopened_at')],
  ['payroll_run_delete_draft', 'approval_history', history],
  ['payroll_run_delete_draft', 'a line', line],
  ['payroll_run_delete_draft', 'a loan instalment', loanPayment],
  ['payroll_run_delete_draft', 'a (rejected) approval request', request('rejected')],
  ['payroll_run_cancel_regular', 'approved_at', set('approved_at')],
  ['payroll_run_cancel_regular', 'approval_grandfathered_at', set('approval_grandfathered_at')],
  ['payroll_run_cancel_regular', 'approval_evidence_at', set('approval_evidence_at')],
  ['payroll_run_cancel_regular', 'reopened_at', set('reopened_at')],
  ['payroll_run_cancel_regular', 'lines_confirmed_at', set('lines_confirmed_at')],
  ['payroll_run_cancel_regular', 'approval_history', history],
  ['payroll_run_cancel_regular', 'a journal', (run) => set('journal_entry_id', `'${journal}'::uuid`)(run)],
  ['payroll_run_cancel_regular', 'a line', line],
  ['payroll_run_cancel_regular', 'an unreversed loan instalment', loanPayment],
  ['payroll_run_cancel_regular', 'a pending request', request('pending')],
  ['payroll_run_cancel_regular', 'an approved request', request('approved')],
  ['payroll_run_cancel_regular', 'a directive use', directiveUse],
  ['payroll_run_cancel_regular', 'a directive payment', directivePayment],
  ['payroll_run_cancel_regular', 'a garnishee deduction', deduction],
  ['payroll_run_cancel_regular', 'a bank file', bankFile],
  ['payroll_run_cancel_regular', 'a payslip delivery', delivery],
  ['payroll_run_cancel_off_cycle', 'a journal', (run) => set('journal_entry_id', `'${journal}'::uuid`)(run)],
  ['payroll_run_cancel_off_cycle', 'a directive use', directiveUse],
  ['payroll_run_cancel_off_cycle', 'a directive payment', directivePayment],
  ['payroll_run_cancel_off_cycle', 'a loan payment', loanPayment],
  ['payroll_run_cancel_off_cycle', 'a line', line],
];

describe('each definer\'s base run passes (the control for the rows below)', () => {
  it.each(Object.keys(DEFINERS))('%s accepts its base run', async (definer) => {
    const d = DEFINERS[definer]!;
    const run = await base(d.kind);
    await asApp(a, (c) => c.query(d.call, d.params(run)));
    const after = await row(a, run);
    if (d.kind === 'offcycle') expect(after).toMatchObject({ status: 'cancelled' });
    else expect(after).toBeNull();
  });
});

describe('one refusal per state-rule clause, on a run that fails only that clause', () => {
  it.each(CLAUSES)('%s refuses %s (PR003)', async (definer, _clause, fault) => {
    const d = DEFINERS[definer]!;
    const run = await base(d.kind);
    await fault(run);
    await refused(a, run, d.call, d.params(run), 'PR003');
  });

  it('payroll_run_mark_paid refuses an approved run with neither approval stamp', async () => {
    const run = await approvedRun(a, 2);
    await forge(a, [['UPDATE payroll_run_headers SET approved_at = NULL, approval_grandfathered_at = NULL WHERE id = $1', [run]]]);
    await refused(a, run, "SELECT * FROM payroll_run_mark_paid($1, $2, $3, 'X', CURRENT_DATE)", [a.company, run, a.admin], 'PR003');
  }, 120_000);
});

describe('payroll_run_approve', () => {
  it('accepts an approved run with no journal (re-approval to post), keeping its approval time', async () => {
    const run = await base('approved');
    await forge(a, [["UPDATE payroll_run_headers SET approved_at = '2031-01-31T10:00:00Z', approved_by = $2 WHERE id = $1", [run, a.admin]]]);
    const out = (await asApp(a, (c) => c.query("SELECT * FROM payroll_run_approve($1, $2, $3, 'h')", [a.company, run, a.admin]))).rows[0];
    expect(out).toMatchObject({ status: 'approved', approved_plan_hash: 'h', approval_plan_hash: 'h' });
    expect(new Date(out.approved_at).toISOString()).toBe('2031-01-31T10:00:00.000Z');
  });

  // A calculated run, approved_by not the caller: accepted only for the decider of this run's approved pay_run request
  // for exactly this plan hash, in this company. One row per clause of that EXISTS.
  const decided = (over: Partial<{ company: string; type: string; doc: string; status: string; digest: string; by: string }> = {}) =>
    async (run: string) => forge(a, [[
      `INSERT INTO approval_requests (company_id, document_type, document_id, requested_by, status, document_digest, decided_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [over.company ?? a.company, over.type ?? 'pay_run', over.doc ?? run, a.admin, over.status ?? 'approved', over.digest ?? 'h1', over.by ?? a.approver]]]);
  const approveAs = 'SELECT * FROM payroll_run_approve($1, $2, $3, \'h1\')';

  it('accepts the approver who decided this plan\'s approved request (control)', async () => {
    const run = await base('calculated');
    await decided()(run);
    const out = (await asApp(a, (c) => c.query(approveAs, [a.company, run, a.approver]))).rows[0];
    expect(out).toMatchObject({ status: 'approved', approved_by: a.approver });
  });

  it.each([
    ['another company\'s request', { company: 'b' }],
    ['another document type', { type: 'supplier_invoice' }],
    ['another run\'s request', { doc: 'other' }],
    ['a pending request', { status: 'pending' }],
    ['another plan hash', { digest: 'h0' }],
    ['another decider', { by: 'admin' }],
  ] as const)('refuses an approver whose request is %s (PR001)', async (_label, over) => {
    const run = await base('calculated');
    await decided({
      ...over,
      ...(over.company ? { company: b.company } : {}),
      ...(over.doc ? { doc: crypto.randomUUID() } : {}),
      ...(over.by ? { by: a.admin } : {}),
    })(run);
    await refused(a, run, approveAs, [a.company, run, a.approver], 'PR001');
  });
});

describe('the caller\'s role, as the app reads it (M3)', () => {
  const asRole = async (role: string): Promise<string> => {
    const user = await a.addUser('manager');
    if (role !== 'manager') await forge(a, [['UPDATE company_users SET role = $3 WHERE company_id = $1 AND user_id = $2', [a.company, user, role]]]);
    return user;
  };

  it.each(['manager', 'accountant', 'bookkeeper'])('a %s is accepted', async (role) => {
    const user = await asRole(role);
    const run = await base('offcycle');
    await asApp(a, (c) => c.query('SELECT * FROM payroll_run_reset_off_cycle_draft($1, $2)', [a.company, run]), { user });
    expect(await row(a, run)).toMatchObject({ status: 'draft' });
  });

  it.each(['viewer', 'storeman', 'technician', 'user'])('a %s is refused (PR002)', async (role) => {
    const user = await asRole(role);
    const run = await base('offcycle');
    await refused(a, run, 'SELECT * FROM payroll_run_reset_off_cycle_draft($1, $2)', [a.company, run], 'PR002', { user });
  });

  // A stored legacy accountant / bookkeeper reads as a manager (normalizeCompanyRole), so it is refused too.
  it.each([
    ['payroll_run_cancel_regular', 'calculated', 'manager'], ['payroll_run_cancel_regular', 'calculated', 'accountant'],
    ['payroll_run_cancel_regular', 'calculated', 'bookkeeper'], ['payroll_run_cancel_off_cycle', 'offcycle', 'manager'],
    ['payroll_run_cancel_off_cycle', 'offcycle', 'accountant'], ['payroll_run_cancel_off_cycle', 'offcycle', 'bookkeeper'],
  ] as const)('%s (%s run): a stored %s is refused (PR002; the cancel route is owner or admin only)', async (definer, kind, role) => {
    const user = await asRole(role);
    const run = await base(kind);
    await refused(a, run, DEFINERS[definer]!.call, kind === 'offcycle' ? [a.company, run, user] : [a.company, run], 'PR002', { user });
  });

  it('a stored legacy accountant holding Payroll write calculates through the route as before (200, not a 403 or 500)', async () => {
    const user = await asRole('accountant');
    await forge(a, [[`INSERT INTO company_user_permissions (company_id, user_id, module_key, can_read, can_write)
                      VALUES ($1, $2, 'payroll', true, true)`, [a.company, user]]]);
    const made = await a.api.createRun(3);
    const run = String(made.body.data!.id);
    const res = await a.call(calculate as Route, 'POST', `/api/payroll/runs/${run}/calculate`, run, { user });
    expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
    expect(await row(a, run)).toMatchObject({ status: 'calculated' });
  }, 120_000);
});

describe('a refused reopen writes nothing (L1)', () => {
  it('a demoted caller: PR002 from the definer, and the approved_taxed_employees UPDATE before it is undone', async () => {
    const run = await approvedRun(a, 4);
    const viewer = await a.addUser('viewer');
    const before = await row(a, run);
    expect(before).toMatchObject({ status: 'approved', approved_taxed_employees: null });
    const c = await a.pool.connect();
    let err: { code?: string } | null = null;
    try {
      await c.query('BEGIN');
      await c.query('SET LOCAL ROLE app_user');
      await c.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: viewer, role: 'authenticated' })]);
      await c.query("SELECT set_config('app.current_company_id', $1, true)", [a.company]);
      const ctx = { client: c as PoolClient, userId: viewer, companyId: a.company, claims: { sub: viewer }, afterCommit: [] };
      err = await als.run(ctx as never, () => reopenPayrollRun({ runId: run, companyId: a.company, userId: viewer, reason: 'AD1 L1 probe' }))
        .then(() => null, (e: { code?: string }) => e);
      await c.query('COMMIT'); // what withAuth does under a 4xx: a COMMIT, which an aborted transaction turns into a rollback
    } finally { c.release(); }
    expect(err?.code).toBe('PR002');
    expect(await row(a, run)).toEqual(before);
    // The same reopen by the admin does write approved_taxed_employees (the probe above is not vacuous).
    expect((await a.api.reopen(run)).statusCode).toBe(200);
    expect((await row(a, run)).approved_taxed_employees).toHaveLength(1);
  }, 120_000);
});
