/**
 * Migration 1069: row security on the 28 tenant child tables without a company_id, tenant through the parent row.
 * Two tenants, A with 2 rows and B with 3 in every table, and a shared system rate curve with one point, as migration
 * 393 seeds SA Prime (the CI baseline holds no data, a migrated database does). Each test runs in one transaction that is rolled back.
 */
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it } from 'vitest';
import { Pool, type PoolClient } from 'pg';
import { assertLocalFixtureDbUrl } from './fixtureDbGuard';
import { CHILDREN, COMPANYLESS_PARENTS, childRow, insert, seedCompanyless, seedDocument, seedTenant, withoutParentKeyIndex, type Child, type Tenant } from './rls-1069-child-tables.helpers';

assertLocalFixtureDbUrl('DATABASE_URL', process.env.DATABASE_URL, ['isaflow_schema_fixture']);

const TABLES = CHILDREN.map((ch) => ch.table);
const all = (n: number) => Object.fromEntries(TABLES.map((t) => [t, n]));
const MIGRATION = 'scripts/migrations/sql/1069_child_table_parent_join_rls.sql';
const ROLLBACK = 'scripts/rollback/1069_child_table_parent_join_rls.sql';

let pool: Pool;
let c: PoolClient;
let A: Tenant;
let B: Tenant;
/** The shared system curve. */
let systemCurve: string;

beforeAll(() => { pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 }); });
afterAll(() => pool.end());
beforeEach(async () => {
  c = await pool.connect();
  await c.query('BEGIN');
  // 1022 retired these two with ENABLE ALWAYS triggers that refuse every write; the policy is still there to be proved.
  await c.query('ALTER TABLE supplier_purchase_orders DISABLE TRIGGER USER; ALTER TABLE supplier_purchase_order_items DISABLE TRIGGER USER');
  await c.query("SET LOCAL session_replication_role = 'replica'");
  [A, B] = [await seedTenant(c), await seedTenant(c)];
  for (const ch of CHILDREN) {
    for (const [t, rows] of [[A, 2], [B, 3]] as const) {
      for (let n = 1; n <= rows; n++) await insert(c, ch.table, childRow(ch, t.parent[ch.parent]!, n));
    }
  }
  systemCurve = crypto.randomUUID();
  await insert(c, 'loan_rate_curves', { id: systemCurve, name: `System ${systemCurve}`, is_system: true });
  await insert(c, 'loan_rate_points', { curve_id: systemCurve, effective_date: '2026-01-01', rate: 0.1 });
});
afterEach(async () => {
  await c.query('ROLLBACK');
  c.release();
});

/** Become `role`, with withAuth's claims when given, for the rest of the transaction. */
async function become(user: string | null, company: string | null, role = 'app_user') {
  await c.query('RESET ROLE');
  await c.query("SELECT set_config('request.jwt.claims', $1, true), set_config('app.current_company_id', $2, true)",
    [user ? JSON.stringify({ sub: user, role: 'authenticated' }) : '', company ?? '']);
  await c.query(`SET LOCAL ROLE ${role}`);
}
/** Rows of the two tenants the current role sees, per table. */
async function counts(tenants: Tenant[] = [A, B]) {
  const out: Record<string, number> = {};
  for (const ch of CHILDREN) {
    const r = await c.query(`SELECT count(*)::int AS n FROM ${ch.table} WHERE ${ch.fk} = ANY($1)`, [tenants.map((t) => t.parent[ch.parent])]);
    out[ch.table] = r.rows[0].n;
  }
  return out;
}
/** 'ok', or the SQLSTATE, of one statement; the transaction survives either. */
async function outcome(run: () => Promise<{ rowCount: number | null }>): Promise<string> {
  await c.query('SAVEPOINT s');
  try {
    const r = await run();
    return r.rowCount === 0 ? 'no rows' : 'ok';
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  } finally {
    await c.query('ROLLBACK TO SAVEPOINT s');
  }
}
async function outcomes(run: (ch: (typeof CHILDREN)[number]) => Promise<{ rowCount: number | null }>) {
  const out: Record<string, string> = {};
  for (const ch of CHILDREN) out[ch.table] = await outcome(() => run(ch));
  return out;
}
const everywhere = (v: string) => Object.fromEntries(TABLES.map((t) => [t, v]));

describe('1069: reads', () => {
  it('a session with no claims and no company sees no row in any of the 28 tables but the shared curves\' points', async () => {
    expect(TABLES).toHaveLength(28);
    const shared = (await c.query(`SELECT p.id FROM loan_rate_points p JOIN loan_rate_curves r ON r.id = p.curve_id
      WHERE r.is_system AND r.company_id IS NULL ORDER BY p.id`)).rows;
    expect(shared.length).toBeGreaterThan(0);
    await become(null, null);
    expect(await counts()).toEqual(all(0));
    for (const t of TABLES.filter((name) => name !== 'loan_rate_points')) {
      expect((await c.query(`SELECT count(*)::int AS n FROM ${t}`)).rows[0].n, t).toBe(0);
    }
    expect((await c.query('SELECT id FROM loan_rate_points ORDER BY id')).rows).toEqual(shared);
  });

  it('each tenant sees its own rows and none of the other\'s', async () => {
    await become(A.user, A.company);
    expect(await counts()).toEqual(all(2));
    expect(await counts([B])).toEqual(all(0));
    await become(B.user, B.company);
    expect(await counts()).toEqual(all(3));
    expect(await counts([A])).toEqual(all(0));
  });

  it('naming B as the active company does not show B\'s rows to A\'s user', async () => {
    await become(A.user, B.company);
    expect(await counts([B])).toEqual(all(0));
  });

  it('the service pool, which does not bypass RLS, still sees and writes every row', async () => {
    await become(null, null, 'app_service');
    expect(await counts()).toEqual(all(5));
    expect(await outcomes((ch) => insert(c, ch.table, childRow(ch, B.parent[ch.parent]!, 4)))).toEqual(everywhere('ok'));
  });
});

describe('1069: writes', () => {
  it('A can insert onto its own parent, and is refused on B\'s', async () => {
    await become(A.user, A.company);
    expect(await outcomes((ch) => insert(c, ch.table, childRow(ch, A.parent[ch.parent]!, 4)))).toEqual(everywhere('ok'));
    expect(await outcomes((ch) => insert(c, ch.table, childRow(ch, B.parent[ch.parent]!, 4)))).toEqual(everywhere('42501'));
  });

  it('a forged active company does not let A\'s user insert onto B\'s parent', async () => {
    await become(A.user, B.company);
    expect(await outcomes((ch) => insert(c, ch.table, childRow(ch, B.parent[ch.parent]!, 4)))).toEqual(everywhere('42501'));
  });

  it('A cannot move its rows onto B\'s parent, nor update or delete B\'s rows', async () => {
    await become(A.user, A.company);
    const move = (ch: (typeof CHILDREN)[number], from: Tenant, to: Tenant) =>
      c.query(`UPDATE ${ch.table} SET ${ch.fk} = $2 WHERE ${ch.fk} = $1`, [from.parent[ch.parent], to.parent[ch.parent]]);
    expect(await outcomes((ch) => move(ch, A, B))).toEqual(everywhere('42501'));
    expect(await outcomes((ch) => move(ch, B, A))).toEqual(everywhere('no rows'));
    expect(await outcomes((ch) => c.query(`DELETE FROM ${ch.table} WHERE ${ch.fk} = $1`, [B.parent[ch.parent]]))).toEqual(everywhere('no rows'));
    expect(await outcomes((ch) => c.query(`DELETE FROM ${ch.table} WHERE ${ch.fk} = $1`, [A.parent[ch.parent]]))).toEqual(everywhere('ok'));
  });

  it('a member of both reads both, and inserts only for the active company', async () => {
    await insert(c, 'company_users', { company_id: B.company, user_id: A.user, role: 'admin' });
    await become(A.user, A.company);
    expect(await counts()).toEqual(all(5));
    expect(await outcomes((ch) => insert(c, ch.table, childRow(ch, B.parent[ch.parent]!, 4)))).toEqual(everywhere('42501'));
  });

  it('a member of both changes, moves and deletes only the active company\'s rows', async () => {
    await insert(c, 'company_users', { company_id: B.company, user_id: A.user, role: 'admin' });
    const set = (ch: (typeof CHILDREN)[number], from: Tenant, to: Tenant) =>
      c.query(`UPDATE ${ch.table} SET ${ch.fk} = $2 WHERE ${ch.fk} = $1`, [from.parent[ch.parent], to.parent[ch.parent]]);
    const del = (ch: (typeof CHILDREN)[number], t: Tenant) =>
      c.query(`DELETE FROM ${ch.table} WHERE ${ch.fk} = $1`, [t.parent[ch.parent]]);
    for (const [active, other] of [[A, B], [B, A]] as const) {
      await become(A.user, active.company);
      expect(await outcomes((ch) => set(ch, active, active))).toEqual(everywhere('ok'));
      expect(await outcomes((ch) => set(ch, other, other))).toEqual(everywhere('no rows'));
      expect(await outcomes((ch) => set(ch, other, active))).toEqual(everywhere('no rows'));
      expect(await outcomes((ch) => set(ch, active, other))).toEqual(everywhere('42501'));
      expect(await outcomes((ch) => del(ch, active))).toEqual(everywhere('ok'));
      expect(await outcomes((ch) => del(ch, other))).toEqual(everywhere('no rows'));
    }
    // With no WHERE the select policy is not consulted: the delete policy alone has to keep B's rows.
    await become(A.user, A.company);
    for (const t of TABLES) await c.query(`DELETE FROM ${t}`);
    expect(await counts([A])).toEqual(all(0));
    expect(await counts([B])).toEqual(all(3));
  });
});

describe('1069: parents without a company', () => {
  const orphans = CHILDREN.filter((ch) => [...COMPANYLESS_PARENTS, 'procurement_documents'].includes(ch.parent));
  let none: Tenant['parent'];
  beforeEach(async () => {
    none = await seedCompanyless(c);
    for (const ch of orphans) await insert(c, ch.table, childRow(ch, none[ch.parent]!, 1));
  });
  const on = (ch: Child) => none[ch.parent]!;
  /** What the current role can do to the company-less parents' rows, per table: rows read, then each write's outcome. */
  async function access() {
    const out: Record<string, Array<number | string>> = {};
    for (const ch of orphans) {
      const read = await c.query(`SELECT 1 FROM ${ch.table} WHERE ${ch.fk} = $1`, [on(ch)]);
      out[ch.table] = [read.rowCount ?? -1,
        await outcome(() => insert(c, ch.table, childRow(ch, on(ch), 2))),
        await outcome(() => c.query(`UPDATE ${ch.table} SET ${ch.fk} = ${ch.fk} WHERE ${ch.fk} = $1`, [on(ch)])),
        await outcome(() => c.query(`DELETE FROM ${ch.table} WHERE ${ch.fk} = $1`, [on(ch)]))];
    }
    return out;
  }
  const each = (v: Array<number | string>) => Object.fromEntries(orphans.map((ch) => [ch.table, v]));

  it('the parents that allow a NULL company_id are exactly the ones covered here', async () => {
    const r = await c.query(`SELECT table_name FROM information_schema.columns WHERE table_schema = 'public'
      AND column_name = 'company_id' AND is_nullable = 'YES' AND table_name = ANY($1) ORDER BY 1`, [CHILDREN.map((ch) => ch.parent)]);
    expect(r.rows.map((x) => x.table_name)).toEqual(COMPANYLESS_PARENTS);
    expect(orphans.map((ch) => ch.table)).toEqual(['analytics_events', 'analytics_sessions', 'asset_depreciation_schedule', 'asset_disposals',
      'bank_feed_sync_log', 'document_links', 'loan_rate_points', 'po_items', 'project_expenses', 'project_tasks']);
  });

  it('the service pool reads and writes their rows: platform analytics, system curve points and the rest', async () => {
    await become(null, null, 'app_service');
    expect(await access()).toEqual(each([1, 'ok', 'ok', 'ok']));
  });

  it('no app_user session reads or writes them, except to read a system curve\'s points', async () => {
    for (const [user, company] of [[A.user, A.company], [A.user, null], [null, null]] as const) {
      await become(user, company);
      expect(await access()).toEqual({ ...each([0, '42501', 'no rows', 'no rows']), loan_rate_points: [1, '42501', 'no rows', 'no rows'] });
    }
    await become(A.user, A.company);
    for (const ch of orphans) {
      expect(await outcome(() => c.query(`UPDATE ${ch.table} SET ${ch.fk} = $2 WHERE ${ch.fk} = $1`, [A.parent[ch.parent], on(ch)])), ch.table).toBe('42501');
    }
  });
});

describe('1069: the tables with their own rule', () => {
  it('a system curve\'s points are readable by every company and writable by none', async () => {
    await become(A.user, A.company);
    const points = () => c.query('SELECT rate FROM loan_rate_points WHERE curve_id = $1', [systemCurve]);
    expect((await points()).rowCount).toBe(1);
    expect(await outcome(() => insert(c, 'loan_rate_points', { curve_id: systemCurve, effective_date: '2026-01-02', rate: 0.2 }))).toBe('42501');
    expect(await outcome(() => c.query('UPDATE loan_rate_points SET rate = 9 WHERE curve_id = $1', [systemCurve]))).toBe('no rows');
    expect(await outcome(() => c.query('DELETE FROM loan_rate_points WHERE curve_id = $1', [systemCurve]))).toBe('no rows');
  });

  it('a document link follows its document, whatever the document is filed on', async () => {
    const filedOn: Array<[string, string]> = [
      ['supplier_invoice', 'supplier_invoices'], ['customer_invoice', 'customer_invoices'], ['supplier_payment', 'supplier_payments'],
      ['customer_payment', 'customer_payments'], ['credit_note', 'credit_notes'], ['purchase_order', 'purchase_orders'],
      ['goods_received', 'goods_received_notes'], ['goods_receipt_note', 'goods_received_notes'],
    ];
    for (const [type, table] of filedOn) {
      await c.query('RESET ROLE');
      const own = await seedDocument(c, type, A.parent[table]!);
      const other = await seedDocument(c, type, B.parent[table]!);
      await become(A.user, A.company);
      const link = (doc: string) => outcome(() => c.query(
        `INSERT INTO document_links (document_id, linked_entity_type, linked_entity_id) VALUES ($1, 'purchase_order', $2) RETURNING id`,
        [doc, A.parent.purchase_orders]));
      expect([type, await link(own), await link(other)]).toEqual([type, 'ok', '42501']);

      // A member of both, with A active, reads both links and deletes only A's.
      await c.query('RESET ROLE');
      if (type === 'supplier_invoice') await insert(c, 'company_users', { company_id: B.company, user_id: A.user, role: 'admin' });
      for (const doc of [own, other]) await insert(c, 'document_links', { document_id: doc, linked_entity_type: 'purchase_order', linked_entity_id: doc });
      await become(A.user, A.company);
      expect((await c.query('SELECT 1 FROM document_links WHERE document_id = ANY($1)', [[own, other]])).rowCount, type).toBe(2);
      const unlink = (doc: string) => outcome(() => c.query('DELETE FROM document_links WHERE document_id = $1', [doc]));
      expect([type, await unlink(own), await unlink(other)]).toEqual([type, 'ok', 'no rows']);
    }
  });
});

describe('1069: cost', () => {
  it('every live table has an index led by the column its policy probes the parent with', async () => {
    // supplier_purchase_order_items is retired (1022) and nothing writes it. A database may or may not have 311's index on it.
    const live = CHILDREN.filter((ch) => ch.table !== 'supplier_purchase_order_items');
    expect(live).toHaveLength(CHILDREN.length - 1);
    expect(await withoutParentKeyIndex(c, live)).toEqual([]);
  });
});

describe('1069: applying again and rolling back', () => {
  it('a second run changes no policy', async () => {
    const policies = async () => (await c.query('SELECT * FROM pg_policies ORDER BY tablename, policyname')).rows;
    await c.query("SET LOCAL session_replication_role = 'origin'");
    const before = await policies();
    await c.query(readFileSync(MIGRATION, 'utf8'));
    expect(await policies()).toEqual(before);
  });

  it('the rollback restores the open tables, and only those', async () => {
    const secured = async () => (await c.query(`SELECT relname FROM pg_class
      WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' AND (relrowsecurity OR relforcerowsecurity) ORDER BY 1`)).rows
      .map((r) => r.relname as string);
    const before = await secured();
    await c.query("SET LOCAL session_replication_role = 'origin'");
    // The rollback drops only the indexes 1069 built: one that was there before it has no such comment and stays.
    const indexes = async () => (await c.query(`SELECT name, to_regclass('public.' || name) IS NOT NULL AS present,
        obj_description(to_regclass('public.' || name), 'pg_class') IS NOT DISTINCT FROM 'built by migration 1069' AS ours
      FROM unnest(ARRAY['idx_customer_invoice_items_invoice', 'idx_customer_quote_lines_quote',
                        'idx_customer_sales_order_items_order']) AS name ORDER BY 1`)).rows;
    const built = await indexes();
    await c.query(readFileSync(ROLLBACK, 'utf8'));
    expect((await indexes()).map((i) => [i.name, i.present])).toEqual(built.map((i) => [i.name, i.present && !i.ours]));
    expect(before.filter((t) => !TABLES.includes(t))).toEqual(await secured());
    expect((await c.query('SELECT 1 FROM pg_policies WHERE tablename = ANY($1)', [TABLES])).rowCount).toBe(0);
    expect((await c.query('SELECT * FROM public.app_service_policy_drift()')).rows).toEqual([]);
    expect((await c.query("SELECT to_regprocedure('public.loan_system_rate_curve_ids()') AS fn")).rows).toEqual([{ fn: null }]);
    await become(null, null);
    expect(await counts()).toEqual(all(5));
  });

  it('the rollback leaves row security on for a table with a policy that predates 1069', async () => {
    await c.query("SET LOCAL session_replication_role = 'origin'");
    await c.query(readFileSync(ROLLBACK, 'utf8'));
    await c.query(`CREATE ROLE zz_1069_reader NOLOGIN;
      ALTER TABLE public.customer_invoice_items ENABLE ROW LEVEL SECURITY;
      CREATE POLICY zz_earlier ON public.customer_invoice_items FOR SELECT TO zz_1069_reader USING (true)`);
    await c.query(readFileSync(MIGRATION, 'utf8'));
    await c.query(readFileSync(ROLLBACK, 'utf8'));
    expect((await c.query('SELECT tablename, policyname FROM pg_policies WHERE tablename = ANY($1)', [TABLES])).rows)
      .toEqual([{ tablename: 'customer_invoice_items', policyname: 'zz_earlier' }]);
    const flags = (await c.query(`SELECT relname, relrowsecurity AS on, relforcerowsecurity AS forced FROM pg_class
      WHERE relnamespace = 'public'::regnamespace AND relname = ANY($1)`, [TABLES])).rows;
    expect(flags).toHaveLength(28);
    expect(flags.filter((f) => f.on || f.forced).map((f) => [f.relname, f.on])).toEqual([['customer_invoice_items', true]]);
    expect((await c.query('SELECT * FROM public.app_service_policy_drift()')).rows).toEqual([]);
  });
});
