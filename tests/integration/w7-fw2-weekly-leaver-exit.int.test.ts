/**
 * Wave 7 FW2 (review round 1): the leaver exit, its undo and the retroactive-directive check on weekly runs, through the
 * real routes. Monday to Sunday weeks paid on the Friday (the default pay week). Each compares with the run's own first
 * day and pay date, not its EMP201 month's:
 *  - the week of 8 to 14 June 2026 taxed under a directive, approved and reopened; the employee left on 5 June, so the
 *    directive may end that day, the recalculation takes them out of the run and it is approved with the others. The
 *    control left on 29 May. An employee who left on 9 June, inside the week, cannot;
 *  - a week that starts in May and is paid in June: an employee who worked its first two days may not have the directive
 *    ended before it;
 *  - the undo names and judges only the runs the exit named: another employee's approved June runs do not block it, a named
 *    week approved again does, and a second named week in the same month is told apart;
 *  - a new directive's window is judged against an approved week's own pay date.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import employeeRoute from '../../pages/api/payroll/employees/[id]';
import runsRoute from '../../pages/api/payroll/runs';
import jeAction from '../../pages/api/accounting/journal-entries-action';
import payWeekRoute from '../../pages/api/payroll/settings/pay-week';
import calculateRoute from '../../pages/api/payroll/runs/[id]/calculate';
import type { Route } from './w3-01-payroll.helpers';
import { approveRun, calculateRun, cleanSeveranceFixtures, createRunFor, reopenRun, runLine, type SeveranceFixture } from './p3-severance.helpers';
import { drFixture, patchDirective, PCT, postDirective } from './w5-dr.helpers';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 3 });
const made: SeveranceFixture[] = [];
afterAll(async () => {
  try {
    await pool.query("DELETE FROM audit_log WHERE company_id = ANY($1) AND entity_type = 'tax_directive'", [made.map(f => f.company)]);
    await cleanSeveranceFixtures(pool, made);
  } finally { await pool.end(); }
});

/** Another employee of the company on R6 000 a period. */
async function another(f: SeveranceFixture, number: string, frequency: string): Promise<string> {
  const id = String((await pool.query(
    `INSERT INTO payroll_employees (company_id, employee_number, first_name, last_name, start_date, date_of_birth, tax_number, medical_aid_main_member, pay_frequency)
     VALUES ($1, $2, 'Other', $2, '2020-01-01', '1980-01-01', '0123456789', false, $3) RETURNING id`, [f.company, number, frequency])).rows[0].id);
  await pool.query(
    `INSERT INTO payroll_employee_components (employee_id, component_id, amount, effective_from)
     SELECT $1, id, 6000, '2020-01-01' FROM payroll_components WHERE company_id = $2 AND sars_source_code = '3601'`, [id, f.company]);
  return id;
}

/** A company with two weekly employees on R6 000, the first under a 25% directive from 1 March. */
async function weekly(name: string): Promise<{ f: SeveranceFixture; d: string; other: string }> {
  const f = await drFixture(pool, name);
  made.push(f);
  await pool.query("UPDATE payroll_employees SET pay_frequency = 'weekly' WHERE id = $1", [f.employee]);
  await pool.query('UPDATE payroll_employee_components SET amount = 6000 WHERE employee_id = $1', [f.employee]);
  const other = await another(f, 'W2', 'weekly');
  const d = String((await postDirective(f, { ...PCT, tax_rate: 0.25 })).body.data!.id);
  expect((await patchDirective(f, d, { status: 'approved' })).statusCode).toBe(200);
  return { f, d, other };
}
async function week(f: SeveranceFixture, periodStart: string): Promise<string> {
  const r = await f.call(runsRoute as Route, 'POST', '/api/payroll/runs', undefined, { body: { frequency: 'weekly', periodStart } });
  if (r.statusCode !== 201) throw new Error(`create week ${periodStart}: ${r.statusCode} ${JSON.stringify(r.body)}`);
  return String(r.body.data!.id);
}
const ok = async (p: Promise<{ statusCode: number; body: unknown }>) => { const r = await p; expect(r.statusCode, JSON.stringify(r.body)).toBe(200); };
const approvedWeek = async (f: SeveranceFixture, start: string) => { const id = await week(f, start); await calculateRun(f, id); await ok(approveRun(f, id)); return id; };
const leaves = (f: SeveranceFixture, endDate: string) =>
  f.call(employeeRoute as Route, 'PATCH', `/api/payroll/employees/${f.employee}`, f.employee, { body: { endDate }, user: f.approver });
/** The run's posted journal reversed, as its next approval asks once the figures moved. */
async function reverseJournal(f: SeveranceFixture, run: string) {
  const id = String((await pool.query('SELECT journal_entry_id FROM payroll_run_headers WHERE id = $1', [run])).rows[0]!.journal_entry_id);
  await ok(f.call(jeAction as Route, 'POST', '/api/accounting/journal-entries-action', undefined, { body: { id, action: 'reverse' } }));
}
const recalc = (f: SeveranceFixture, run: string) => f.call(calculateRoute as Route, 'POST', `/api/payroll/runs/${run}/calculate`, run);
const expiryOf = async (d: string) => (await pool.query('SELECT expiry_date::text AS e FROM tax_directives WHERE id = $1', [d])).rows[0]!.e as string | null;

describe('FW2: a leaver on a weekly run taxed under a directive', () => {
  it.each(['2026-06-05', '2026-05-29'])('left on %s, before the week of 8 to 14 June: the directive ends that day, the run drops them and is approved', async (left) => {
    const { f, d, other } = await weekly(`FW2 leaver ${left}`);
    const run = await approvedWeek(f, '2026-06-08');
    expect(await runLine(pool, run, f.employee)).toMatchObject({ gross: 6000, paye: 1500 });
    await ok(reopenRun(f, run));
    await ok(leaves(f, left));
    // Until the directive ends, the run keeps what it declared.
    expect((await recalc(f, run)).statusCode).toBe(409);
    await ok(patchDirective(f, d, { expiry_date: left }));
    await ok(recalc(f, run));
    expect(await runLine(pool, run, f.employee)).toBeUndefined();
    expect(await runLine(pool, run, other)).toMatchObject({ gross: 6000 });
    await reverseJournal(f, run);
    await ok(approveRun(f, run));
  });

  it('left inside the week: the directive may not end before the run it taxed, and the refusal names the week', async () => {
    const { f, d } = await weekly('FW2 leaver inside');
    const run = await approvedWeek(f, '2026-06-08');
    await ok(reopenRun(f, run));
    await ok(leaves(f, '2026-06-09'));
    const r = await patchDirective(f, d, { expiry_date: '2026-06-09' });
    expect(r.statusCode).toBe(400);
    expect(r.body.error?.message).toContain('taxed the 8–14 Jun 2026 payroll run (paid 2026-06-12)');
    expect(await expiryOf(d)).toBeNull();
    // They stay in the run, under the directive.
    await ok(recalc(f, run));
    expect((await runLine(pool, run, f.employee))?.paye).toBe(1500);
  });

  it('after the exit the leave date may move while it stays before the week and on or before the directive\'s end', async () => {
    const { f, d } = await weekly('FW2 leaver moves');
    await ok(reopenRun(f, await approvedWeek(f, '2026-06-08')));
    await ok(leaves(f, '2026-06-05'));
    await ok(patchDirective(f, d, { expiry_date: '2026-06-10' }));
    await ok(leaves(f, '2026-06-07'));
    const inside = await leaves(f, '2026-06-08');
    expect(inside.statusCode).toBe(409);
    expect(inside.body.error?.message).toContain('before the 8–14 Jun 2026 payroll run it taxed');
  });

  it('a week that starts in May and is paid in June: an employee who worked its first days keeps the directive over it', async () => {
    const { f, d } = await weekly('FW2 leaver May June');
    // Saturday to Friday weeks: 30 May to 5 June, paid Friday 5 June, declared in June.
    await ok(f.call(payWeekRoute as Route, 'PUT', '/api/payroll/settings/pay-week', undefined, { body: { payWeekStartDow: 6, payWeekday: 5, fortnightAnchor: null } }));
    const run = await approvedWeek(f, '2026-05-30');
    await ok(reopenRun(f, run));
    await ok(leaves(f, '2026-05-31'));
    expect((await patchDirective(f, d, { expiry_date: '2026-05-31' })).statusCode).toBe(400);
    expect(await expiryOf(d)).toBeNull();
    // Left the day before it started: allowed.
    await ok(leaves(f, '2026-05-29'));
    await ok(patchDirective(f, d, { expiry_date: '2026-05-29' }));
    // And the leave date cannot then move back into the week.
    expect((await leaves(f, '2026-05-31')).statusCode).toBe(409);
  });
});

describe('FW2: undoing a leaver exit on weekly runs', () => {
  /** Two June weeks taxed under the directive and reopened, then the exit (left 5 June) taken by f.admin. */
  async function exit(name: string) {
    const x = await weekly(name);
    const one = await approvedWeek(x.f, '2026-06-01'); // paid 5 June: on the leave date, never named by the exit
    const two = await approvedWeek(x.f, '2026-06-08');
    const three = await approvedWeek(x.f, '2026-06-15');
    await ok(reopenRun(x.f, three));
    await ok(reopenRun(x.f, two));
    await ok(leaves(x.f, '2026-06-05'));
    await ok(patchDirective(x.f, x.d, { expiry_date: '2026-06-05' }));
    await ok(recalc(x.f, two));
    await ok(recalc(x.f, three));
    return { ...x, one, two, three };
  }

  it('other employees\' approved June runs, and the approved week before the exit, do not block it; the audit names the two weeks', async () => {
    const { f, d, two } = await exit('FW2 undo unrelated');
    await another(f, 'M1', 'monthly');
    const june = await createRunFor(f, 6);
    await calculateRun(f, june);
    await ok(approveRun(f, june));
    const r = await patchDirective(f, d, { expiry_date: '2027-02-28' }, f.approver);
    expect(r.statusCode, JSON.stringify(r.body)).toBe(200);
    expect(await expiryOf(d)).toBeNull();
    const rows = (await pool.query(
      `SELECT changes->'metadata'->>'runs' AS runs, changes->'metadata'->>'leaverExitUndo' AS undo FROM audit_log
        WHERE entity_type = 'tax_directive' AND entity_id = $1 AND action = 'update' ORDER BY created_at`, [d])).rows;
    expect(rows).toEqual([{ runs: '2026-06-08,2026-06-15', undo: null }, { runs: '2026-06-08,2026-06-15', undo: 'true' }]);
    await ok(leaves(f, '2026-12-31'));
    await ok(recalc(f, two));
    expect((await runLine(pool, two, f.employee))?.paye).toBe(1500);
  });

  it('a named week approved again blocks it, and only that week is named', async () => {
    const { f, d, two } = await exit('FW2 undo approved again');
    await reverseJournal(f, two);
    await ok(approveRun(f, two));
    const r = await patchDirective(f, d, { expiry_date: '2027-02-28' }, f.approver);
    expect([r.statusCode, r.body.error?.details?.code]).toEqual([409, 'LEAVER_EXIT_RUN_NOT_REOPENED']);
    expect(r.body.error?.message).toMatch(/^Reopen the 8–14 Jun 2026 payroll run first/);
    expect(await expiryOf(d)).toBe('2026-06-05');
  });

  it('another week that taxed the employee inside the restored window still blocks it', async () => {
    const { f, d } = await exit('FW2 undo window');
    // Forged as w5-dr-round5's April is: no route approves a later week while earlier ones of its month are reopened.
    const later = await week(f, '2026-06-22');
    await calculateRun(f, later);
    await pool.query("UPDATE payroll_run_headers SET status = 'approved', approved_at = now(), approved_taxed_employees = ARRAY[$2::uuid] WHERE id = $1",
      [later, f.employee]);
    const r = await patchDirective(f, d, { expiry_date: '2027-02-28' }, f.approver);
    expect([r.statusCode, r.body.error?.details?.code]).toEqual([409, 'LEAVER_EXIT_WINDOW_TAKEN']);
    expect(r.body.error?.message).toContain('The 22–28 Jun 2026 payroll run taxed this employee');
  });
});

describe('FW2: a new directive against an approved week', () => {
  it('starting after the week\'s pay date is accepted though the month is the same; on it is refused, naming the week', async () => {
    const f = await drFixture(pool, 'FW2 retroactive');
    made.push(f);
    await pool.query("UPDATE payroll_employees SET pay_frequency = 'weekly' WHERE id = $1", [f.employee]);
    const run = await approvedWeek(f, '2026-06-08');
    // A stored header without a pay date is judged on its own last day, not the month's.
    await pool.query('UPDATE payroll_run_headers SET run_date = NULL WHERE id = $1', [run]);
    const on = await postDirective(f, { ...PCT, effective_date: '2026-06-14' });
    expect(on.statusCode).toBe(400);
    expect(on.body.error?.message).toContain('The 8–14 Jun 2026 payroll run for this employee has been approved');
    expect((await postDirective(f, { ...PCT, effective_date: '2026-06-15' })).statusCode).toBe(201);
  });
});
