/**
 * Wave 7 FW2 (review round 2), on Postgres through calculatePayrollRun: an IRP3(c) employee whose last regular line was
 * MONTHLY and paid in the previous tax year moves to weekly or fortnightly pay on 1 March (directiveSlotTaken.ts). When the
 * first pay day falls in slot 2, that line covers slot 1 too, so R2 500 a month is R30 000 for the year. Not for a joiner,
 * a cancelled or off-cycle run, a whole period missed, or a directive that starts after slot 1's pay date.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { dropTenants, seedTenant, type Tenant } from './w6-fqb1.helpers';
import { daysOf, irp3cRig, plus, type Frequency } from './w7-fw2-irp3c.helpers';
import { regularDirectiveRefusal } from '@/modules/accounting/services/payroll/payrollRunRegularDirective';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 3 });
let A: Tenant;
beforeAll(async () => { A = await seedTenant(pool, 'W7 FW2 irp3c from monthly'); });
afterAll(async () => { try { await dropTenants(pool, [A]); } finally { await pool.end(); } });
const { inCase, run, week, calc, paid, paidAt, directive, lineOf, said, total, db } = irp3cRig(pool, () => A);

/** February's monthly run paying `employee`, paid on the 25th; the employee then moves to `frequency`. */
async function february(employee: string, frequency: Frequency): Promise<string> {
  await db().query("UPDATE payroll_employees SET pay_frequency = 'monthly' WHERE id = $1", [employee]);
  const id = String((await db().query(
    `INSERT INTO payroll_run_headers (company_id, period_month, period_year, status, pay_frequency, run_date)
     VALUES ($1, 2, 2026, 'draft', 'monthly', '2026-02-25') RETURNING id`, [A.company])).rows[0].id);
  await calc(id);
  expect((await db().query('SELECT 1 FROM payroll_run_lines WHERE run_id = $1 AND employee_id = $2', [id, employee])).rowCount).toBe(1);
  await paidAt(employee, frequency);
  return id;
}
const FIXED = 'DIRECTIVE_FIXED_AMOUNT_PER_PERIOD';

describe('FW2: from monthly pay to weekly or fortnightly pay on 1 March, a fixed amount of R2 500 a month', () => {
  it.each([
    ['weekly', '2026-03-08', 51, [1, 2], 1153.85], // C(2)
    ['fortnightly', '2026-03-15', 25, [1, 2, 3, 4], 2307.69], // C(4)
  ] as const)('%s, first paid in slot 2: that line covers slot 1 too and the year is R30 000.00', async (frequency, payDate, count, units, paye) => {
    const got = await inCase(async ({ big }) => {
      await directive(big, 2500, '2026-03-01');
      await february(big, frequency);
      const runs = await paid(frequency, payDate, count);
      const first = await lineOf(runs[0]!, big);
      const why = (await db().query('SELECT explanation::text AS t FROM payroll_run_lines WHERE run_id = $1 AND employee_id = $2', [runs[0], big])).rows[0].t as string;
      await calc(runs[0]!); // with the rest of the year calculated
      return { first, again: await lineOf(runs[0]!, big), warned: await said(runs[0]!, big, FIXED), why, year: await total(runs, big) };
    });
    expect(got.first).toEqual({ paye, units });
    expect(got.again).toEqual(got.first);
    expect(got.year).toBe(30000);
    expect(got.warned).toMatch(/slots 1 and 2 is .*pay frequency changed since the last period, so slot 1 is counted here/);
    expect(got.why).toMatch(/slots 1 and 2/);
  }, 300_000);

  it('the current slot alone for a Friday pay day, a joiner, a whole week missed, a later directive, and a cancelled or off-cycle February', async () => {
    const first = (o: { from?: string; days?: [string, string]; payDate?: string; before?: (id: string) => Promise<unknown>; none?: true } = {}) => inCase(async ({ big }) => {
      await directive(big, 2500, o.from ?? '2026-03-01');
      const before = o.none ? null : await february(big, 'weekly');
      if (before) await o.before?.(before);
      const payDate = o.payDate ?? '2026-03-08';
      return lineOf(await calc(await run('weekly', payDate, o.days ?? [plus('2026-03-08', 1 - daysOf('weekly')), '2026-03-08'])), big);
    });
    const slot1 = { paye: 576.92, units: [1] };
    const slot2 = { paye: 576.93, units: [2] };
    expect(await first()).toEqual({ paye: 1153.85, units: [1, 2] }); // the control
    expect(await first({ payDate: '2026-03-06' })).toEqual(slot1);
    expect(await first({ none: true })).toEqual(slot2);
    expect(await first({ days: ['2026-03-08', '2026-03-14'], payDate: '2026-03-14' })).toEqual(slot2);
    expect(await first({ from: '2026-03-02' })).toEqual(slot2);
    expect(await first({ before: (id) => db().query("UPDATE payroll_run_headers SET status = 'cancelled' WHERE id = $1", [id]) })).toEqual(slot2);
    expect(await first({ before: (id) => db().query("UPDATE payroll_run_headers SET run_kind = 'off_cycle', off_cycle_reason = 'bonus' WHERE id = $1", [id]) })).toEqual(slot2);
  }, 120_000);

  it('slot 1 at the amount of the directive in force on its own pay date', async () => {
    const got = await inCase(async ({ big }) => {
      await directive(big, 1000, '2026-02-01', '2026-03-01');
      await directive(big, 2500, '2026-03-02');
      await february(big, 'weekly');
      return lineOf(await calc(await week('2026-03-08')), big);
    });
    expect(got).toEqual({ paye: 807.7, units: [1, 2] }); // R1 000: C(1) = 230.77; R2 500: C(2) - C(1) = 576.93
  }, 120_000);

  it('the cash cap still applies, and what it cut is not caught up', async () => {
    const got = await inCase(async ({ young }) => {
      await directive(young, 10000, '2026-03-01'); // R4 615.38 for two slots, from R1 500 less R15 UIF
      await february(young, 'weekly');
      const [one, two] = await paid('weekly', '2026-03-08', 2);
      return [await lineOf(one!, young), (await lineOf(two!, young)).units];
    });
    expect(got).toEqual([{ paye: 1485, units: [1, 2] }, [3]]);
  }, 120_000);

  it('approval refuses the first line once February is cancelled, until it is recalculated', async () => {
    const got = await inCase(async ({ big }) => {
      await directive(big, 2500, '2026-03-01');
      const before = await february(big, 'weekly');
      const first = await calc(await week('2026-03-08'));
      const refusal = async () => (await regularDirectiveRefusal(A.company, first))?.code ?? null;
      const codes = [await refusal()];
      await db().query("UPDATE payroll_run_headers SET status = 'cancelled' WHERE id = $1", [before]);
      codes.push(await refusal());
      await calc(first);
      return [...codes, await refusal()];
    });
    expect(got).toEqual([null, 'recalculate_required', null]);
  }, 120_000);
});
