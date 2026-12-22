/**
 * Wave 7 FW2 fixtures for the IRP3(c) suites: weekly and fortnightly regular runs of one company, their employees'
 * fixed-amount directives, and what each line withheld and stored. Every case runs in its own transaction and rolls back
 * (w6-fqb1.helpers); every run is costed by calculatePayrollRun.
 */
import { expect } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { twoRunsInMonth, type Tenant } from './w6-fqb1.helpers';
import { seedWeekly } from './w6-fqc.helpers';
import { insertDirective } from './w5-dr.helpers';
import { calculatePayrollRun } from '@/modules/accounting/services/payroll/payrollRunService';

export type Frequency = 'weekly' | 'fortnightly';
export interface CoveredLine { paye: number; units: number[] | null }

const DAY = 86_400_000;
export const plus = (day: string, n: number): string => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
export const cents = (n: number): number => Math.round(n * 100) / 100;
export const daysOf = (frequency: Frequency): number => (frequency === 'weekly' ? 7 : 14);

export function irp3cRig(pool: Pool, tenant: () => Tenant) {
  let c: PoolClient;
  const company = () => tenant().company;
  const rig = {
    db: () => c,
    /** One case, rolled back: `big` earns R6 000 a week and `young` R1 500. */
    inCase: <T>(fn: (p: { big: string; young: string }) => Promise<T>): Promise<T> =>
      twoRunsInMonth(pool, tenant(), async (cl) => { c = cl; }, async () => fn(await seedWeekly(c, tenant()))),
    /** A regular run paid on `payDate`, for the days given (default: the period ending on it). */
    run: async (frequency: Frequency, payDate: string, days?: readonly [string, string]): Promise<string> => {
      const [start, end] = days ?? [plus(payDate, 1 - daysOf(frequency)), payDate];
      return String((await c.query(
        `INSERT INTO payroll_run_headers (company_id, period_month, period_year, status, pay_frequency, period_start, period_end, run_date)
         VALUES ($1, $2, $3, 'draft', $4, $5::date, $6::date, $7::date) RETURNING id`,
        [company(), Number(payDate.slice(5, 7)), Number(payDate.slice(0, 4)), frequency, start, end, payDate])).rows[0].id);
    },
    /** The Monday to Sunday week ending `sunday`, paid that day or on `payDate`. */
    week: (sunday: string, payDate = sunday): Promise<string> => rig.run('weekly', payDate, [plus(sunday, -6), sunday]),
    calc: async (id: string): Promise<string> => { await calculatePayrollRun(id, company()); return id; },
    /** `count` runs, a period apart, paid from `first`, each calculated. */
    paid: async (frequency: Frequency, first: string, count: number): Promise<string[]> => {
      const ids: string[] = [];
      for (let i = 0; i < count; i += 1) ids.push(await rig.calc(await rig.run(frequency, plus(first, i * daysOf(frequency)))));
      return ids;
    },
    paidAt: (employee: string, frequency: Frequency) => c.query('UPDATE payroll_employees SET pay_frequency = $2 WHERE id = $1', [employee, frequency]),
    directive: (employee: string, amount: number, effective: string, expiry: string | null = null): Promise<string> =>
      insertDirective(c as unknown as Pool, company(), employee, { type: 'fixed_amount', amount, effective, expiry }),
    dropLine: (id: string, employee: string) => c.query('DELETE FROM payroll_run_lines WHERE run_id = $1 AND employee_id = $2', [id, employee]),
    approve: (id: string) => c.query("UPDATE payroll_run_headers SET status = 'approved', approved_at = now() WHERE id = $1", [id]),
    /** What a line withheld and the 52nds of the year it stored. */
    lineOf: async (id: string, employee: string): Promise<CoveredLine> => {
      const r = (await c.query(
        `SELECT paye::float8 AS paye, (SELECT v->'directive'->'units' FROM jsonb_array_elements(validation_results) v
           WHERE v->>'code' = 'PAYE_OUTSIDE_TABLES') AS units
           FROM payroll_run_lines WHERE run_id = $1 AND employee_id = $2`, [id, employee])).rows[0];
      return { paye: Number(r.paye), units: r.units ?? null };
    },
    /** The message of the line's warning `code`, or null. */
    said: async (id: string, employee: string, code: string): Promise<string | null> => (await c.query(
      `SELECT (SELECT v->>'message' FROM jsonb_array_elements(validation_results) v WHERE v->>'code' = $3 LIMIT 1) AS m
         FROM payroll_run_lines WHERE run_id = $1 AND employee_id = $2`, [id, employee, code])).rows[0].m as string | null,
    total: async (ids: string[], employee: string): Promise<number> => cents(Number((await c.query(
      'SELECT COALESCE(sum(paye), 0)::float8 AS t FROM payroll_run_lines WHERE run_id = ANY($1::uuid[]) AND employee_id = $2', [ids, employee])).rows[0].t)),
  };
  return rig;
}

/** No unit of the year on two lines. */
export function expectOnce(lines: CoveredLine[]): void {
  const units = lines.flatMap((l) => l.units ?? []);
  expect(units).toEqual([...new Set(units)]);
}
