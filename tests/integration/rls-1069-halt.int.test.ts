/**
 * Migration 1069's halts, what it leaves alone, and its rollback's refusal. A child table in a state 1069 did not create is refused before it is touched: a policy counts as
 * 1069's own by name, command, permissiveness and role, and nothing else may sit beside it. The final check
 * allows system_curve_points_read on loan_rate_points for SELECT and nowhere else, and requires that each parent keeps a
 * conditional app_user SELECT policy.
 * PostgreSQL ORs permissive policies, so a stray one under that name would undo the tenant policies beside it.
 * Each test runs in one transaction that is rolled back.
 */
import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool, type PoolClient } from 'pg';
import { assertLocalFixtureDbUrl } from './fixtureDbGuard';

assertLocalFixtureDbUrl('DATABASE_URL', process.env.DATABASE_URL, ['isaflow_schema_fixture']);

const MIGRATION = readFileSync('scripts/migrations/sql/1069_child_table_parent_join_rls.sql', 'utf8');
const ROLLBACK = readFileSync('scripts/rollback/1069_child_table_parent_join_rls.sql', 'utf8');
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

/** Row security flags and every policy. */
const state = async () => ({
  flags: (await c.query(`SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
    WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' ORDER BY 1`)).rows,
  policies: (await c.query('SELECT * FROM pg_policies ORDER BY schemaname, tablename, policyname')).rows,
});
const stray = (table: string, command: string, role = 'app_user') =>
  c.query(`CREATE POLICY system_curve_points_read ON public.${table} FOR ${command} TO ${role} USING (true)`);
const command = async () => (await c.query(`SELECT cmd FROM pg_policies
  WHERE tablename = 'loan_rate_points' AND policyname = 'system_curve_points_read'`)).rows;

describe('1069: the final check on system_curve_points_read', () => {
  it.each([['SELECT', 'app_user'], ['ALL', 'app_user'], ['SELECT', 'PUBLIC']])(
    'on another child table, FOR %s TO %s, the check refuses it', async (cmd, role) => {
      await stray('customer_invoice_items', cmd, role);
      await expect(c.query(HALT)).rejects.toThrow('1069: unexpected policy system_curve_points_read on customer_invoice_items');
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

describe('1069: the final check on a parent\'s own SELECT policy', () => {
  const refused = '1069: purchase_orders needs app_user SELECT policies with a condition';

  it('a permissive USING (true) on a parent stops the migration', async () => {
    await c.query('CREATE POLICY zz_open ON public.purchase_orders FOR SELECT TO app_user USING (true)');
    await expect(c.query(MIGRATION)).rejects.toThrow(refused);
  });

  /** A role whose privileges app_user inherits: its policies apply to app_user too. */
  const inheritedRole = () => c.query('CREATE ROLE zz_1069_inherited NOLOGIN; GRANT zz_1069_inherited TO app_user');

  it('a permissive USING (true) on a parent, granted to a role app_user inherits, stops the migration', async () => {
    await inheritedRole();
    await c.query('CREATE POLICY zz_open ON public.purchase_orders FOR SELECT TO zz_1069_inherited USING (true)');
    await expect(c.query(MIGRATION)).rejects.toThrow(refused);
  });

  it('a stray policy on a child table, granted to a role app_user inherits, is refused by the check', async () => {
    await inheritedRole();
    await stray('customer_invoice_items', 'SELECT', 'zz_1069_inherited');
    await expect(c.query(HALT)).rejects.toThrow('1069: unexpected policy system_curve_points_read on customer_invoice_items');
  });

  const dropParentReadPolicies = async () => {
    const r = await c.query(`SELECT policyname FROM pg_policies WHERE schemaname = 'public'
      AND tablename = 'purchase_orders' AND cmd IN ('SELECT', 'ALL') AND roles && ARRAY['app_user', 'public']::name[]`);
    expect(r.rows.length).toBeGreaterThan(0);
    for (const { policyname } of r.rows) await c.query(`DROP POLICY "${policyname}" ON public.purchase_orders`);
  };

  it('a parent with no app_user SELECT policy stops the migration', async () => {
    await dropParentReadPolicies();
    await expect(c.query(MIGRATION)).rejects.toThrow(refused);
  });

  it('a parent whose only app_user SELECT policy has no USING clause stops the migration', async () => {
    await dropParentReadPolicies();
    // PostgreSQL shows no rows through such a policy, so it is not a read predicate.
    await c.query('CREATE POLICY zz_no_using ON public.purchase_orders FOR SELECT TO app_user');
    await expect(c.query(MIGRATION)).rejects.toThrow(refused);
    await expect(c.query('SELECT 1')).rejects.toThrow('current transaction is aborted');
  });
});

describe('1069: a child table in a state it did not create', () => {
  const T = 'public.customer_invoice_items';
  const refused = '1069: customer_invoice_items already has row security or a policy that 1069 did not create';
  const otherRole = `CREATE ROLE zz_1069_reader NOLOGIN;
    CREATE POLICY zz_earlier ON ${T} FOR SELECT TO zz_1069_reader USING (true)`;
  const expectRefusal = async () => {
    const before = await state();
    await c.query('SAVEPOINT s');
    await expect(c.query(MIGRATION)).rejects.toThrow(refused);
    await expect(c.query('SELECT 1')).rejects.toThrow('current transaction is aborted');
    await c.query('ROLLBACK TO SAVEPOINT s');
    expect(await state()).toEqual(before);
  };

  it.each([
    ['row security on and no policy', `ALTER TABLE ${T} ENABLE ROW LEVEL SECURITY`],
    ['FORCE alone', `ALTER TABLE ${T} FORCE ROW LEVEL SECURITY`],
    ['row security on and a policy for another role', `ALTER TABLE ${T} ENABLE ROW LEVEL SECURITY; ${otherRole}`],
    ['row security off and a dormant policy for another role', otherRole],
    ['row security off and a dormant app_user policy', `CREATE POLICY zz_earlier ON ${T} FOR SELECT TO app_user USING (true)`],
  ])('%s: refused, nothing changed', async (_name, setup) => {
    await c.query(ROLLBACK);
    await c.query(setup);
    await expectRefusal();
  });

  it('only some of 1069\'s four policies: refused, nothing changed', async () => {
    await c.query(`DROP POLICY tenant_isolation_via_parent_delete ON ${T}`);
    await expectRefusal();
  });

  it.each([
    ['FOR SELECT TO another role', 'FOR SELECT TO zz_1069_reader'],
    ['FOR SELECT TO app_user', 'FOR SELECT TO app_user'],
    ['FOR ALL TO another role', 'FOR ALL TO zz_1069_reader'],
    ['FOR ALL TO app_user and another role', 'FOR ALL TO app_user, zz_1069_reader'],
    ['restrictive', 'AS RESTRICTIVE FOR ALL TO app_user'],
  ])('the first draft\'s name on a policy %s: refused, nothing changed', async (_name, shape) => {
    await c.query(ROLLBACK);
    await c.query(`CREATE ROLE zz_1069_reader NOLOGIN; ALTER TABLE ${T} ENABLE ROW LEVEL SECURITY;
      CREATE POLICY tenant_isolation_via_parent ON ${T} ${shape} USING (true)`);
    await expectRefusal();
  });

  it.each([
    ['FOR ALL', 'FOR ALL TO app_user'],
    ['TO another role', 'FOR SELECT TO zz_1069_reader'],
    ['restrictive', 'AS RESTRICTIVE FOR SELECT TO app_user'],
  ])('one of the four names on a policy %s: refused, nothing changed', async (_name, shape) => {
    await c.query(`CREATE ROLE zz_1069_reader NOLOGIN; DROP POLICY tenant_isolation_via_parent_select ON ${T};
      CREATE POLICY tenant_isolation_via_parent_select ON ${T} ${shape} USING (true)`);
    await expectRefusal();
  });

  it.each([
    ['for another role', 'zz_earlier', 'zz_1069_reader'],
    ['named as a service mirror, for another role', 'app_service_select', 'zz_1069_reader'],
    ['named as the system curve policy, for app_user', 'system_curve_points_read', 'app_user'],
  ])('1069\'s four policies and one %s: refused, nothing changed', async (_name, policy, role) => {
    await c.query(`CREATE ROLE zz_1069_reader NOLOGIN; DROP POLICY IF EXISTS ${policy} ON ${T};
      CREATE POLICY ${policy} ON ${T} FOR SELECT TO ${role} USING (true)`);
    await expectRefusal();
  });

  it('the first draft\'s single policy is 1069\'s own: replaced by the four', async () => {
    await c.query(ROLLBACK);
    await c.query(`ALTER TABLE ${T} ENABLE ROW LEVEL SECURITY;
      CREATE POLICY tenant_isolation_via_parent ON ${T} TO app_user USING (false)`);
    await c.query(MIGRATION);
    const r = await c.query(`SELECT policyname FROM pg_policies
      WHERE tablename = 'customer_invoice_items' AND policyname LIKE 'tenant\\_%' ORDER BY 1`);
    expect(r.rows.map((x) => x.policyname)).toEqual(['delete', 'insert', 'select', 'update']
      .map((cmd) => `tenant_isolation_via_parent_${cmd}`));
  });
});

describe('1069: the service mirrors', () => {
  /** The 28 tables, as the rollback lists them. */
  const tables = [...new Set([...ROLLBACK.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]!))];
  const policies = async (names: string[], inside: boolean) => (await c.query(`SELECT * FROM pg_policies
    WHERE (schemaname = 'public' AND tablename = ANY($1)) = $2 ORDER BY schemaname, tablename, policyname`,
  [names, inside])).rows;
  const drift = async () => (await c.query(`SELECT why, tbl::text, what FROM public.app_service_policy_drift()
    ORDER BY 1, 2, 3`)).rows;

  it('are synced on the 28 tables only: drift on another table stays as it was', async () => {
    const children = (await c.query(`SELECT DISTINCT tablename FROM pg_policies WHERE schemaname = 'public'
      AND policyname = 'tenant_isolation_via_parent_select' AND tablename = ANY($1)`, [tables])).rows
      .map((r) => r.tablename as string);
    expect(children).toHaveLength(28);
    const migrated = await policies(children, true);
    await c.query(ROLLBACK);
    // One mirror missing on a real table, and one the global sync would drop as extra.
    await c.query(`DROP POLICY app_service_select ON public.purchase_orders;
      CREATE TABLE public.zz_1069_unrelated (id int);
      CREATE POLICY app_service_delete ON public.zz_1069_unrelated FOR DELETE TO app_service USING (true)`);
    const planted = [{ why: 'extra', tbl: 'zz_1069_unrelated', what: 'delete' },
      { why: 'missing', tbl: 'purchase_orders', what: 'select' }];
    expect(await drift()).toEqual(planted);
    const others = await policies(children, false);
    await c.query(MIGRATION);
    expect(await policies(children, false)).toEqual(others);
    expect(await policies(children, true)).toEqual(migrated);
    expect(await drift()).toEqual(planted);
  });

  it('on a child table: a same-named one of another shape is replaced, an extra one is dropped', async () => {
    await c.query(`ALTER POLICY app_service_select ON public.po_items USING (false);
      REVOKE DELETE ON public.po_items FROM app_user`);
    await c.query(MIGRATION);
    const r = await c.query(`SELECT policyname, qual FROM pg_policies
      WHERE tablename = 'po_items' AND policyname IN ('app_service_select', 'app_service_delete')`);
    expect(r.rows).toEqual([{ policyname: 'app_service_select', qual: 'true' }]);
  });
});

describe('1069: the rollback beside a policy 1069 did not create', () => {
  it.each([
    ['a later policy', 'zz_later', 'customer_invoice_items', 'FOR SELECT TO app_user'],
    ['a restrictive one', 'zz_restrict', 'webhook_deliveries', 'AS RESTRICTIVE FOR SELECT TO app_user'],
    ['the system curve name on another child', 'system_curve_points_read', 'po_items', 'FOR SELECT TO app_user'],
    ['a mirror name for another role', 'app_service_select', 'document_links', 'FOR SELECT TO zz_1069_reader'],
  ])('%s: aborts, leaving row security, FORCE and every policy', async (_name, policy, table, shape) => {
    await c.query(`CREATE ROLE zz_1069_reader NOLOGIN; DROP POLICY IF EXISTS ${policy} ON public.${table};
      CREATE POLICY ${policy} ON public.${table} ${shape} USING (true)`);
    const before = await state();
    await c.query('SAVEPOINT s');
    await expect(c.query(ROLLBACK)).rejects.toThrow(`1069 rollback: policies 1069 did not create: ${policy} on ${table}`);
    await c.query('ROLLBACK TO SAVEPOINT s');
    expect(await state()).toEqual(before);
  });
});

describe('1069: the rollback of other states', () => {
  it('the first draft\'s policy is dropped and row security left off and un-forced', async () => {
    const T = 'public.customer_invoice_items';
    await c.query(ROLLBACK);
    await c.query(`ALTER TABLE ${T} ENABLE ROW LEVEL SECURITY; ALTER TABLE ${T} FORCE ROW LEVEL SECURITY;
      CREATE POLICY tenant_isolation_via_parent ON ${T} FOR ALL TO app_user USING (false)`);
    await c.query(ROLLBACK);
    const after = await state();
    expect(after.policies.filter((p) => p.tablename === 'customer_invoice_items')).toEqual([]);
    expect(after.flags.find((f) => f.relname === 'customer_invoice_items'))
      .toMatchObject({ relrowsecurity: false, relforcerowsecurity: false });
  });

  it('a table 1069 did not secure, on and forced with no policy, stays so', async () => {
    const T = 'public.customer_invoice_items';
    await c.query(ROLLBACK);
    await c.query(`ALTER TABLE ${T} ENABLE ROW LEVEL SECURITY; ALTER TABLE ${T} FORCE ROW LEVEL SECURITY`);
    await c.query(ROLLBACK);
    const after = await state();
    expect(after.policies.filter((p) => p.tablename === 'customer_invoice_items')).toEqual([]);
    expect(after.flags.find((f) => f.relname === 'customer_invoice_items'))
      .toMatchObject({ relrowsecurity: true, relforcerowsecurity: true });
  });
});

describe('1069: a policy still being created', () => {
  it.each([
    ['the rollback', ROLLBACK, '1069 rollback: policies 1069 did not create: zz_concurrent on webhook_deliveries'],
    // The starting-state message, not the final check's: the migration saw the policy before touching the table.
    ['the migration', MIGRATION,
      '1069: webhook_deliveries already has row security or a policy that 1069 did not create'],
  ])('%s waits for the uncommitted CREATE POLICY, then refuses it', async (_name, sql, refusal) => {
    const two = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
    const writer = await two.connect();
    const roller = await two.connect();
    try {
      const { pid } = (await roller.query('SELECT pg_backend_pid() AS pid')).rows[0];
      await writer.query('BEGIN; CREATE POLICY zz_concurrent ON public.webhook_deliveries FOR SELECT TO app_user USING (true)');
      await roller.query('BEGIN');
      const outcome = roller.query(sql).then(() => 'committed', (e: Error) => e.message);
      await expect.poll(async () => (await writer.query('SELECT 1 FROM pg_locks WHERE pid = $1 AND NOT granted', [pid]))
        .rowCount, { timeout: 4000, interval: 20 }).toBe(1);
      await writer.query('COMMIT');
      expect(await outcome).toBe(refusal);
    } finally {
      await writer.query('ROLLBACK');
      await roller.query('ROLLBACK');
      await writer.query('DROP POLICY IF EXISTS zz_concurrent ON public.webhook_deliveries');
      writer.release();
      roller.release();
      await two.end();
    }
  });
});
