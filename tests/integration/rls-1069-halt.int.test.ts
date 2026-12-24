/**
 * Migration 1069's final check: system_curve_points_read is allowed on loan_rate_points for SELECT and nowhere else.
 * PostgreSQL ORs permissive policies, so a stray one under that name would undo the tenant policies beside it.
 * Each test runs in one transaction that is rolled back.
 */
import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool, type PoolClient } from 'pg';
import { assertLocalFixtureDbUrl } from './fixtureDbGuard';

assertLocalFixtureDbUrl('DATABASE_URL', process.env.DATABASE_URL, ['isaflow_schema_fixture']);

const MIGRATION = readFileSync('scripts/migrations/sql/1069_child_table_parent_join_rls.sql', 'utf8');
/** The final check alone, for a state the statements before it would repair. */
const HALT = MIGRATION.slice(MIGRATION.indexOf('-- ── the halt'));

let pool: Pool;
let c: PoolClient;

beforeAll(() => { pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 }); });
afterAll(() => pool.end());
beforeEach(async () => {
  c = await pool.connect();
  await c.query('BEGIN');
});
afterEach(async () => {
  await c.query('ROLLBACK');
  c.release();
});

const stray = (table: string, command: string, role = 'app_user') =>
  c.query(`CREATE POLICY system_curve_points_read ON public.${table} FOR ${command} TO ${role} USING (true)`);
const command = async () => (await c.query(`SELECT cmd FROM pg_policies
  WHERE tablename = 'loan_rate_points' AND policyname = 'system_curve_points_read'`)).rows;

describe('1069: the final check on system_curve_points_read', () => {
  it.each([['SELECT', 'app_user'], ['ALL', 'app_user'], ['SELECT', 'PUBLIC']])(
    'a stray one on another child table, FOR %s TO %s, stops the migration', async (cmd, role) => {
      await stray('customer_invoice_items', cmd, role);
      await expect(c.query(MIGRATION)).rejects.toThrow('1069: unexpected policy system_curve_points_read on customer_invoice_items');
    });

  it.each(['ALL', 'UPDATE', 'DELETE'])('on loan_rate_points FOR %s, the check refuses it', async (cmd) => {
    expect(HALT).toMatch(/^-- ── the halt[^]*DO \$\$/);
    await c.query(HALT);
    await c.query('DROP POLICY system_curve_points_read ON public.loan_rate_points');
    await stray('loan_rate_points', cmd);
    await expect(c.query(HALT)).rejects.toThrow('1069: unexpected policy system_curve_points_read on loan_rate_points');
  });

  it('on loan_rate_points for another command, the whole migration replaces it with the SELECT policy', async () => {
    await c.query('DROP POLICY system_curve_points_read ON public.loan_rate_points');
    await stray('loan_rate_points', 'ALL');
    await c.query(MIGRATION);
    expect(await command()).toEqual([{ cmd: 'SELECT' }]);
  });
});
