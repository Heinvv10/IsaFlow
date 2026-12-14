/**
 * W22 part 1 (wave 7 FW1; engine 23) on real Postgres, two tenants. Every row is written through the real writers where
 * one exists (createFringeBenefit, assignComponentToEmployee, setEmployeePayFrequency) and every run is costed by the real
 * writer (calculatePayrollRun), so the guard lift and the costing are proven on stored rows, not on a fixture:
 *  - tenant A, weekly (R6 000 a week): a company vehicle (R400 000, 3.5%), a R1 500 travel allowance (3701, 80%) and an
 *    employer pension of 15% of RFI (3817) are costed: the 3802 item is R14 000 x 12 / 52 = 3 230.77 with its monthly value
 *    (Seventh Schedule para 7(4)(a); UNVERIFIED per period: FRINGE_PERIOD_VALUE_UNVERIFIED on the line), 80% of each in PAYE,
 *    the 3817 = 15% x 6 000 = 900; the run is stamped version 23;
 *  - tenant B, fortnightly, 10x (R60 000, a R4 000 000 vehicle), a later-dated window (August): 140 000 x 12 / 26 = 64 615.38;
 *    neither tenant's run reads the other's rows;
 *  - a 3801 component is still refused on a weekly employee (FW2), and the refused write leaves no row; a frequency change
 *    to weekly with a vehicle row is allowed, with a 3801 row refused;
 *  - a fringe benefit change is judged against a paid weekly run's own days, not its EMP201 month;
 *  - an open (not final) weekly run, even last tax year's, holds the pay week and an open fortnightly run the anchor: a
 *    one-day pay weekday move beside it would repeat or skip a vehicle pay-day slot (review #1973 L-a);
 *  - round 3 (breaker M1, ruling): a slot another run already carries is nil on the real calculate path: the late week of
 *    22-28 Feb 2027 paid Sat 27 Feb is slot 52, held by the week paid Sun 21 Feb; the holder keeps it on recalculation,
 *    and once the holder is cancelled the late week carries it.
 * Each case runs in its own transaction and rolls back (w6-fqb1.helpers twoRunsInMonth).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool, type PoolClient } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { dropTenants, seedTenant, twoRunsInMonth, type Tenant } from './w6-fqb1.helpers';
import { approve, seedWeekly, weeklyRun } from './w6-fqc.helpers';
import { calculatePayrollRun } from '@/modules/accounting/services/payroll/payrollRunService';
import { createFringeBenefit } from '@/modules/accounting/services/payroll/fringeBenefitService';
import { assignComponentToEmployee } from '@/modules/accounting/services/payroll/payrollEmployeeComponentService';
import { setEmployeePayFrequency } from '@/modules/accounting/services/payroll/payrollEmployeePayFrequency';
import { PAYROLL_CALCULATION_VERSION } from '@/modules/accounting/services/payroll/payrollCalculationVersion';
import { setPayWeekSettings } from '@/modules/accounting/services/payroll/payrollPayWeekSettings';
import { formatMoney } from '@/lib/money/formatMoney';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
let A: Tenant;
let B: Tenant;
let c: PoolClient;

beforeAll(async () => { A = await seedTenant(pool, 'W7 FW1 A'); B = await seedTenant(pool, 'W7 FW1 B'); });
afterAll(async () => { try { await dropTenants(pool, [A, B]); } finally { await pool.end(); } });

const actor = (t: Tenant) => ({ userId: t.user, channel: 'rest' as const });
const component = async (t: Tenant, name: string, code: string, flags = { uif: false, sdl: true }) => String((await c.query(
  `INSERT INTO payroll_components (company_id, name, sars_source_code, component_type, is_taxable, is_uif_applicable, is_sdl_applicable)
   VALUES ($1, $2, $3, 'earning', true, $4, $5) RETURNING id`, [t.company, name, code, flags.uif, flags.sdl])).rows[0].id);
const vehicle = (t: Tenant, employee: string, value: number, from = '2026-01-01') => createFringeBenefit(t.company, employee,
  { kind: 'company_vehicle', determinedValue: value, maintenancePlan: false, businessUseAtLeast80: false, effectiveFrom: from, effectiveTo: null }, actor(t));
const refused = (p: Promise<unknown>) => p.then(() => 'written', (e: unknown) => `${(e as Error).constructor.name}: ${(e as Error).message}`);

interface Item { sarsSourceCode: string; amount: number; payeIncludedAmount?: number; monthlyValue?: number; periodsInYear?: number; payDaySlot?: number; payDaySlotHeldBy?: string }
async function lineOf(runId: string, employee: string) {
  const r = (await c.query(
    `SELECT l.component_breakdown AS items, l.taxable_income::float8 AS taxable, l.gross_pay::float8 AS gross,
            ARRAY(SELECT v->>'code' FROM jsonb_array_elements(l.validation_results) v) AS codes, h.calculation_version AS version
       FROM payroll_run_lines l JOIN payroll_run_headers h ON h.id = l.run_id WHERE l.run_id = $1 AND l.employee_id = $2`, [runId, employee])).rows[0];
  const items = r.items as Item[];
  return { ...r, item: (code: string) => items.find((i) => i.sarsSourceCode === code) } as {
    taxable: number; gross: number; codes: string[]; version: number; item: (code: string) => Item | undefined;
  };
}

describe('FW1: weekly and fortnightly lines cost fringe benefits', () => {
  it('tenant A weekly (vehicle, 3701, 15% of RFI) and tenant B fortnightly at 10x in August: each costed on its own rows', async () => {
    const got = await twoRunsInMonth(pool, A, async (cl) => { c = cl; }, async () => {
      const a = await seedWeekly(c, A);
      await c.query('UPDATE payroll_components SET counts_as_rfi = true WHERE id = $1', [a.salary]);
      await component(A, 'Company car', '3802');
      const travel = await component(A, 'Travel allowance', '3701');
      const pension = await component(A, 'Employer pension', '3817', { uif: true, sdl: true });
      await vehicle(A, a.big, 400000);
      await assignComponentToEmployee(A.company, a.big, pension, 0, '2026-01-01', undefined, true, actor(A), 0.15);
      await c.query(`INSERT INTO payroll_employee_components (employee_id, component_id, amount, effective_from) VALUES ($1, $2, 1500, '2026-01-01')`, [a.big, travel]);

      const b = await seedWeekly(c, B);
      await c.query(`UPDATE payroll_employees SET pay_frequency = 'fortnightly' WHERE id = $1`, [b.big]);
      await c.query('UPDATE payroll_employee_components SET amount = 60000 WHERE employee_id = $1', [b.big]);
      await component(B, 'Company car', '3802');
      await vehicle(B, b.big, 4000000);

      const runA = await weeklyRun(c, A, ['2026-06-06', '2026-06-12']);
      // Paid Sunday 14 June, two days after the period: the run date places the vehicle's slot (payDateOf), not period_end.
      await c.query(`UPDATE payroll_run_headers SET run_date = '2026-06-14' WHERE id = $1`, [runA]);
      await calculatePayrollRun(runA, A.company);
      const runB = String((await c.query(
        `INSERT INTO payroll_run_headers (company_id, period_month, period_year, status, pay_frequency, period_start, period_end)
         VALUES ($1, 8, 2026, 'draft', 'fortnightly', '2026-08-03', '2026-08-16') RETURNING id`, [B.company])).rows[0].id);
      await calculatePayrollRun(runB, B.company);
      const cross = Number((await c.query(
        `SELECT count(*) FROM payroll_run_lines l JOIN payroll_run_headers h ON h.id = l.run_id
          WHERE (h.id = $1 AND l.employee_id IN ($3, $4)) OR (h.id = $2 AND l.employee_id IN ($5, $6))`,
        [runA, runB, b.big, b.young, a.big, a.young])).rows[0].count);
      return { a: await lineOf(runA, a.big), b: await lineOf(runB, b.big), cross };
    });
    expect(got.a.version).toBe(PAYROLL_CALCULATION_VERSION);
    expect(PAYROLL_CALCULATION_VERSION).toBeGreaterThanOrEqual(23); // FW1's, or a later engine PR's
    // 14 June 2026 is 105 days after 1 March: slot 16 (period_end 12 June would be slot 15); C(16) - C(15) = 51 692.31 - 48 461.54.
    expect(got.a.item('3802')).toMatchObject({ amount: 3230.77, payeIncludedAmount: 2584.62, monthlyValue: 14000, periodsInYear: 52, payDaySlot: 16 });
    expect(got.a.item('3701')).toMatchObject({ amount: 1500, payeIncludedAmount: 1200 });
    expect(got.a.item('3817')?.amount).toBe(900);
    // Taxable before the s11F deduction: 6 000 + 2 584.62 + 1 200 + 900; cash gross leaves out the non-cash 3802 and 3817.
    expect(got.a.taxable).toBe(10684.62);
    expect(got.a.gross).toBe(7500);
    expect(got.a.codes).toContain('FRINGE_PERIOD_VALUE_UNVERIFIED');
    // No run date: paid on period_end, 16 August 2026 = slot 13; C(13) - C(12) = 840 000.00 - 775 384.62.
    expect(got.b.item('3802')).toMatchObject({ amount: 64615.38, monthlyValue: 140000, periodsInYear: 26, payDaySlot: 13 });
    expect(got.b.codes).toContain('FRINGE_PERIOD_VALUE_UNVERIFIED');
    expect(got.cross).toBe(0);
  });

  it('a 3801 stays refused on a weekly employee and writes nothing; a frequency change to weekly is allowed with a vehicle, refused with a 3801', async () => {
    const got = await twoRunsInMonth(pool, A, async (cl) => { c = cl; }, async () => {
      const a = await seedWeekly(c, A);
      const loanBenefit = await component(A, 'Loan benefit', '3801');
      await component(A, 'Company car', '3802');
      const rows = async () => Number((await c.query('SELECT count(*) FROM payroll_employee_components WHERE component_id = $1', [loanBenefit])).rows[0].count);
      const before = await rows();
      const assign = await refused(assignComponentToEmployee(A.company, a.big, loanBenefit, 100, '2026-06-01', undefined, true, actor(A)));
      const after = await rows();
      // A monthly employee of tenant A with a vehicle moves to weekly; another with a 3801 row is refused.
      const m1 = String((await c.query(`INSERT INTO payroll_employees (company_id, employee_number, first_name, last_name, start_date, date_of_birth, tax_number, pay_frequency)
        VALUES ($1, 'FW1-M1', 'Mia', 'Car', '2020-01-01', '1985-01-01', '0123456789', 'monthly') RETURNING id`, [A.company])).rows[0].id);
      const m2 = String((await c.query(`INSERT INTO payroll_employees (company_id, employee_number, first_name, last_name, start_date, date_of_birth, tax_number, pay_frequency)
        VALUES ($1, 'FW1-M2', 'Max', 'Loan', '2020-01-01', '1985-01-01', '0123456789', 'monthly') RETURNING id`, [A.company])).rows[0].id);
      await vehicle(A, m1, 300000);
      await c.query(`INSERT INTO payroll_employee_components (employee_id, component_id, amount, effective_from) VALUES ($1, $2, 100, '2026-01-01')`, [m2, loanBenefit]);
      const moved = await refused(setEmployeePayFrequency(A.company, m1, 'weekly', actor(A), true, '2026-03-01'));
      const kept = await refused(setEmployeePayFrequency(A.company, m2, 'weekly', actor(A), true, '2026-03-01'));
      const freq = (await c.query('SELECT id, pay_frequency FROM payroll_employees WHERE id = ANY($1)', [[m1, m2]])).rows
        .reduce((o: Record<string, string>, r: { id: string; pay_frequency: string }) => ({ ...o, [r.id === m1 ? 'm1' : 'm2']: r.pay_frequency }), {});
      return { assign, before, after, moved, kept, freq };
    });
    expect(got.assign).toMatch(/FQC-BIG.*weekly.*3801/);
    expect(got.after).toBe(got.before);
    expect(got.moved).toBe('written');
    expect(got.kept).toMatch(/3801 loan benefit/);
    expect(got.freq).toEqual({ m1: 'weekly', m2: 'monthly' });
  });

  it('a vehicle change is judged against a paid weekly run\'s own days: after it, allowed; inside it, refused naming the run, no row written', async () => {
    const got = await twoRunsInMonth(pool, A, async (cl) => { c = cl; }, async () => {
      const a = await seedWeekly(c, A);
      await component(A, 'Company car', '3802');
      const run = await weeklyRun(c, A, ['2026-06-06', '2026-06-12']);
      await calculatePayrollRun(run, A.company);
      await approve(c, run);
      const rows = async () => Number((await c.query('SELECT count(*) FROM payroll_employee_fringe_benefits WHERE employee_id = $1', [a.big])).rows[0].count);
      const inside = await refused(vehicle(A, a.big, 400000, '2026-06-10'));
      const afterInside = await rows();
      // Later in June, outside the paid week: the June EMP201 month has a paid run, but that run never read these days.
      const later = await refused(vehicle(A, a.big, 400000, '2026-06-20'));
      return { inside, afterInside, later, afterLater: await rows() };
    });
    expect(got.inside).toMatch(/FringeBenefitRefused: The weekly run for 2026-06-06 to 2026-06-12 is already paid/);
    expect(got.afterInside).toBe(0);
    expect(got.later).toBe('written');
    expect(got.afterLater).toBe(1);
  });

  it('an open weekly run of last tax year holds the pay weekday; an open fortnightly run holds the anchor (nothing written); a cancelled run holds nothing', async () => {
    const got = await twoRunsInMonth(pool, A, async (cl) => { c = cl; }, async () => {
      const TODAY = '2026-03-05';
      // The settings stamp trigger needs a session user, as withAuth sets it.
      await c.query("SELECT set_config('request.jwt.claims', json_build_object('sub', $1::text)::text, true)", [A.user]);
      const week = (payWeekday: number, fortnightAnchor: string | null = null) =>
        refused(setPayWeekSettings(A.company, { payWeekStartDow: 1, payWeekday, fortnightAnchor }, actor(A), TODAY));
      const settings = async () => (await c.query('SELECT count(*)::int AS n FROM payroll_company_settings WHERE company_id = $1', [A.company])).rows[0].n;
      // Last tax year's last week (paid Sunday 2026-02-22), still a draft after 1 March.
      const old = await weeklyRun(c, A, ['2026-02-16', '2026-02-22'], 2);
      const oneDay = await week(6);
      const anchorBesideWeekly = await week(5, '2026-03-02');
      await c.query(`UPDATE payroll_run_headers SET status = 'cancelled' WHERE id = $1`, [old]);
      const fortnight = String((await c.query(
        `INSERT INTO payroll_run_headers (company_id, period_month, period_year, status, pay_frequency, period_start, period_end)
         VALUES ($1, 3, 2026, 'calculated', 'fortnightly', '2026-03-02', '2026-03-15') RETURNING id`, [A.company])).rows[0].id);
      const anchorHeld = await week(5, '2026-03-09');
      const weekHeld = await week(4, '2026-03-02');
      const rowsWhileHeld = await settings();
      await c.query(`UPDATE payroll_run_headers SET status = 'cancelled' WHERE id = $1`, [fortnight]);
      const afterCancel = await week(4, '2026-03-09');
      return { oneDay, anchorBesideWeekly, anchorHeld, weekHeld, rowsWhileHeld, afterCancel };
    });
    const open = (what: string) => `PayWeekLockedError: The ${what} cannot change while a weekly or fortnightly run is not yet `
      + 'approved: its pay date is already set. Approve or delete that run first.';
    expect(got, JSON.stringify(got)).toEqual({
      oneDay: open('pay week'), anchorBesideWeekly: 'written', anchorHeld: open('fortnight start'), weekHeld: open('pay week'),
      rowsWhileHeld: 1, afterCancel: 'written',
    });
  });

  it('round 3: a pay-day slot another run carries is nil, named on the line; the holder keeps it; cancelled, it holds nothing', async () => {
    const got = await twoRunsInMonth(pool, A, async (cl) => { c = cl; }, async () => {
      const a = await seedWeekly(c, A);
      await component(A, 'Company car', '3802');
      await vehicle(A, a.big, 400000);
      const run = async (start: string, end: string, paid: string) => String((await c.query(
        `INSERT INTO payroll_run_headers (company_id, period_month, period_year, status, pay_frequency, period_start, period_end, run_date)
         VALUES ($1, 2, 2027, 'draft', 'weekly', $2::date, $3::date, $4::date) RETURNING id`, [A.company, start, end, paid])).rows[0].id);
      const vehicleOf = async (id: string) => {
        const l = await lineOf(id, a.big);
        const msg = (await c.query(
          `SELECT v->>'message' AS m FROM payroll_run_lines l, jsonb_array_elements(l.validation_results) v
            WHERE l.run_id = $1 AND l.employee_id = $2 AND v->>'code' = 'FRINGE_PERIOD_VALUE_UNVERIFIED'`, [id, a.big])).rows[0]?.m as string | undefined;
        return { item: l.item('3802'), msg };
      };
      const sunday = await run('2027-02-15', '2027-02-21', '2027-02-21');
      await calculatePayrollRun(sunday, A.company);
      // The breaker's late week: created after a 1 March move to Saturday, paid Sat 27 Feb 2027, slot 52 again.
      const late = await run('2027-02-22', '2027-02-28', '2027-02-27');
      await calculatePayrollRun(late, A.company);
      const lateFirst = await vehicleOf(late);
      await calculatePayrollRun(sunday, A.company);
      const holderAgain = await vehicleOf(sunday);
      await c.query(`UPDATE payroll_run_headers SET status = 'cancelled' WHERE id = $1`, [sunday]);
      await calculatePayrollRun(late, A.company);
      return { sunday, lateFirst, holderAgain, lateAfterCancel: await vehicleOf(late) };
    });
    expect(got.lateFirst.item).toMatchObject({ amount: 0, payDaySlot: 52, monthlyValue: 14000, payDaySlotHeldBy: got.sunday });
    expect(got.lateFirst.msg).toBe(`Company car is nil on this line: this is pay day 52 of the tax year, and the weekly run for 15–21 Feb 2027, `
      + `paid Sun 21 Feb 2027 (run ${got.sunday}) already carries pay day 52's share of the twelve monthly values (${formatMoney(14000)} each), `
      + 'so it is not counted twice. The Seventh Schedule (para 7(4)) values a company vehicle per month and SARS states no weekly or '
      + 'fortnightly figure, so this conversion is unverified: check it with your tax practitioner.');
    // C(52) - C(51) = 168 000 - 164 769.23: the holder keeps the slot when recalculated (a nil line holds nothing).
    expect(got.holderAgain.item).toMatchObject({ amount: 3230.77, payDaySlot: 52 });
    expect(got.holderAgain.item?.payDaySlotHeldBy).toBeUndefined();
    expect(got.lateAfterCancel.item).toMatchObject({ amount: 3230.77, payDaySlot: 52 });
  });
});
