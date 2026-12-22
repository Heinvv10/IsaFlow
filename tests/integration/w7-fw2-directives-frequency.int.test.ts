/**
 * W22 part 2 (wave 7 FW2; engine 24): regular-pay directives (IRP3(b) fixed percentage, IRP3(c) fixed amount) on weekly and fortnightly
 * lines, on real Postgres, two tenants. Every directive goes through the real writer (createTaxDirective, which refused
 * a weekly or fortnightly employee before FW2) and every run is costed by calculatePayrollRun:
 *  - tenant A, weekly (R6 000 a week), a 25% directive effective Monday 8 June 2026: the week of 30 May to 5 June is on
 *    the tables with no partial-period warning (the window starts after the week); the week of 6 to 12 June applies it
 *    and warns DIRECTIVE_PARTIAL_PERIOD (it starts inside the week); the week of 13 to 19 June applies it with no
 *    warning (the run's own dates judge, not its calendar month: a June-month window would call every June week partial);
 *  - an expiry of Friday 12 June: the week of 13 to 19 June is back on the tables and warns DIRECTIVE_ENDED (it was in
 *    force on the day before the week, 12 June; a calendar month's would have looked at 31 May);
 *  - tenant B, fortnightly, 10x (R60 000 a fortnight), a later-dated window (August), 30%: R18 000;
 *  - the approval gate's regularDirectiveRefusal reads the run's own dates and passes a run whose directive stands;
 *  - neither tenant's run reads the other's directive;
 *  - IRP3(c), coordinator ruling (a): R2 500 a month on a weekly line is its pay date's slot share of R30 000 a year
 *    over 52 slots; the pay date is the run's run_date (paid Monday 15 June for the week to 12 June: slot 16,
 *    C(16) - C(15) = 9 230.77 - 8 653.85 = 576.92; the period's last day would give slot 15, 576.93); tenant B
 *    fortnightly, R5 000 a month, paid 16 August (slot 13 of 26): C(13) - C(12) = 30 000 - 27 692.31 = 2 307.69. Each
 *    line warns DIRECTIVE_FIXED_AMOUNT_PER_PERIOD naming its slot;
 *  - stored headers the app does not write (a pay date after the week, or none): calculate, approval and the recorded use
 *    judge the same day, the pay date else the run's last day;
 *  - a 3801 loan benefit already on a weekly employee is refused at calculate with loans (Hein ruling C), before any line.
 * Each case runs in its own transaction and rolls back (w6-fqb1.helpers twoRunsInMonth).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool, type PoolClient } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { dropTenants, seedTenant, twoRunsInMonth, type Tenant } from './w6-fqb1.helpers';
import { seedWeekly, weeklyRun } from './w6-fqc.helpers';
import { calculatePayrollRun } from '@/modules/accounting/services/payroll/payrollRunService';
import { createTaxDirective } from '@/modules/accounting/services/payroll/taxDirectiveService';
import { regularDirectiveRefusal } from '@/modules/accounting/services/payroll/payrollRunRegularDirective';
import { recordRegularDirectiveUses } from '@/modules/accounting/services/payroll/payrollRunDirectiveUses';
import { sql, type TxSql } from '@/lib/neon';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
let A: Tenant;
let B: Tenant;
let c: PoolClient;

beforeAll(async () => { A = await seedTenant(pool, 'W7 FW2 dir A'); B = await seedTenant(pool, 'W7 FW2 dir B'); });
afterAll(async () => {
  try {
    await pool.query('DELETE FROM tax_directives WHERE company_id = ANY($1)', [[A.company, B.company]]);
    await dropTenants(pool, [A, B]);
  } finally { await pool.end(); }
});

/** Through the real writer, then approved straight (the four-eyes approval is the route's, proven in w5-dr). */
async function directive(t: Tenant, employee: string, rate: number, effective: string, expiry?: string, monthly?: number): Promise<string> {
  const d = await createTaxDirective(t.company, {
    employee_id: employee, employee_name: 'Wanda', amount: 0,
    ...(monthly ? { directive_type: 'fixed_amount', tax_amount: monthly } : { directive_type: 'fixed_percentage', tax_rate: rate }),
    effective_date: effective, ...(expiry ? { expiry_date: expiry } : {}), directive_number: `FW2-${Math.floor(Math.random() * 1e9)}`,
  }, t.user);
  await c.query(`UPDATE tax_directives SET status = 'approved' WHERE id = $1`, [d.id]);
  return d.id;
}

interface Line { paye: number; codes: string[]; applied: string | null; perPeriod: string | null }
async function lineOf(runId: string, employee: string): Promise<Line> {
  return (await c.query(
    `SELECT paye::float8 AS paye, ARRAY(SELECT v->>'code' FROM jsonb_array_elements(validation_results) v) AS codes,
            (SELECT v->>'message' FROM jsonb_array_elements(validation_results) v
              WHERE v->>'code' = 'DIRECTIVE_FIXED_AMOUNT_PER_PERIOD' LIMIT 1) AS "perPeriod",
            (SELECT v->'directive'->'applied'->0->>'id' FROM jsonb_array_elements(validation_results) v
              WHERE v->>'code' = 'PAYE_OUTSIDE_TABLES' AND v->>'treatment' = 'directive' LIMIT 1) AS applied
       FROM payroll_run_lines WHERE run_id = $1 AND employee_id = $2`, [runId, employee])).rows[0] as Line;
}

describe('FW2: an IRP3(b) directive on weekly and fortnightly lines', () => {
  it('tenant A weekly: judged on each week\'s own dates; tenant B fortnightly at 10x in August', async () => {
    const got = await twoRunsInMonth(pool, A, async (cl) => { c = cl; }, async () => {
      const a = await seedWeekly(c, A);
      const id = await directive(A, a.big, 0.25, '2026-06-08');
      const weeks = [] as Line[];
      for (const w of [['2026-05-30', '2026-06-05'], ['2026-06-06', '2026-06-12'], ['2026-06-13', '2026-06-19']] as const) {
        const run = await weeklyRun(c, A, w);
        await calculatePayrollRun(run, A.company);
        weeks.push(await lineOf(run, a.big));
        if (w[0] === '2026-06-13') weeks.push({ ...weeks[weeks.length - 1]!, applied: String(await regularDirectiveRefusal(A.company, run)) });
      }

      const b = await seedWeekly(c, B);
      await c.query(`UPDATE payroll_employees SET pay_frequency = 'fortnightly' WHERE id = $1`, [b.big]);
      await c.query('UPDATE payroll_employee_components SET amount = 60000 WHERE employee_id = $1', [b.big]);
      const idB = await directive(B, b.big, 0.3, '2026-03-01');
      const runB = String((await c.query(
        `INSERT INTO payroll_run_headers (company_id, period_month, period_year, status, pay_frequency, period_start, period_end)
         VALUES ($1, 8, 2026, 'draft', 'fortnightly', '2026-08-03', '2026-08-16') RETURNING id`, [B.company])).rows[0].id);
      await calculatePayrollRun(runB, B.company);
      const cross = Number((await c.query(
        `SELECT count(*) FROM payroll_run_lines l
          WHERE l.run_id = $1 AND EXISTS (SELECT 1 FROM jsonb_array_elements(l.validation_results) v WHERE strpos(v->>'directive', $2) > 0)`,
        [runB, id])).rows[0].count);
      return { id, idB, weeks, b: await lineOf(runB, b.big), cross };
    });
    // Week 1 (30 May - 5 June, paid 5 June): before the window, on the tables, and not "partial" (a June window would say so).
    expect(got.weeks[0]!.applied).toBeNull();
    expect(got.weeks[0]!.codes).not.toContain('DIRECTIVE_PARTIAL_PERIOD');
    // Week 2 (6 - 12 June): in force on its pay date, applied, and warned: the window starts inside the week.
    expect([got.weeks[1]!.applied, got.weeks[1]!.paye]).toEqual([got.id, 1500]);
    expect(got.weeks[1]!.codes).toContain('DIRECTIVE_PARTIAL_PERIOD');
    // Week 3 (13 - 19 June): applied for the whole week, no partial warning; the approval gate agrees (null: no refusal).
    expect([got.weeks[2]!.applied, got.weeks[2]!.paye]).toEqual([got.id, 1500]);
    expect(got.weeks[2]!.codes).not.toContain('DIRECTIVE_PARTIAL_PERIOD');
    expect(got.weeks[3]!.applied).toBe('null');
    // Tenant B: 30% of R60 000 = R18 000 on its fortnight; tenant A's directive is on none of B's lines.
    expect([got.b.applied, got.b.paye]).toEqual([got.idB, 18000]);
    expect(got.cross).toBe(0);
  });

  it('a directive that expired on the day before a week: that week is on the tables and warns DIRECTIVE_ENDED', async () => {
    const got = await twoRunsInMonth(pool, A, async (cl) => { c = cl; }, async () => {
      const a = await seedWeekly(c, A);
      await directive(A, a.big, 0.25, '2026-03-01', '2026-06-12');
      const run = await weeklyRun(c, A, ['2026-06-13', '2026-06-19']);
      await calculatePayrollRun(run, A.company);
      return lineOf(run, a.big);
    });
    expect(got.applied).toBeNull();
    expect(got.codes).toContain('DIRECTIVE_ENDED');
    expect(got.codes).not.toContain('DIRECTIVE_PARTIAL_PERIOD');
  });

  it('IRP3(c) (ruling (a)): a weekly line takes its pay date\'s slot share of the monthly amount; tenant B fortnightly', async () => {
    const got = await twoRunsInMonth(pool, A, async (cl) => { c = cl; }, async () => {
      const a = await seedWeekly(c, A);
      const id = await directive(A, a.big, 0, '2026-03-01', undefined, 2500);
      const run = await weeklyRun(c, A, ['2026-06-06', '2026-06-12']);
      await c.query(`UPDATE payroll_run_headers SET run_date = '2026-06-15' WHERE id = $1`, [run]);
      await calculatePayrollRun(run, A.company);

      const b = await seedWeekly(c, B);
      await c.query(`UPDATE payroll_employees SET pay_frequency = 'fortnightly' WHERE id = $1`, [b.big]);
      await c.query('UPDATE payroll_employee_components SET amount = 60000 WHERE employee_id = $1', [b.big]);
      const idB = await directive(B, b.big, 0, '2026-03-01', undefined, 5000);
      const runB = String((await c.query(
        `INSERT INTO payroll_run_headers (company_id, period_month, period_year, status, pay_frequency, period_start, period_end)
         VALUES ($1, 8, 2026, 'draft', 'fortnightly', '2026-08-03', '2026-08-16') RETURNING id`, [B.company])).rows[0].id);
      await calculatePayrollRun(runB, B.company);
      return { id, idB, a: await lineOf(run, a.big), b: await lineOf(runB, b.big) };
    });
    expect([got.a.applied, got.a.paye]).toEqual([got.id, 576.92]);
    expect(got.a.perPeriod).toContain('the share of pay-day slot 16 is R');
    expect(got.a.perPeriod).not.toContain('The pay day moved'); // slot 16 is its own: placed by the pay date, not the week's end
    expect([got.b.applied, got.b.paye]).toEqual([got.idB, 2307.69]);
    expect(got.b.perPeriod).toContain('the share of pay-day slot 13 is R');
  });

  it('stored headers: calculate and approval judge one date and one window (a pay date after the week; none at all)', async () => {
    const costed = async (effective: string, days: readonly [string, string], runDate: string | null) => twoRunsInMonth(
      pool, A, async (cl) => { c = cl; }, async () => {
        const a = await seedWeekly(c, A);
        const id = await directive(A, a.big, 0.25, effective);
        const run = await weeklyRun(c, A, days);
        await c.query('UPDATE payroll_run_headers SET run_date = $2::date WHERE id = $1', [run, runDate]);
        await calculatePayrollRun(run, A.company);
        const { applied, paye } = await lineOf(run, a.big);
        await recordRegularDirectiveUses(sql as unknown as TxSql, A.company, run);
        const judged = (await c.query('SELECT judge_date::text AS d FROM payroll_run_directive_uses WHERE run_id = $1', [run])).rows.map((r) => r.d);
        return { applied: applied === id, paye, refusal: await regularDirectiveRefusal(A.company, run), judged };
      });
    const tables = 840.23; // R6 000 a week on the tables
    // Paid Monday 15 June for the week to 12 June, a directive from the 15th: in force on the pay date, so it applies.
    expect(await costed('2026-06-15', ['2026-06-06', '2026-06-12'], '2026-06-15')).toEqual({ applied: true, paye: 1500, refusal: null, judged: ['2026-06-15'] });
    // No pay date: judged on the run's last day, never the month's.
    expect(await costed('2026-06-20', ['2026-06-06', '2026-06-12'], null)).toEqual({ applied: false, paye: tables, refusal: null, judged: [] });
    expect(await costed('2026-06-08', ['2026-05-30', '2026-06-05'], null)).toEqual({ applied: false, paye: tables, refusal: null, judged: [] });
    expect(await costed('2026-06-08', ['2026-06-06', '2026-06-12'], null)).toEqual({ applied: true, paye: 1500, refusal: null, judged: ['2026-06-12'] });
  });

  it('a 3801 row already on a weekly employee: calculate refuses, naming the employee, and writes no line (ruling C)', async () => {
    const got = await twoRunsInMonth(pool, A, async (cl) => { c = cl; }, async () => {
      const a = await seedWeekly(c, A);
      const benefit = String((await c.query(
        `INSERT INTO payroll_components (company_id, name, sars_source_code, component_type) VALUES ($1, 'Loan benefit', '3801', 'earning') RETURNING id`,
        [A.company])).rows[0].id);
      await c.query(`INSERT INTO payroll_employee_components (employee_id, component_id, amount, effective_from) VALUES ($1, $2, 100, '2026-06-01')`, [a.big, benefit]);
      const run = await weeklyRun(c, A, ['2026-06-06', '2026-06-12']);
      const calc = await calculatePayrollRun(run, A.company).then(() => null, (e: unknown) => e as { code?: string; status?: number; message: string });
      return { calc, lines: Number((await c.query('SELECT COUNT(*) FROM payroll_run_lines WHERE run_id = $1', [run])).rows[0].count) };
    });
    expect(got.calc).toMatchObject({ code: 'PAY_FREQUENCY_REFUSED', status: 400 });
    expect(got.calc?.message).toContain("employees FQC-BIG have a 3801 low-interest loan benefit component, and loans aren't supported for weekly or fortnightly pay yet");
    expect(got.lines).toBe(0);
  });
});
