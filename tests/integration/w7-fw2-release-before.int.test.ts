/**
 * Wave 7 FW2 (review round 3): the release before calculation version 24 judging a run this version calculated, as it does
 * while a deploy switches over or after a rollback. It takes a higher calculation version and knows no pay-day slots, so it must
 * refuse every weekly and fortnightly line under a directive ("recalculate this run") and then refuse to calculate it. Its own
 * SQL is in w7-fw2-release-before.helpers. Monthly lines are stored as before and pass there as here.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { insertDirective } from './w5-dr.helpers';
import { dropTenants, seedTenant, type Tenant } from './w6-fqb1.helpers';
import { irp3cRig } from './w7-fw2-irp3c.helpers';
import { releasedDirectiveRefusal, releasedRefusesDirectives } from './w7-fw2-release-before.helpers';
import { regularDirectiveRefusal } from '@/modules/accounting/services/payroll/payrollRunRegularDirective';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 3 });
let A: Tenant;
beforeAll(async () => { A = await seedTenant(pool, 'W7 FW2 release before'); });
afterAll(async () => { try { await dropTenants(pool, [A]); } finally { await pool.end(); } });
const { inCase, run, calc, paidAt, db } = irp3cRig(pool, () => A);

const codes = async (id: string) => [(await regularDirectiveRefusal(A.company, id))?.code ?? null, (await releasedDirectiveRefusal(A.company, id))?.code ?? null];
const cancel = (id: string) => db().query("UPDATE tax_directives SET status = 'cancelled' WHERE id = $1", [id]);
const DIRECTIVES = [['fixed_amount', { type: 'fixed_amount', amount: 2500 }], ['fixed_percentage', { type: 'fixed_percentage', rate: 0.25 }]] as const;

describe.each(DIRECTIVES)('FW2: the release before, on a run calculated by this one under a %s directive', (_type, terms) => {
  it.each(['weekly', 'fortnightly'] as const)('%s: refused there whether the directive is still in force or was cancelled since, and not calculated there', async (frequency) => {
    await inCase(async ({ big }) => {
      await paidAt(big, frequency);
      const d = await insertDirective(db() as unknown as Pool, A.company, big, { ...terms, effective: '2026-03-01' });
      const id = await calc(await run(frequency, '2026-06-14'));
      expect(await codes(id)).toEqual([null, 'regular_directive_changed']);
      expect(await releasedRefusesDirectives(A.company, [big], '2026-06-08', '2026-06-14')).toHaveLength(1);
      await cancel(d);
      expect(await codes(id)).toEqual(['regular_directive_changed', 'regular_directive_changed']);
      expect(await releasedRefusesDirectives(A.company, [big], '2026-06-08', '2026-06-14')).toBeNull();
      await calc(id); // the tables, as either release costs it now
      expect(await codes(id)).toEqual([null, null]);
    });
  }, 120_000);

  it('monthly: passes there as here, the directive named on the line as before', async () => {
    await inCase(async ({ big }) => {
      await db().query("UPDATE payroll_employees SET pay_frequency = 'monthly' WHERE id = $1", [big]);
      const d = await insertDirective(db() as unknown as Pool, A.company, big, { ...terms, effective: '2026-03-01' });
      const id = String((await db().query(
        `INSERT INTO payroll_run_headers (company_id, period_month, period_year, status, pay_frequency, run_date)
         VALUES ($1, 6, 2026, 'draft', 'monthly', '2026-06-25') RETURNING id`, [A.company])).rows[0].id);
      await calc(id);
      const stored = (await db().query(
        `SELECT v->'directive' AS d FROM payroll_run_lines l, jsonb_array_elements(l.validation_results) v
          WHERE l.run_id = $1 AND l.employee_id = $2 AND v->>'code' = 'PAYE_OUTSIDE_TABLES'`, [id, big])).rows[0].d as Record<string, unknown>;
      expect(Object.keys(stored).sort()).toEqual(['fixedAmount', 'id', 'number', 'rate', 'type']);
      expect(stored.id).toBe(d);
      expect(await codes(id)).toEqual([null, null]);
    });
  }, 120_000);
});
