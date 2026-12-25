/**
 * A once-off a run may have paid changes only by its cancel: every writer that would end, move, re-price or cut it
 * refuses, and End without the cancel flag is that cancel. Where the hours, days or km tell the pair apart, they are
 * used. Disposable DB only (rig).
 */
import { describe, expect, it } from 'vitest';
import { endEmployeeComponentTool } from '@/lib/mcp/tools/writeEmployees';
import { withTransaction } from '@/lib/neon';
import { supersedeForPackage } from '@/modules/accounting/services/payroll/payPackageSupersede';
import { endEmployeeComponent } from '@/modules/accounting/services/payroll/payrollEmployeeComponentService';
import { holdsAsPaid, onceOffHolders } from '@/modules/accounting/services/payroll/payrollOnceOffHold';
import { writeRunRow } from '@/modules/accounting/services/payroll/payrollRunRowWrite';
import { acknowledgeShares, cleanUpWorlds, ok, refused } from './payroll-once-off.helpers';
import { CONFIRMED, februaryPaid, ONE_LEFT, PAIR, plain } from './payroll-once-off-unclear.helpers';

cleanUpWorlds();

const UNFLAGGED = { effectiveTo: '2026-02-28' };
const CANNOT_CHANGE = 'Allowance: a pay run may already have paid this once-off and did not record which of the equal ones it paid, so it cannot be changed. '
  + 'Cancel it on the employee profile; if it is still owed, enter it again with a new date.';

describe('End without the cancel flag', () => {
  it('on the page: 403 without Approve; with it, the consequence first, then the cancel', async () => {
    const { w, rowOf, stored, writerWithoutApprove, dropPermissions } = await februaryPaid('gate-rest', 'weekly');
    const writer = await writerWithoutApprove();
    const id = await rowOf('2026-02-10');
    const before = await stored(id);
    expect((await w.change('DELETE', id, UNFLAGGED, { user: writer })).statusCode).toBe(403);
    expect((await w.change('DELETE', id, { ...UNFLAGGED, confirmUnclear: true }, { user: writer })).statusCode).toBe(403);
    const asked = await w.change('DELETE', id, UNFLAGGED);
    expect([asked.statusCode, plain(asked.body.error?.message ?? asked.body.message ?? '')]).toEqual([409, ONE_LEFT]);
    expect(await stored(id)).toEqual(before);
    ok(await w.change('DELETE', id, { ...UNFLAGGED, confirmUnclear: true }));
    expect(await stored(id)).toEqual({ to: before.to, after: '2026-02-28', by: w.r.admin, at: true });
    await dropPermissions();
  }, 180_000);

  it('on MCP: refused without Approve; with it, the consequence first, then the cancel', async () => {
    const { w, rowOf, stored, writerWithoutApprove, dropPermissions } = await februaryPaid('gate-mcp', 'weekly');
    const writer = await writerWithoutApprove();
    const id = await rowOf('2026-02-10');
    const before = await stored(id);
    const tool = async (userId: string, extra: Record<string, unknown> = {}) => {
      const out = await endEmployeeComponentTool.handler(
        { assignment_id: id, effective_to: '2026-02-28', idempotency_key: crypto.randomUUID(), ...extra },
        { companyId: w.r.company, userId, scopes: ['write:payroll'], companyRole: 'manager', tokenJti: null, oauthAppId: null } as never,
      ) as { isError?: boolean; content: Array<{ text: string }> };
      return { isError: out.isError === true, text: plain(out.content[0]!.text) };
    };
    const theirs = await tool(writer, { confirm_unclear: true });
    expect([theirs.isError, /approve/i.test(theirs.text)]).toEqual([true, true]);
    const asked = await tool(w.r.admin);
    expect([asked.isError, asked.text.includes(ONE_LEFT)]).toEqual([true, true]);
    expect(await stored(id)).toEqual(before);
    expect((await tool(w.r.admin, { confirm_unclear: true })).isError).toBe(false);
    expect((await stored(id)).after).toBe('2026-02-28');
    await dropPermissions();
  }, 180_000);
});

describe('no other writer changes it', () => {
  it('Edit dates, a package cut, a removed package line and the pay-run grid all refuse, writing nothing', async () => {
    const { w, extra, run, rowOf, stored } = await februaryPaid('gate-writers', 'weekly');
    const id = await rowOf('2026-02-10');
    const row = async () => (await w.r.pool.query(
      'SELECT effective_from::text AS f, effective_to::text AS t, amount::float8 AS amount, superseded_at FROM payroll_employee_components WHERE id = $1', [id])).rows[0];
    const before = [await row(), await stored(id)];
    const actor = { userId: w.r.admin, channel: 'rest' as const };
    expect(refused(await w.change('PATCH', id, { effectiveFrom: '2026-03-02', effectiveTo: '2026-03-02' }))).toEqual([400, CANNOT_CHANGE]);
    // What a package's removed line calls.
    await expect(endEmployeeComponent(w.r.company, id, '2026-02-09', actor)).rejects.toThrow(CANNOT_CHANGE);
    const packageId = String((await w.r.pool.query('SELECT id FROM pay_packages WHERE company_id = $1', [w.r.company])).rows[0]!.id);
    await expect(withTransaction((tx) => supersedeForPackage(tx, {
      companyId: w.r.company, packageId, employeeId: w.employee, componentId: extra, effectiveFrom: '2026-02-05', paid: [], actor,
    }))).rejects.toThrow(CANNOT_CHANGE);
    for (const amount of [0, 999]) {
      await expect(writeRunRow({
        companyId: w.r.company, runId: run, employeeId: w.employee, componentId: extra, componentType: 'earning',
        period: { month: 2, year: 2026 } as never, rowId: id, amount, clear: amount === 0, quantity: null, actor,
      })).rejects.toThrow(CANNOT_CHANGE);
    }
    expect([await row(), await stored(id)]).toEqual(before);
  }, 180_000);
});

type Pool = Parameters<NonNullable<Parameters<typeof februaryPaid>[3]>>[0];
/** 20 km on the first and 25 km on the second: the same R120, a different rate a km and so a different taxed part. */
const kilometres = async (pool: Pool, employee: string) => {
  for (const [from, km] of [['2026-02-03', 20], ['2026-02-10', 25]] as const) {
    await pool.query("UPDATE payroll_employee_components SET quantity = $3, quantity_unit = 'km' WHERE employee_id = $1 AND effective_from = $2 AND NOT is_recurring",
      [employee, from, km]);
  }
};
/** The February line as a calculation that did not keep hours, days or km stored it. */
const forgetQuantity = (pool: Pool, runId: string) => pool.query(
  `UPDATE payroll_run_lines SET component_breakdown = (SELECT jsonb_agg(item - 'quantity' - 'quantityUnit' - 'rate') FROM jsonb_array_elements(component_breakdown) item)
    WHERE run_id = $1`, [runId]);

describe('equal once-offs of different km', () => {
  it('where the paid run kept the km, that one is the paid one and nothing is asked', async () => {
    const { w, run, rowOf } = await februaryPaid('km-known', 'weekly', false, kilometres);
    await w.approve(run);
    // The 25 km one is the paid one, the 20 km one is not: nothing is unclear about either.
    const [km25, km20] = [await rowOf('2026-02-10'), await rowOf('2026-02-03')];
    const holders = await onceOffHolders(w.r.company, w.employee, null, [km25, km20]);
    expect([km25, km20].map((id) => (holders.get(id) ?? []).some(holdsAsPaid))).toEqual([true, false]);
    expect([km25, km20].flatMap((id) => holders.get(id) ?? []).filter((h) => h.unclear)).toEqual([]);
  }, 180_000);

  it('where it did not, each is named with its km and rate', async () => {
    const { w, run, february, again } = await februaryPaid('km-unknown', 'weekly', false, kilometres);
    await forgetQuantity(w.r.pool, february);
    await again(run);
    expect(plain(refused(await w.r.api.approve(run))[1])).toBe(PAIR
      .replace('(3 Feb 2026 and 10 Feb 2026)', '(3 Feb 2026 for 20 km at 6.00 and 10 Feb 2026 for 25 km at 4.80)')
      .replace('with a new date.', 'with a new date, with the right quantity and rate.'));
  }, 180_000);

  it('leaves tax, UIF, the tax-free part and the year to date the same whichever is cancelled', async () => {
    const figures = async (from: string) => {
      const { w, run, february, rowOf, again } = await februaryPaid(`km-either-${from}`, 'weekly', false, kilometres);
      await forgetQuantity(w.r.pool, february);
      await again(run);
      ok(await w.change('DELETE', await rowOf(from), CONFIRMED));
      await again(run);
      await w.approve(run);
      const next = await w.create('2026-03-04', 'weekly');
      await w.calculateAcross(next);
      await acknowledgeShares(w, next);
      await w.approve(next);
      const lines = [];
      for (const id of [february, run, next]) {
        const line = (await w.r.pool.query('SELECT to_jsonb(l) AS line FROM payroll_run_lines l WHERE run_id = $1 AND employee_id = $2', [id, w.employee])).rows[0]!.line;
        // Ids, stamps, the company's name and the tax number differ between the two companies; no figure may.
        lines.push(JSON.stringify(line).replace(/[0-9a-f]{8}-[0-9a-f-]{27}|\d{4}-\d{2}-\d{2}T[0-9:.+]+|BRK\d+ once-off-km-either-[\w-]+|"\d{10}"/g, ''));
      }
      return lines;
    };
    const first = await figures('2026-02-03');
    for (const figure of ['"reimbursiveTravel"', '"taxableIncome"', '"yearToDate"', '"paye"', '"uifEmployee"']) expect(first[0]).toContain(figure);
    expect(await figures('2026-02-10')).toEqual(first);
  }, 300_000);
});
