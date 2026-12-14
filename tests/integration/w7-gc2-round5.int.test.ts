/**
 * Wave 7 GC2, round 5 on #1929 (blind Codex review of 4dcfa3fa: one blocker, three majors; the fourth major, the
 * MarkedPaid fixtures, is in tests/unit/api/payrollMarkPaidRoute.test.ts). Real routes, withAuth, app_user, RLS; a
 * disposable fixture (rig -> assertDisposable), two tenants.
 *
 *  - BLOCKER: a run whose GENERATED file pays garnishee creditors is not reopened (409 CREDITOR_FILE_UNSETTLED), whatever
 *    the bank did with the file: reopening first handed the instalment back to the order's balance, a later month paid it
 *    again, and the first file's confirm then failed CREDITOR_AMOUNT_DIFFERS. Confirm or void it, then reopen.
 *  - MAJOR (journal lookup): the confirm resolves the run's journal through the header's journal_entry_id and
 *    gl_journal_in_force, so a journal in force that still carries a reversal stamp (a reversal reversed) confirms.
 *  - MAJOR (1057): the confirm's journal must debit each payable by what the file's lines paid it and credit the run's
 *    net-pay account, not just add up to the file's total.
 */
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import orders from '../../pages/api/payroll/employees/[id]/garnishee-orders/index';
import orderRoute from '../../pages/api/payroll/employees/[id]/garnishee-orders/[orderId]';
import { todayInSast } from '@/lib/saDateParser';
import { rig, type Route } from './brkr.helpers';
import { act, bank, cleanup, enable, generate, payingAccount, reason, voidNotSent, type R } from './payroll-bank-file.helpers';
import { restoreTriggerModes, userTriggerModes } from './helpers/triggerModes';

interface T { r: R; emp: string; ord: string }
let a: T;
let b: T;
let d: T;
const TODAY = todayInSast();
const BANK = { bankName: 'First National Bank', branchCode: '250655', accountNumber: '62001234567', accountType: 'cheque', accountHolder: 'Acme Credit Ltd' };

const order = async (t: T) => (await t.r.pool.query(
  'SELECT status, balance::float8 AS balance FROM payroll_garnishee_orders WHERE id = $1', [t.ord])).rows[0]!;
const header = async (t: T, run: string) => (await t.r.pool.query(
  'SELECT status, journal_entry_id FROM payroll_run_headers WHERE id = $1', [run])).rows[0]!;
const applied = async (t: T, run: string) => Number((await t.r.pool.query(
  'SELECT COALESCE(sum(amount), 0)::float8 AS n FROM payroll_garnishee_deductions WHERE run_id = $1 AND balance_applied', [run])).rows[0]!.n);
const paid = async (t: T) => Number((await t.r.pool.query(
  `SELECT COALESCE(sum(i.amount_cents), 0)::float8 / 100 AS n FROM payroll_bank_file_items i JOIN payroll_bank_files f ON f.id = i.file_id
    WHERE i.garnishee_order_id = $1 AND f.status = 'confirmed'`, [t.ord])).rows[0]!.n);
const audits = async (t: T) => Number((await t.r.pool.query('SELECT count(*) FROM audit_log WHERE company_id = $1', [t.r.company])).rows[0]!.count);

/** Approve the month's run and generate its file (not confirmed). */
async function generated(t: T, m: number): Promise<{ run: string; file: string }> {
  const run = await t.r.calculatedRun(m, 2026);
  const ap = await t.r.api.approve(run);
  expect(ap.statusCode, JSON.stringify(ap.body)).toBe(200);
  const g = await generate(t.r, run, { actionDate: TODAY });
  expect(g.statusCode, JSON.stringify(g.body)).toBe(200);
  return { run, file: String(g.body.data!.id) };
}

async function asAppUser(t: T, text: string, values: unknown[]): Promise<void> {
  const c = new Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  try {
    await c.query('BEGIN');
    await c.query('SET LOCAL ROLE app_user');
    await c.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: t.r.admin, role: 'authenticated' })]);
    await c.query("SELECT set_config('app.current_company_id', $1, true)", [t.r.company]);
    await c.query(text, values);
    await c.query('COMMIT');
  } catch (err) { await c.query('ROLLBACK'); throw err; } finally { await c.end(); }
}

async function tenant(name: string, account: string): Promise<T> {
  const r = await rig(name);
  await r.setup();
  await enable(r);
  await payingAccount(r);
  const emp = (await r.employee(200000)).employee;
  await bank(r, emp, account);
  const m = await r.call(orders as Route, 'POST', `/api/payroll/employees/${emp}/garnishee-orders`, emp,
    { body: { kind: 'emolument_attachment', reference: 'EAO R5', creditorName: 'Acme Credit', priority: 10, endDate: null,
      instalment: 10000, totalDebt: 30000, startDate: '2026-01-01' } });
  if (m.statusCode !== 201) throw new Error(JSON.stringify(m.body));
  const ord = String(m.body.data!.id);
  const route = ((req: { query: Record<string, unknown> }, res: unknown) => {
    req.query = { ...req.query, orderId: ord };
    return (orderRoute as unknown as (q: unknown, s: unknown) => Promise<unknown>)(req, res);
  }) as unknown as Route;
  expect((await r.call(route, 'PUT', `/api/payroll/employees/${emp}/garnishee-orders/${ord}`, emp, { body: BANK })).statusCode).toBe(200);
  return { r, emp, ord };
}

beforeAll(async () => {
  a = await tenant('w7-gc2-round5', '4071234568');
  b = await tenant('w7-gc2-round5-b', '4071234569');
  d = await tenant('w7-gc2-round5-d', '4071234560');
}, 240_000);
afterAll(async () => {
  for (const t of [a, b, d].filter(Boolean)) {
    const { r } = t;
    await r.pool.query("UPDATE fiscal_periods SET status = 'open' WHERE company_id = $1 AND status <> 'open'", [r.company]);
    await r.pool.query('DELETE FROM payroll_bank_file_items WHERE company_id = $1', [r.company]);
    await r.pool.query('DELETE FROM payroll_bank_files WHERE company_id = $1', [r.company]);
    await r.pool.query("UPDATE payroll_run_headers SET status = 'calculated' WHERE company_id = $1", [r.company]);
    await r.pool.query('UPDATE payroll_garnishee_deductions SET balance_applied = false WHERE company_id = $1', [r.company]);
    await r.pool.query('DELETE FROM payroll_garnishee_deductions WHERE company_id = $1', [r.company]);
    await r.pool.query('DELETE FROM payroll_garnishee_orders WHERE company_id = $1', [r.company]);
    await cleanup(r);
  }
}, 120_000);

describe('BLOCKER: a generated creditor file blocks the reopen', () => {
  it('reopen is 409 CREDITOR_FILE_UNSETTLED while the file is generated and changes nothing; once confirmed it reopens and the creditor ends paid exactly the debt', async () => {
    const { run, file } = await generated(a, 3);
    expect(await order(a)).toMatchObject({ balance: 20000 });
    const auditBefore = await audits(a);

    const ro = await a.r.api.reopen(run);
    expect(ro.statusCode, JSON.stringify(ro.body)).toBe(409);
    expect(JSON.stringify(ro.body)).toContain('CREDITOR_FILE_UNSETTLED');
    expect(JSON.stringify(ro.body)).toContain(file);
    expect((await header(a, run)).status).toBe('approved'); // still approved: March's deduction is still applied
    expect(await applied(a, run)).toBe(10000);
    expect(await order(a)).toMatchObject({ balance: 20000 }); // the instalment was NOT handed back to the balance
    expect(await audits(a)).toBe(auditBefore);

    // The bank paid the file: confirm it, and the reopen is allowed; the paid instalment stays counted.
    const c = await act(a.r, run, file, 'confirm', { body: {} });
    expect(c.statusCode, JSON.stringify(c.body)).toBe(200);
    expect((await a.r.api.reopen(run)).statusCode).toBe(200);
    expect(await order(a)).toMatchObject({ balance: 20000 });
    expect(await paid(a)).toBe(10000);

    // The months after deduct the rest only: the creditor ends paid exactly the debt, never more.
    for (const m of [4, 5, 6]) {
      const next = await a.r.calculatedRun(m, 2026);
      expect((await a.r.api.approve(next)).statusCode).toBe(200);
      if ((await applied(a, next)) === 0) continue;
      const g = await generate(a.r, next, { actionDate: TODAY });
      expect((await act(a.r, next, String(g.body.data!.id), 'confirm', { body: {} })).statusCode).toBe(200);
    }
    expect(await paid(a)).toBe(30000);
    expect(await order(a)).toMatchObject({ balance: 0, status: 'satisfied' });
  }, 300_000);

  it('a void (never sent) lifts the block: the reopen then gives the instalment back, since the bank never paid it (tenant B)', async () => {
    const { run, file } = await generated(b, 3);
    expect((await b.r.api.reopen(run)).statusCode).toBe(409);
    expect(await order(b)).toMatchObject({ balance: 20000 });
    const v = await voidNotSent(b.r, run, file);
    expect(v.statusCode, JSON.stringify(v.body)).toBe(200);
    expect((await b.r.api.reopen(run)).statusCode).toBe(200);
    expect(await order(b)).toMatchObject({ balance: 30000 });
    expect(await paid(b)).toBe(0);
  }, 300_000);
});

describe('MAJOR: the confirm finds the run journal through the header and the ledger', () => {
  it('a journal in force that still carries a reversal stamp (a reversal reversed) confirms; the old description + reversed_at lookup refused it', async () => {
    const { run, file } = await generated(b, 4);
    const journal = String((await header(b, run)).journal_entry_id);
    // gl_journal_in_force is true (no reversal stands over it); the stamp is what a first reversal left behind.
    await b.r.pool.query('UPDATE gl_journal_entries SET reversed_at = now(), reversed_by = $2 WHERE id = $1', [journal, b.r.admin]);
    expect((await b.r.pool.query('SELECT public.gl_journal_in_force($1) AS f', [journal])).rows[0]!.f).toBe(true);
    const c = await act(b.r, run, file, 'confirm', { body: {} });
    expect([c.statusCode, reason(c)], JSON.stringify(c.body)).toEqual([200, undefined]);
    expect(await paid(b)).toBe(10000);
  }, 300_000);

  it('a run whose journal is not in force is refused JOURNAL_NOT_POSTED (a reversal stands over it), writing nothing', async () => {
    const { run, file } = await generated(b, 5);
    const journal = String((await header(b, run)).journal_entry_id);
    const contra = (await b.r.pool.query(
      `INSERT INTO gl_journal_entries (company_id, entry_date, description, source, status, created_by, reversal_of_id, posted_at, posted_by)
       SELECT company_id, entry_date, 'Reversal of ' || description, 'manual', 'posted', created_by, id, now(), created_by
         FROM gl_journal_entries WHERE id = $1 RETURNING id`, [journal])).rows[0]!.id;
    expect(contra).toBeTruthy();
    const c = await act(b.r, run, file, 'confirm', { body: {} });
    expect([c.statusCode, reason(c)], JSON.stringify(c.body)).toEqual([409, 'JOURNAL_NOT_POSTED']);
    expect((await b.r.pool.query('SELECT status FROM payroll_bank_files WHERE id = $1', [file])).rows[0]!.status).toBe('generated');
  }, 300_000);
});

describe('MAJOR: 1057 confirms a creditor file only with a journal that debits the right payables and credits the net-pay account', () => {
  it('refuses a posted journal of the right total whose debit or credit sits on an unrelated account; accepts the right one', async () => {
    const { r } = b;
    const run = await r.calculatedRun(6, 2026);
    expect((await r.api.approve(run)).statusCode).toBe(200);
    const g = await generate(r, run, { actionDate: TODAY });
    expect(g.statusCode, JSON.stringify(g.body)).toBe(200);
    const file = String(g.body.data!.id);
    const payable = String((await r.pool.query('SELECT payable_account_id FROM payroll_garnishee_orders WHERE id = $1', [b.ord])).rows[0]!.payable_account_id);
    const netAccount = String((await r.pool.query(
      `SELECT l.gl_account_id FROM payroll_run_headers h JOIN gl_journal_lines l ON l.journal_entry_id = h.journal_entry_id
        WHERE h.id = $1 AND l.credit > 0 AND l.description IN ('Net pay — bank disbursement', 'Net pay — net salaries payable')`, [run])).rows[0]!.gl_account_id);
    const other = String((await r.pool.query(
      'SELECT id FROM gl_accounts WHERE company_id = $1 AND is_active AND id NOT IN ($2, $3) ORDER BY account_code LIMIT 1', [r.company, payable, netAccount])).rows[0]!.id);

    const journal = async (debitTo: string, creditTo: string): Promise<string> => {
      const id = String((await r.pool.query(
        `INSERT INTO gl_journal_entries (company_id, entry_date, description, source, source_record_id, status, created_by, posted_at, posted_by)
         VALUES ($1, $2, 'Garnishee creditors paid by salary bank file, test', 'auto_payroll', $3, 'draft', $4, NULL, NULL) RETURNING id`,
        [r.company, TODAY, file, r.admin])).rows[0]!.id);
      await r.pool.query(
        `INSERT INTO gl_journal_lines (company_id, journal_entry_id, gl_account_id, debit, credit, description)
         VALUES ($4, $1, $2, 10000, 0, 'x'), ($4, $1, $3, 0, 10000, 'x')`,
        [id, debitTo, creditTo, r.company]);
      await r.pool.query("UPDATE gl_journal_entries SET status = 'posted', posted_at = now(), posted_by = $2 WHERE id = $1", [id, r.admin]);
      return id;
    };
    const confirmWith = (journalId: string) => asAppUser(b,
      "UPDATE payroll_bank_files SET status = 'confirmed', confirmed_by = 'x', confirmed_at = now(), creditor_journal_id = $1 WHERE id = $2", [journalId, file]);

    const wrongDebit = await journal(other, netAccount);
    await expect(confirmWith(wrongDebit)).rejects.toThrow(/confirmed with its posted creditor journal/);
    const wrongCredit = await journal(payable, other);
    await expect(confirmWith(wrongCredit)).rejects.toThrow(/confirmed with its posted creditor journal/);
    expect((await r.pool.query('SELECT status FROM payroll_bank_files WHERE id = $1', [file])).rows[0]!.status).toBe('generated');

    await confirmWith(await journal(payable, netAccount));
    expect((await r.pool.query('SELECT status FROM payroll_bank_files WHERE id = $1', [file])).rows[0]!.status).toBe('confirmed');
  }, 300_000);
});

describe('MONEY SAFETY: a confirmed file\'s creditor journal is refused by the bank-file rule before any run lookup', () => {
  it('on a reopened run that links the creditor journal, the reversal is refused with the bank-file message (not allowed by the run branch)', async () => {
    const { run, file } = await generated(d, 3);
    expect((await act(d.r, run, file, 'confirm', { body: {} })).statusCode).toBe(200);
    const creditor = String((await d.r.pool.query('SELECT creditor_journal_id FROM payroll_bank_files WHERE id = $1', [file])).rows[0]!.creditor_journal_id);
    expect((await d.r.api.reopen(run)).statusCode).toBe(200); // confirmed: allowed, the paid instalment stays counted
    expect((await header(d, run)).status).toBe('calculated');
    // Make the run branch of the guard match the creditor journal (a run that links it): the run is reopened, so that
    // branch would allow the reversal. Superuser, guards off for this statement only, put back after.
    const original = String((await header(d, run)).journal_entry_id);
    const modes = await userTriggerModes(d.r.pool, 'payroll_run_headers'); // put back as found (several are ENABLE ALWAYS)
    await d.r.pool.query('ALTER TABLE payroll_run_headers DISABLE TRIGGER USER');
    try {
      await d.r.pool.query('UPDATE payroll_run_headers SET journal_entry_id = $2 WHERE id = $1', [run, creditor]);
      const res = await d.r.api.reverse(creditor);
      expect(res.statusCode, JSON.stringify(res.body)).toBeGreaterThanOrEqual(400);
      expect(res.statusCode).toBeLessThan(500);
      expect(JSON.stringify(res.body)).toContain('records the payment of garnishee creditors by a salary bank file the bank accepted');
      expect((await d.r.pool.query('SELECT 1 FROM gl_journal_entries WHERE reversal_of_id = $1', [creditor])).rowCount).toBe(0);
    } finally {
      await d.r.pool.query('UPDATE payroll_run_headers SET journal_entry_id = $2 WHERE id = $1', [run, original]);
      await restoreTriggerModes(d.r.pool, modes);
    }
  }, 300_000);
});

describe('a creditor snapshot with a missing bank name is refused by name, not a 500', () => {
  it('generate answers 409 CREDITORS_NOT_PAYABLE naming the order when its bank name is NULL (it was written as the text "null")', async () => {
    const run = await d.r.calculatedRun(4, 2026);
    expect((await d.r.api.approve(run)).statusCode).toBe(200);
    expect(await applied(d, run)).toBe(10000);
    // The table's CHECK makes a NULL name impossible while an account number is set; lift it for this test only (put back after).
    const def = String((await d.r.pool.query(
      "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'payroll_garnishee_orders_creditor_bank' AND conrelid = 'payroll_garnishee_orders'::regclass")).rows[0]!.def);
    const modes = await userTriggerModes(d.r.pool, 'payroll_garnishee_orders'); // put back as found (ENABLE ALWAYS guards)
    await d.r.pool.query('ALTER TABLE payroll_garnishee_orders DISABLE TRIGGER USER');
    await d.r.pool.query('ALTER TABLE payroll_garnishee_orders DROP CONSTRAINT payroll_garnishee_orders_creditor_bank');
    try {
      await d.r.pool.query('UPDATE payroll_garnishee_orders SET creditor_bank_name = NULL WHERE id = $1', [d.ord]);
      const g = await generate(d.r, run, { actionDate: TODAY });
      expect([g.statusCode, reason(g)], JSON.stringify(g.body)).toEqual([409, 'CREDITORS_NOT_PAYABLE']);
      expect(JSON.stringify(g.body)).toContain('Acme Credit');
      expect((await d.r.pool.query('SELECT count(*)::int AS n FROM payroll_bank_files WHERE run_id = $1', [run])).rows[0]!.n).toBe(0);
    } finally {
      await d.r.pool.query("UPDATE payroll_garnishee_orders SET creditor_bank_name = 'First National Bank' WHERE id = $1", [d.ord]);
      await d.r.pool.query(`ALTER TABLE payroll_garnishee_orders ADD CONSTRAINT payroll_garnishee_orders_creditor_bank ${def}`);
      await restoreTriggerModes(d.r.pool, modes);
    }
  }, 300_000);
});
