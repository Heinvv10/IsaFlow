/**
 * Wave 7 FW2, on real Postgres: the pay-day slots a weekly or fortnightly IRP3(c) line covers (coordinator ruling, review
 * rounds 1 and 2; directiveSlotTaken.ts). A line covers its own pay date's slot k and any slot after its immediately
 * preceding period's slot, less every slot another line covers, and withholds C(s) - C(s - 1) for each; it stores them in
 * 52nds of the year (a fortnightly slot is two). Replaced directives and frequencies: w7-fw2-irp3c-units. R2 500 a month:
 *  - a year paid in every period is R30 000.00 when the pay day moves so a slot is skipped or falls twice, both frequencies;
 *  - a week calculated late, a repeated slot in either order, a period without a line, a cancelled run, a stored line
 *    without slots, a line capped at its cash, and the employee's and tax year's own lines only;
 *  - a pay day that moves at 1 March: slot 1 is covered by the first line when the period before was paid in the old tax
 *    year and the directive was in force on slot 1's pay date.
 * Every run is costed by calculatePayrollRun. Each case runs in its own transaction and rolls back (w6-fqb1.helpers).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool, type PoolClient } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { dropTenants, seedTenant, twoRunsInMonth, type Tenant } from './w6-fqb1.helpers';
import { seedWeekly } from './w6-fqc.helpers';
import { insertDirective } from './w5-dr.helpers';
import { cents, plus, type Frequency } from './w7-fw2-irp3c.helpers';
import { calculatePayrollRun } from '@/modules/accounting/services/payroll/payrollRunService';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 3 });
let A: Tenant;
let c: PoolClient;
beforeAll(async () => { A = await seedTenant(pool, 'W7 FW2 irp3c year'); });
afterAll(async () => { try { await dropTenants(pool, [A]); } finally { await pool.end(); } });


/** A regular run paid on `payDate`, for the days given (default: the period ending on it). */
async function run(frequency: Frequency, payDate: string, days?: [string, string]): Promise<string> {
  const [start, end] = days ?? [plus(payDate, frequency === 'weekly' ? -6 : -13), payDate];
  return String((await c.query(
    `INSERT INTO payroll_run_headers (company_id, period_month, period_year, status, pay_frequency, period_start, period_end, run_date)
     VALUES ($1, $2, $3, 'draft', $4, $5::date, $6::date, $7::date) RETURNING id`,
    [A.company, Number(payDate.slice(5, 7)), Number(payDate.slice(0, 4)), frequency, start, end, payDate])).rows[0].id);
}
const payeOf = async (id: string, employee: string) => Number((await c.query(
  'SELECT paye::float8 AS paye FROM payroll_run_lines WHERE run_id = $1 AND employee_id = $2', [id, employee])).rows[0].paye);
const directive = (employee: string, amount: number, effective: string, expiry: string | null) => insertDirective(
  c as unknown as Pool, A.company, employee, { type: 'fixed_amount', amount, effective, expiry });

/** What a line withheld and the 52nds it stored, which on a weekly line are the slots its stored explanation states. */
async function lineOf(id: string, employee: string): Promise<{ paye: number; units: number[] | null }> {
  const r = (await c.query(
    `SELECT paye::float8 AS paye, (SELECT v->'directive'->'units' FROM jsonb_array_elements(validation_results) v
       WHERE v->>'code' = 'PAYE_OUTSIDE_TABLES') AS units,
       (SELECT COALESCE(jsonb_agg(x->'amount' ORDER BY (x->>'amount')::int), '[]'::jsonb) FROM jsonb_array_elements(explanation->'paye'->'steps') x
         WHERE x->>'key' LIKE 'paye.regularDirective.slot.%') AS explained,
       (SELECT pay_frequency = 'weekly' FROM payroll_run_headers WHERE id = run_id) AS weekly
       FROM payroll_run_lines WHERE run_id = $1 AND employee_id = $2`, [id, employee])).rows[0];
  if (r.units && r.weekly) expect(r.explained).toEqual(r.units);
  return { paye: Number(r.paye), units: r.units ?? null };
}
const calc = async (id: string): Promise<string> => { await calculatePayrollRun(id, A.company); return id; };
/** The Monday to Sunday week ending `sunday`, paid that day or on `payDate`. */
const week = (sunday: string, payDate = sunday) => run('weekly', payDate, [plus(sunday, -6), sunday]);
/** One case: `big` (R6 000 a week) under a directive from 1 March 2026, and `young` (R1 500). */
const inCase = <T>(amount: number | null, fn: (p: { big: string; young: string }) => Promise<T>): Promise<T> =>
  twoRunsInMonth(pool, A, async (cl) => { c = cl; }, async () => {
    const people = await seedWeekly(c, A);
    if (amount != null) await directive(people.big, amount, '2026-03-01', null);
    return fn(people);
  });

/** Pay days `count` from `first`, then the next period, paid on `last.payDate`: the year the reviewer totalled. */
interface Year { frequency: Frequency; first: string; count: number; last: { payDate: string; days: [string, string] } }
const YEARS: Array<[string, Year]> = [
  ['weekly, slot 52 skipped (51 Mondays, then Sunday 28 February)',
    { frequency: 'weekly', first: '2026-03-02', count: 51, last: { payDate: '2027-02-28', days: ['2027-02-16', '2027-02-22'] } }],
  ['weekly, slot 52 twice (52 Sundays, then Monday 22 February)',
    { frequency: 'weekly', first: '2026-03-01', count: 52, last: { payDate: '2027-02-22', days: ['2027-02-22', '2027-02-28'] } }],
  ['fortnightly, slot 26 skipped (25 Saturdays, then Sunday 28 February)',
    { frequency: 'fortnightly', first: '2026-03-14', count: 25, last: { payDate: '2027-02-28', days: ['2027-02-14', '2027-02-27'] } }],
  ['fortnightly, slot 26 twice (26 Sundays, then Monday 15 February)',
    { frequency: 'fortnightly', first: '2026-03-01', count: 26, last: { payDate: '2027-02-15', days: ['2027-02-15', '2027-02-28'] } }],
];

describe('FW2: an IRP3(c) tax year on weekly and fortnightly runs', () => {
  it.each(YEARS)('%s: R30 000.00, and recalculating older runs changes nothing', async (_name, y) => {
    const got = await twoRunsInMonth(pool, A, async (cl) => { c = cl; }, async () => {
      const { big } = await seedWeekly(c, A);
      await c.query('UPDATE payroll_employees SET pay_frequency = $2 WHERE id = $1', [big, y.frequency]);
      await directive(big, 2500, '2026-03-01', null);
      const step = y.frequency === 'weekly' ? 7 : 14;
      const runs: string[] = [];
      for (let i = 0; i < y.count; i += 1) runs.push(await run(y.frequency, plus(y.first, i * step)));
      runs.push(await run(y.frequency, y.last.payDate, y.last.days));
      for (const id of runs) await calculatePayrollRun(id, A.company);
      const lines = async () => Promise.all(runs.map((id) => payeOf(id, big)));
      const first = await lines();
      for (const i of [0, 9, y.count - 1]) await calculatePayrollRun(runs[i]!, A.company);
      return { first, again: await lines(), last: (await lineOf(runs.at(-1)!, big)).units };
    });
    expect(cents(got.first.reduce((a, b) => a + b, 0))).toBe(30000);
    expect(got.again).toEqual(got.first);
    const [P, last] = y.frequency === 'weekly' ? [52, [52]] : [26, [51, 52]];
    expect(got.last).toEqual(y.count === P ? [] : last);
  }, 300_000);

  // C(x) = round2(30 000 x / 52). Slot 10 is Sunday 3 May to Saturday 9 May 2026, slot 11 from 10 May, slot 12 from 17 May.
  const [S10, S11, S12] = [{ paye: 576.92, units: [10] }, { paye: 576.92, units: [11] }, { paye: 576.93, units: [12] }];
  const NIL = { paye: 0, units: [] };

  it.each([[[0, 1, 2]], [[0, 2, 1]]])('three weeks calculated in the order %j: each covers its own slot, recalculated in any order', async (order) => {
    const got = await inCase(2500, async ({ big }) => {
      const weeks = [await week('2026-05-03'), await week('2026-05-10'), await week('2026-05-17')];
      const seen: unknown[] = [];
      for (const turn of [order, [0, 1, 2], [2, 1, 0]]) {
        for (const i of turn) await calc(weeks[i]!);
        seen.push(await Promise.all(weeks.map((id) => lineOf(id, big))));
      }
      return seen;
    });
    expect(got).toEqual([[S10, S11, S12], [S10, S11, S12], [S10, S11, S12]]);
  }, 120_000);

  it.each([['the earlier week first', [0, 1], [S11, NIL]], ['the later week first', [1, 0], [NIL, S11]]] as const)(
    'two weeks paid in slot 11, %s: one line covers it, whichever is recalculated', async (_name, order, expected) => {
      const got = await inCase(2500, async ({ big }) => {
        const weeks = [await week('2026-05-10'), await week('2026-05-17', '2026-05-11')];
        const seen: unknown[] = [];
        for (const turn of [order, [0], [1], [1], [0]]) {
          for (const i of turn) await calc(weeks[i]!);
          seen.push(await Promise.all(weeks.map((id) => lineOf(id, big))));
        }
        return seen;
      });
      expect(got).toEqual(Array.from({ length: 5 }, () => expected));
    }, 120_000);

  it('a period without a line is not caught up, even when the pay day moved after it; another employee paid in it is', async () => {
    const got = await inCase(2500, async ({ big, young }) => {
      await directive(young, 1000, '2026-03-01', null);
      await calc(await week('2026-05-03'));
      const absent = await calc(await week('2026-05-10'));
      await c.query('DELETE FROM payroll_run_lines WHERE run_id = $1 AND employee_id = $2', [absent, big]);
      const moved = await calc(await week('2026-05-17', '2026-05-24')); // slot 13
      const next = await calc(await week('2026-05-24', '2026-06-07')); // slot 15: each employee's own line in slot 13 decides
      return [await lineOf(moved, big), await lineOf(moved, young), await lineOf(next, big), await lineOf(next, young)];
    });
    // big: slots 11 and 12 stay uncovered. young, R1 000 a month: C(13) - C(11) = 3 000.00 - 2 538.46.
    expect(got.slice(0, 2)).toEqual([{ paye: 576.92, units: [13] }, { paye: 461.54, units: [12, 13] }]);
    // C(15) - C(13): 8 653.85 - 7 500.00, and 3 461.54 - 3 000.00.
    expect(got.slice(2)).toEqual([{ paye: 1153.85, units: [14, 15] }, { paye: 461.54, units: [14, 15] }]);
  }, 120_000);

  it('a cancelled run frees its slots', async () => {
    const got = await inCase(2500, async ({ big }) => {
      const first = await calc(await week('2026-05-10'));
      await c.query("UPDATE payroll_run_headers SET status = 'cancelled' WHERE id = $1", [first]);
      const next = await calc(await week('2026-05-17', '2026-05-11')); // slot 11 again
      return [await lineOf(first, big), await lineOf(next, big)];
    });
    expect(got).toEqual([S11, S11]);
  }, 120_000);

  it('an approved line without slots is taken to cover every slot since the line before it, until it is recalculated', async () => {
    const got = await inCase(2500, async ({ big }) => {
      const first = await calc(await week('2026-05-03')); // slot 10
      const old = await calc(await week('2026-05-17')); // slot 12
      await c.query(
        `UPDATE payroll_run_lines SET validation_results = (SELECT jsonb_agg(v #- '{directive,units}') FROM jsonb_array_elements(validation_results) v)
          WHERE run_id = $1`, [old]);
      await c.query("UPDATE payroll_run_headers SET status = 'approved', approved_at = now() WHERE id = $1", [old]);
      const late = await calc(await week('2026-05-10')); // slot 11
      const repeat = await calc(await week('2026-05-24', '2026-05-18')); // slot 12 again
      const said = String((await c.query(`SELECT explanation->'paye' AS e FROM payroll_run_lines WHERE run_id = $1 AND employee_id = $2`, [late, big])).rows
        .map((r) => JSON.stringify(r.e)));
      const before = [await lineOf(first, big), await lineOf(old, big), await lineOf(late, big), await lineOf(repeat, big)];
      await c.query("UPDATE payroll_run_headers SET status = 'draft', approved_at = NULL WHERE id = $1", [old]);
      await calc(old);
      await calc(late);
      return { before, said, after: [await lineOf(old, big), await lineOf(late, big), await lineOf(repeat, big)] };
    });
    expect(got.before).toEqual([S10, { paye: 576.93, units: null }, NIL, NIL]);
    expect(got.said).toContain('stored no slots, so slot 11 is taken as withheld there');
    expect(got.after).toEqual([S12, S11, NIL]);
  }, 120_000);

  it('a line capped at the cash it pays still covers its slots', async () => {
    const got = await inCase(60_000, async ({ big }) => {
      const capped = await calc(await week('2026-05-10'));
      return [await lineOf(capped, big), await lineOf(await calc(await week('2026-05-17', '2026-05-11')), big)];
    });
    expect(got).toEqual([{ paye: 5940, units: [11] }, NIL]); // R6 000 less R60 UIF; one slot of R60 000 a month is R13 846.15
  }, 120_000);

  it('only lines in the same tax year count, and a slot skipped at a new directive is withheld', async () => {
    const got = await inCase(null, async ({ big }) => {
      await directive(big, 2500, '2025-03-01', '2026-02-28');
      await directive(big, 2500, '2026-03-01', '2026-06-30');
      await directive(big, 5000, '2026-07-01', null);
      const lastYear = await calc(await week('2026-02-22', '2026-02-27')); // slot 52 of 2025/26
      const march = await calc(await week('2026-03-08')); // slot 2, a period without a line before it
      const june = await calc(await week('2026-06-28')); // slot 18
      const july = await calc(await week('2026-07-05', '2026-07-12')); // slot 20, after slot 18: slot 19 would have been paid on 5 July
      return [(await lineOf(lastYear, big)).units, await lineOf(march, big), await lineOf(june, big), await lineOf(july, big)];
    });
    // R5 000 a month: C(20) - C(18) = 23 076.92 - 20 769.23.
    expect(got).toEqual([[52], { paye: 576.93, units: [2] }, { paye: 576.93, units: [18] }, { paye: 2307.69, units: [19, 20] }]);
  }, 120_000);

  /** The run paid 28 February 2026, then the next period, paid `payDate` in slot 2: 8 March weekly, 15 March fortnightly. */
  const OVER_MARCH = { weekly: { before: ['2026-02-23', '2026-03-01'], payDate: '2026-03-08', count: 51 }, fortnightly: { before: ['2026-02-16', '2026-03-01'], payDate: '2026-03-15', count: 25 } } as const;

  it.each([['weekly', false], ['fortnightly', true]] as const)(
    'the pay day moves at 1 March, %s: the first line covers slot 1 too and the year is R30 000.00', async (frequency, underOldDirective) => {
      const y = OVER_MARCH[frequency];
      const got = await inCase(null, async ({ big }) => {
        await c.query('UPDATE payroll_employees SET pay_frequency = $2 WHERE id = $1', [big, frequency]);
        if (underOldDirective) await directive(big, 4000, '2025-03-01', '2026-02-28');
        await directive(big, 2500, '2026-03-01', null);
        await calc(await run(frequency, '2026-02-28', [...y.before]));
        const runs: string[] = [];
        for (let i = 0; i < y.count; i += 1) runs.push(await calc(await run(frequency, plus(y.payDate, i * (frequency === 'weekly' ? 7 : 14)))));
        const first = await lineOf(runs[0]!, big);
        await calc(runs[0]!);
        const paye = await Promise.all(runs.map((id) => payeOf(id, big)));
        return { first, again: await lineOf(runs[0]!, big), total: cents(paye.reduce((a, b) => a + b, 0)) };
      });
      expect(got.first.units).toEqual(frequency === 'weekly' ? [1, 2] : [1, 2, 3, 4]);
      expect(got.again).toEqual(got.first);
      expect(got.total).toBe(30000);
    }, 300_000);

  it('the first line of a tax year covers its own slot alone without that line or the directive on slot 1\'s pay date', async () => {
    const first = (o: { line?: 'none' | 'cancelled' | 'fortnightly'; from?: string; payDate?: string }) => inCase(null, async ({ big }) => {
      await directive(big, 2500, o.from ?? '2026-03-01', null);
      if (o.line === 'fortnightly') await c.query("UPDATE payroll_employees SET pay_frequency = 'fortnightly' WHERE id = $1", [big]);
      if (o.line !== 'none') {
        const [kind, days] = o.line === 'fortnightly' ? ['fortnightly', OVER_MARCH.fortnightly.before] as const : ['weekly', OVER_MARCH.weekly.before] as const;
        const before = await calc(await run(kind, '2026-02-28', [...days]));
        if (o.line === 'cancelled') await c.query("UPDATE payroll_run_headers SET status = 'cancelled' WHERE id = $1", [before]);
        expect((await c.query('SELECT 1 FROM payroll_run_lines WHERE run_id = $1 AND employee_id = $2', [before, big])).rowCount).toBe(1);
      }
      await c.query("UPDATE payroll_employees SET pay_frequency = 'weekly' WHERE id = $1", [big]);
      return (await lineOf(await calc(await week('2026-03-08', o.payDate)), big)).units;
    });
    expect(await first({})).toEqual([1, 2]); // the control
    expect(await first({ line: 'none' })).toEqual([2]);
    expect(await first({ line: 'cancelled' })).toEqual([2]);
    expect(await first({ line: 'fortnightly' })).toEqual([1, 2]); // the two count as one
    expect(await first({ from: '2026-03-02' })).toEqual([2]);
    expect(await first({ payDate: '2026-03-07' })).toEqual([1]); // an ordinary year start
  }, 120_000);
});
