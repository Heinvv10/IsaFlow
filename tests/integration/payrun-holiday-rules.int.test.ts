/**
 * The rules around public holiday work (payrollHolidayPay) through the real chain: the rate on the holiday's own date,
 * monthly runs only, the pay-run panel as the only place a holiday row is changed or removed, a blocking error when the
 * terms it was captured under no longer hold, the tax flags of the 3607 earning and the runs a rollback must hold back.
 * December 2026: 16, 25 and 26 Dec. R20 000 over 40 hours a week; a day of 8 hours = R923.08. Disposable fixture DB only.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import createRun from '../../pages/api/payroll/runs/index';
import assignments from '../../pages/api/payroll/employees/[id]/components';
import { holidayRows } from '../../src/modules/accounting/services/payroll/payrollRunHolidayRead';
import { runLinesRefusal } from '../../src/modules/accounting/services/payroll/payrollRunRecalcGate';
import type { TxSql } from '../../src/lib/neon';
import { applyPackageToEmployee, createPayPackage, setPackageComponents } from '../../src/modules/accounting/services/payroll/payPackageService';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { inputsFixture } from './payrun-period-inputs.helpers';
import { calculatedRun, type Route } from './w3-01-payroll.helpers';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
const fx = inputsFixture(pool);
const { state, put, line } = fx;
let dec = '';

type Held = { hoursWorked: number; ordinaryDay: boolean } | null;
interface HolidayState {
  employees: Array<{ employeeId: string; hourlyRates: Record<string, number | null> }>;
  rows: Array<{ employeeId: string; employeeName: string; date: string }>;
}
const holiday = (date: string, hoursWorked: number | null, expected: Held = null, run = dec, employeeId = state.employee) =>
  put(run, { employeeId, holiday: { date, hoursWorked, ordinaryDay: true, expected } });
const holidayState = async (run = dec) => ((await fx.get(run)).body.data as unknown as { inputs: { holiday: HolidayState } }).inputs.holiday;
const stored = async () => (await pool.query(
  `SELECT id, holiday_date::text AS date, amount::float8 AS amount, effective_from::text AS "from", effective_to::text AS "to"
     FROM payroll_employee_components WHERE employee_id = $1 AND holiday_date IS NOT NULL ORDER BY holiday_date`, [state.employee])).rows;
const eightHours = { hoursWorked: 8, ordinaryDay: true };
const errorsOf = async (run: string) => (await line(run)).validation_results
  .filter((v: { severity: string }) => v.severity === 'error').map((v: { code: string }) => v.code);
const refusal = async (run = dec) => (await runLinesRefusal(state.coA, run))?.code ?? null;
const said = (body: unknown) => JSON.stringify(body);
const employee = (set: string) => pool.query(`UPDATE payroll_employees SET ${set} WHERE id = $1`, [state.employee]);

beforeAll(fx.setUp);
beforeEach(async () => {
  await fx.freshCompany();
  await employee('hours_per_week = 40, hours_per_day = 8');
  dec = await calculatedRun(fx.call, 12);
});
afterEach(async () => {
  await pool.query('DELETE FROM pay_package_components WHERE package_id IN (SELECT id FROM pay_packages WHERE company_id = $1)', [state.coA]);
  await pool.query('DELETE FROM pay_packages WHERE company_id = $1', [state.coA]);
  await fx.dropCompany();
});
afterAll(fx.tearDown);
describe('the rate', () => {
  it('is the basic in force on the holiday itself, unrounded, rounded once at the end', async () => {
    await pool.query(`UPDATE payroll_employee_components SET effective_to = '2026-12-19' WHERE employee_id = $1 AND is_recurring`, [state.employee]);
    await pool.query(
      `INSERT INTO payroll_employee_components (employee_id, component_id, amount, effective_from, is_recurring)
       SELECT employee_id, component_id, 30000, '2026-12-20', TRUE FROM payroll_employee_components WHERE employee_id = $1 AND is_recurring`, [state.employee]);
    const rates = (await holidayState()).employees[0]!.hourlyRates;
    expect([rates['2026-12-16']!.toFixed(4), rates['2026-12-25']!.toFixed(4)]).toEqual(['115.3846', '173.0769']);
    expect((await holiday('2026-12-16', 8)).statusCode).toBe(200);
    expect((await holiday('2026-12-25', 8)).statusCode).toBe(200);
    expect((await stored()).map((r) => r.amount)).toEqual([923.08, 1384.62]);
  });
});

describe('monthly pay runs only', () => {
  it('a weekly run is not offered it and refuses it with a sentence', async () => {
    await employee(`pay_frequency = 'weekly'`);
    const made = await fx.call(createRun as Route, 'POST', '/api/payroll/runs', undefined, { body: { frequency: 'weekly', periodStart: '2026-12-21' } });
    expect(made.statusCode, said(made.body)).toBe(201);
    const week = String(made.body.data!.id);
    expect((await holidayState(week)).employees).toEqual([]);
    const res = await holiday('2026-12-25', 8, null, week);
    expect([res.statusCode, said(res.body).includes('monthly pay runs only')], said(res.body)).toEqual([400, true]);
    expect(await stored()).toEqual([]);
  });
});

describe('only the pay-run panel changes or removes a holiday row', () => {
  it('the employee page refuses date edits, ending and cancelling, and says where to do it', async () => {
    await holiday('2026-12-25', 8);
    const before = (await stored())[0]!;
    const url = `/api/payroll/employees/${state.employee}/components`;
    const call = (method: string, body: unknown) => fx.call(assignments as Route, method, url, state.employee, { body, query: { aid: before.id } });
    for (const [method, body] of [
      ['PATCH', { effectiveFrom: '2027-01-01', effectiveTo: '2027-01-31' }],
      ['DELETE', { effectiveTo: '2026-12-15' }],
      ['DELETE', { effectiveTo: '2026-12-31', cancel: true }],
    ] as const) {
      const res = await call(method, body);
      expect([res.statusCode, said(res.body).includes('Public holiday work')], `${method} ${said(res.body)}`).toEqual([400, true]);
    }
    expect((await stored())[0]).toEqual(before);
  });

  it('a pay package does not cut it, and says where it is removed', async () => {
    await holiday('2026-12-25', 8);
    const pkg = await createPayPackage({ companyId: state.coA, code: 'OT', name: 'Overtime package', userId: fx.admin });
    await setPackageComponents(state.coA, pkg.id, [{ componentId: state.comp.overtime!, amount: 100, isRecurring: true }]);
    await expect(applyPackageToEmployee(state.coA, pkg.id, state.employee, '2026-12-01', fx.admin)).rejects.toThrow(/Public holiday work/);
    expect((await stored())[0]).toMatchObject({ from: '2026-12-01', to: '2026-12-31' });
  });
});

describe('the panel holds only the live rows of its own run', () => {
  const january = async () => {
    const made = await fx.call(createRun as Route, 'POST', '/api/payroll/runs', undefined, { body: { month: 1, year: 2027 } });
    expect(made.statusCode, said(made.body)).toBe(201);
    return String(made.body.data!.id);
  };

  /** Were the row still this run's, a changed pay basis would refuse its approval over it. */
  const notHeld = async () => {
    await employee(`pay_basis = 'hourly', hourly_rate = 100`);
    expect((await fx.recalculate(dec)).statusCode).toBe(200);
    expect(await refusal()).not.toBe('holiday_terms_changed');
    await employee(`pay_basis = 'monthly', hourly_rate = NULL`);
  };

  it('a row moved to another month leaves the old one and is listed, and removed, where it now sits', async () => {
    await holiday('2026-12-25', 8);
    const jan = await january();
    await pool.query(`UPDATE payroll_employee_components SET effective_from = '2027-01-01', effective_to = '2027-01-31' WHERE employee_id = $1 AND holiday_date IS NOT NULL`, [state.employee]);
    expect((await holidayState()).rows).toEqual([]);
    await notHeld();
    const again = await holiday('2026-12-25', 8);
    expect([again.statusCode, said(again.body).includes('different pay period')], said(again.body)).toEqual([409, true]);
    expect((await holidayState(jan)).rows).toMatchObject([{ date: '2026-12-25' }]);
    const gone = await holiday('2026-12-25', null, eightHours, jan);
    expect(gone.statusCode, said(gone.body)).toBe(200);
    expect(await stored()).toEqual([]);
  });

  it('a cancelled row is not listed, holds nothing, and the date can be captured again', async () => {
    await holiday('2026-12-25', 8);
    await pool.query(`UPDATE payroll_employee_components SET effective_to = effective_from - 1 WHERE employee_id = $1 AND holiday_date IS NOT NULL`, [state.employee]);
    expect((await holidayState()).rows).toEqual([]);
    await notHeld();
    const again = await holiday('2026-12-25', 8);
    expect(again.statusCode, said(again.body)).toBe(200);
    expect(await stored()).toMatchObject([{ amount: 923.08, from: '2026-12-01', to: '2026-12-31' }]);
    expect((await line(dec)).gross).toBe(20923.08);
  });
});

describe('which rows are the panel\'s', () => {
  it('a replaced row is not listed, holds nothing, and the date can be captured again', async () => {
    await holiday('2026-12-25', 8);
    await pool.query('UPDATE payroll_employee_components SET superseded_at = NOW() WHERE employee_id = $1 AND holiday_date IS NOT NULL', [state.employee]);
    expect((await holidayState()).rows).toEqual([]);
    const again = await holiday('2026-12-25', 8);
    expect(again.statusCode, said(again.body)).toBe(200);
    expect((await holidayState()).rows).toHaveLength(1);
  });
  // Row level security hides the other company from the app, so the query's own filter is asked on a connection that sees all.
  it('asks for one company\'s rows itself, whatever the connection may see', async () => {
    const all = (async (strings: TemplateStringsArray, ...values: unknown[]) => (await pool.query(
      strings.reduce((text, part, i) => `${text}$${i}${part}`), values)).rows) as unknown as TxSql;
    const coB = (await pool.query('SELECT company_id AS id FROM payroll_employees WHERE id = $1', [state.employeeB])).rows[0]!.id as string;
    await pool.query(
      `INSERT INTO payroll_employee_components (employee_id, component_id, amount, quantity, quantity_unit, rate_multiplier, effective_from,
         effective_to, is_recurring, holiday_date, holiday_hours_worked, holiday_day_hours, holiday_ordinary_day)
       VALUES ($1, $2, 1, 1, 'hour', 1.0, '2026-12-01', '2026-12-31', FALSE, '2026-12-25', 8, 8, TRUE)`, [state.employeeB, state.comp.foreign]);
    try {
      const period = { year: 2026, month: 12 };
      expect((await holidayRows(all, coB, period, null)).map((r) => r.employee_id)).toEqual([state.employeeB]);
      expect(await holidayRows(all, state.coA, period, null)).toEqual([]);
      expect(await holidayRows(all, state.coA, period, [state.employeeB], '2026-12-25')).toEqual([]);
    } finally {
      await pool.query('DELETE FROM payroll_employee_components WHERE employee_id = $1 AND holiday_date IS NOT NULL', [state.employeeB]);
    }
  });
});

describe('a holiday outside their employment', () => {
  it.each([
    ['before they started', `start_date = '2026-12-18'`, '2026-12-16'],
    ['after they left', `end_date = '2026-12-18'`, '2026-12-25'],
  ])('is refused at capture: %s', async (_case, set, date) => {
    await employee(set);
    const res = await holiday(date, 8); // and nothing is written
    expect([res.statusCode, said(res.body).includes('not employed')], said(res.body)).toEqual([400, true]);
    expect(await stored()).toEqual([]);
  });
});

describe('a row a paid run read', () => {
  it('stays: it is that run\'s history, even from another run\'s panel', async () => {
    expect((await holiday('2026-12-25', 8)).statusCode).toBe(200);
    const plan = await fx.preview(dec);
    const approved = await fx.doApprove(dec, (plan.body.data as { planHash: string }).planHash);
    expect(approved.statusCode, said(approved.body)).toBe(200);
    await employee(`pay_frequency = 'weekly'`);
    // The week that reads the month's once-offs (it holds the 1st) owns the row; a later week does not.
    const week = async (periodStart: string) => {
      const made = await fx.call(createRun as Route, 'POST', '/api/payroll/runs', undefined, { body: { frequency: 'weekly', periodStart } });
      expect(made.statusCode, said(made.body)).toBe(201);
      return String(made.body.data!.id);
    };
    const first = await week('2026-11-30');
    expect((await holidayState(first)).rows).toMatchObject([{ date: '2026-12-25' }]);
    const res = await holiday('2026-12-25', null, eightHours, first);
    expect([res.statusCode, said(res.body).includes('already paid')], said(res.body)).toEqual([400, true]);
    const later = await week('2026-12-21');
    expect((await holidayState(later)).rows).toEqual([]);
    const elsewhere = await holiday('2026-12-25', null, eightHours, later);
    expect([elsewhere.statusCode, said(elsewhere.body).includes('not on this run')], said(elsewhere.body)).toEqual([400, true]);
    expect(await stored()).toHaveLength(1);
  });
});

describe('when the terms it was captured under no longer hold', () => {
  const blockedUntilRemoved = async () => {
    // Held before any recalculation too: an audited change asks for one first, a silent one (the earning's flags) is caught here.
    expect(['holiday_terms_changed', 'components_changed_after_calculation']).toContain(await refusal());
    expect((await fx.recalculate(dec)).statusCode).toBe(200);
    expect(await refusal()).toBe('holiday_terms_changed');
    expect((await holidayState()).rows).toMatchObject([{ employeeId: state.employee, date: '2026-12-25' }]);
  };
  const removeIt = async () => {
    const res = await holiday('2026-12-25', null, eightHours);
    expect(res.statusCode, said(res.body)).toBe(200);
    expect(await stored()).toEqual([]);
    expect(await refusal()).toBeNull();
  };

  it('no longer salaried: a blocking error on the line, and the panel still removes it', async () => {
    await holiday('2026-12-25', 8);
    expect(await refusal()).toBeNull();
    await employee(`pay_basis = 'hourly', hourly_rate = 100`);
    await blockedUntilRemoved();
    expect(await errorsOf(dec)).toContain('HOLIDAY_TERMS_CHANGED');
    await removeIt();
  });

  it('not employed on the holiday: the same', async () => {
    await holiday('2026-12-25', 8);
    await employee(`end_date = '2026-12-18'`);
    await blockedUntilRemoved();
    expect(await errorsOf(dec)).toContain('HOLIDAY_TERMS_CHANGED');
    await removeIt();
  });

  it('no longer on the monthly run at all: the run is still held, and the row is listed by name', async () => {
    const other = await fx.addEmployee('E-OTHER');
    await pool.query(
      `INSERT INTO payroll_employee_components (employee_id, component_id, amount, effective_from, is_recurring)
       SELECT $2, component_id, 1000, '2026-01-01', TRUE FROM payroll_employee_components WHERE employee_id = $1 AND is_recurring`, [state.employee, other]);
    await holiday('2026-12-25', 8);
    await employee(`pay_frequency = 'weekly'`);
    await blockedUntilRemoved();
    expect((await holidayState()).rows[0]!.employeeName.trim().length).toBeGreaterThan(0);
    await removeIt();
  });

  it('the earning was deactivated, so no run reads the row: still held, not dropped unseen', async () => {
    await holiday('2026-12-25', 8);
    await pool.query('UPDATE payroll_components SET is_active = FALSE WHERE id = $1', [state.comp.overtime]);
    await blockedUntilRemoved();
    await removeIt();
  });

  it('the earning no longer counts for UIF: the same, and the line names what to switch on', async () => {
    await holiday('2026-12-25', 8);
    await pool.query('UPDATE payroll_components SET is_uif_applicable = FALSE WHERE id = $1', [state.comp.overtime]);
    await blockedUntilRemoved();
    expect(await errorsOf(dec)).toContain('HOLIDAY_TERMS_CHANGED');
    expect(said((await line(dec)).validation_results)).toContain('switch on UIF on the earning');
    await removeIt();
  });
});

describe('the tax flags of the 3607 earning', () => {
  it.each([
    ['is_taxable', 'Taxable'], ['is_uif_applicable', 'UIF'], ['is_sdl_applicable', 'SDL'],
  ])('refuses capture while %s is off, naming what to switch on', async (column, name) => {
    await pool.query(`UPDATE payroll_components SET ${column} = FALSE WHERE id = $1`, [state.comp.overtime]);
    const res = await holiday('2026-12-25', 8);
    expect([res.statusCode, said(res.body).includes(`Switch on ${name}`)], said(res.body)).toEqual([400, true]);
    expect(await stored()).toEqual([]);
  });
});

describe('rollback', () => {
  it('the migration names a read-only query that lists the runs holding a holiday row', async () => {
    const sql = readFileSync(join(__dirname, '../../scripts/migrations/sql/1082_payroll_public_holiday_work.sql'), 'utf8');
    const query = sql.split('-- ROLLBACK QUERY BEGIN')[1]?.split('-- ROLLBACK QUERY END')[0]?.replace(/^--/gm, '') ?? '';
    expect(query).toMatch(/^\s*SELECT/);
    expect(sql).not.toMatch(/^-- .*\bDELETE the rows\b/m);
    const mine = async () => (await pool.query(query)).rows.filter((r) => r.company_id === state.coA);
    expect(await mine()).toEqual([]);
    await holiday('2026-12-25', 8);
    expect(await mine()).toEqual([expect.objectContaining({ run_id: dec, status: 'calculated' })]);
  });
});
