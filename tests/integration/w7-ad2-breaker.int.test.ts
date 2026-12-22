/**
 * Wave 7 AD2 security breaker (#1993; migration 1066). Disposable fixture (rig -> assertDisposable).
 *
 *  - M: on an APPROVED run, app_user cannot rewrite who prepared or approved it, the approved plan or revision, or any
 *    other column outside the four the application writes (repro 03): 42501, nothing written;
 *  - L1: app_user cannot INSERT a run in any state but draft (repro 01, A9); a trusted restore (the fixture's
 *    superuser) still can;
 *  - round 2 L1: an INSERT names only the signed-in user as created_by and carries no preparer or approval record
 *    (repro r2/06);
 *  - L2: 1066's documented rollback, run in a transaction that is rolled back, gives app_user UPDATE and DELETE again
 *    and leaves app_service_policy_drift() empty (repro 04).
 */
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { log } from '@/lib/logger';
import { rig } from './brkr.helpers';
import { approvedRun, cleanup, type R } from './payroll-bank-file.helpers';
import { asApp, refused } from './w7-ad1.helpers';
import { HEADER_WRITER, dropHeaderWriter, dropLeftoverHeaderWriters, useHeaderWriter } from './helpers/headerWriterRole';
import pg from 'pg';

let a: R;

beforeAll(async () => {
  a = await rig('w7-ad2-brk');
  await a.setup();
  await a.employee(25000);
}, 240_000);
afterAll(async () => { if (a) await cleanup(a); }, 120_000);

describe('M: the grant is minimal', () => {
  it('an approved run: every column outside the four is refused as app_user (42501), alone or beside an allowed one', async () => {
    const id = await approvedRun(a, 3);
    const at = [id, a.company];
    for (const set of [
      'approved_by = gen_random_uuid()::text', "approved_plan_hash = 'forged'", 'approval_revision = gen_random_uuid()',
      'prepared_by = gen_random_uuid()::text', 'lines_confirmed_at = now()', "cancelled_by = 'someone'", "notes = 'rewritten'",
      'id = gen_random_uuid()', 'approved_at = now()', "paid_reference = 'x'", 'total_net = 0',
      "approval_plan_hash = 'h', approved_by = gen_random_uuid()::text",
    ]) {
      await refused(a, id, `UPDATE payroll_run_headers SET ${set} WHERE id = $1 AND company_id = $2`, at, '42501');
    }
  }, 300_000);

  it('INSERT ... ON CONFLICT DO UPDATE of a column outside the four: 42501', async () => {
    const id = await approvedRun(a, 4);
    await refused(a, id, `INSERT INTO payroll_run_headers (id, company_id, period_month, period_year) VALUES ($1, $2, 4, 2026)
      ON CONFLICT (id) DO UPDATE SET approved_by = 'forged'`, [id, a.company], '42501');
  }, 300_000);
});

describe('L1: a new run starts as a draft', () => {
  const insert = (status: string, month: number) => asApp(a, (c) => c.query(
    `INSERT INTO payroll_run_headers (company_id, period_month, period_year, status) VALUES ($1, $2, 2025, $3) RETURNING status`,
    [a.company, month, status])).then((r) => r.rows[0]?.status, (e: { code?: string; message?: string }) => `${e.code}: ${e.message}`);

  it('as app_user: draft inserts; calculated and cancelled are refused; approved and paid keep 999x\'s refusal', async () => {
    expect(await insert('draft', 1)).toBe('draft');
    expect(await insert('calculated', 2)).toBe('23514: payroll_run_headers: a new pay run starts as a draft');
    expect(await insert('cancelled', 3)).toBe('23514: payroll_run_headers: a new pay run starts as a draft');
    for (const s of ['approved', 'paid']) {
      expect(await insert(s, 4)).toBe('23514: payroll_run_headers: a new pay run starts without an approval history and is not final');
    }
    const counts = (await a.pool.query(
      'SELECT status, count(*)::int AS n FROM payroll_run_headers WHERE company_id = $1 AND period_year = 2025 GROUP BY 1', [a.company])).rows;
    expect(counts).toEqual([{ status: 'draft', n: 1 }]);
  }, 240_000);

  it('a trusted restore (the superuser the fixtures seed with) still inserts a calculated run', async () => {
    const got = await a.pool.query(
      `INSERT INTO payroll_run_headers (company_id, period_month, period_year, status) VALUES ($1, 5, 2025, 'calculated') RETURNING status`,
      [a.company]);
    expect(got.rows[0].status).toBe('calculated');
  });
});

describe('round 2 L1: a new run is created in the signed-in user\'s name, with no preparer or approval record', () => {
  const insert = (extra: Record<string, unknown>, month: number) => asApp(a, (c) => {
    const cols = Object.keys(extra);
    return c.query(`INSERT INTO payroll_run_headers (company_id, period_month, period_year${cols.map((k) => `, ${k}`).join('')})
      VALUES ($1, $2, 2024${cols.map((_, i) => `, $${i + 3}`).join('')}) RETURNING created_by`, [a.company, month, ...Object.values(extra)]);
  }).then((r) => r.rows[0]?.created_by ?? 'NULL', (e: { code?: string; message?: string }) => `${e.code}: ${e.message}`);
  const NAMED = '23514: payroll_run_headers: a new pay run is created in the name of the signed-in user only';
  const RECORD = '23514: payroll_run_headers: a new pay run carries no preparer, calculation or approval record';

  it('repro 06: another member as created_by is refused, so set_calculated can never take them as the preparer', async () => {
    expect(await insert({ created_by: a.approver }, 1)).toBe(NAMED);
    expect(await insert({ created_by: 'someone-else' }, 1)).toBe(NAMED);
    expect(await insert({ created_by: a.admin }, 1)).toBe(a.admin);
    expect(await insert({ created_by: a.admin.toUpperCase() }, 2)).toBe(a.admin.toUpperCase()); // compared as 1063 does: lower()
    expect(await insert({}, 3)).toBe('NULL');
    // No session user: a named creator never matches.
    const anon = await asApp(a, (c) => c.query(`INSERT INTO payroll_run_headers (company_id, period_month, period_year, created_by)
      VALUES ($1, 4, 2024, $2)`, [a.company, a.admin]), { user: null }).then(() => 'inserted', (e: { message?: string }) => e.message);
    expect(anon).not.toBe('inserted');
  }, 240_000);

  it('a preparer, any approval column or a calculation / confirmation / reopen stamp on a new run is refused (r3 V8)', async () => {
    for (const [col, v] of [['approved_by', a.approver], ['approved_at', new Date()], ['approved_plan_hash', 'forged'],
      ['approval_grandfathered_at', new Date()], ['prepared_by', a.admin], ['approval_revision', crypto.randomUUID()],
      ['calculated_at', new Date()], ['calculation_version', 99], ['lines_confirmed_at', new Date()], ['reopened_at', new Date()]] as const) {
      expect({ col, got: await insert({ created_by: a.admin, [col]: v }, 5) }).toEqual({ col, got: RECORD });
    }
    const n = (await a.pool.query('SELECT count(*)::int AS n FROM payroll_run_headers WHERE company_id = $1 AND period_year = 2024 AND period_month = 5', [a.company])).rows[0].n;
    expect(n).toBe(0);
  }, 240_000);
});

describe('1066 re-run: the Supabase API roles are revoked, any other role halts', () => {
  const MIGRATION = readFileSync('scripts/migrations/sql/1066_payroll_run_status_revoke_direct_writes.sql', 'utf8');
  /** `setup` then 1066 itself, in one transaction that is always rolled back; the error message or 'ok', and `after`. */
  const rerun = async (setup: string, after: string) => {
    const c = await a.pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(setup);
      const outcome = await c.query(MIGRATION).then(() => 'ok', (e: { message?: string }) => String(e.message));
      return { outcome, after: outcome === 'ok' ? (await c.query(after)).rows : [] };
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  };
  const privs = (role: string) => `SELECT has_table_privilege('${role}', 'public.payroll_run_headers',
      'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER') AS any_table,
    has_any_column_privilege('${role}', 'public.payroll_run_headers', 'SELECT, INSERT, UPDATE, REFERENCES') AS any_column`;
  const apiRole = (role: string) => `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN
    CREATE ROLE ${role} NOLOGIN NOINHERIT${role === 'service_role' ? ' BYPASSRLS' : ''}; END IF; END $$`;

  it('anon, authenticated and service_role granted ALL (Supabase\'s default) before 1066: every privilege revoked, no halt', async () => {
    for (const role of ['anon', 'authenticated', 'service_role']) {
      const got = await rerun(`${apiRole(role)};
        GRANT ALL ON public.payroll_run_headers TO ${role}; GRANT UPDATE (notes), SELECT (id) ON public.payroll_run_headers TO ${role}`,
      privs(role));
      expect({ role, ...got }).toEqual({ role, outcome: 'ok', after: [{ any_table: false, any_column: false }] });
    }
  }, 120_000);

  it('r3 03c: service_role neither inserts into another tenant nor attaches a trigger after 1066 (it could before)', async () => {
    const c = await a.pool.connect();
    const attempt = async (sql: string) => {
      await c.query('SAVEPOINT t');
      await c.query('SET LOCAL ROLE service_role');
      const r = await c.query(sql).then(() => 'ok', (e: { code?: string }) => String(e.code));
      await c.query(r === 'ok' ? 'RESET ROLE' : 'ROLLBACK TO SAVEPOINT t');
      if (r === 'ok') await c.query('ROLLBACK TO SAVEPOINT t');
      return r;
    };
    const victim = crypto.randomUUID(); // a tenant service_role is no member of (it bypasses RLS)
    const insert = `INSERT INTO public.payroll_run_headers (company_id, period_month, period_year) VALUES ('${victim}', 11, 2023)`;
    const trigger = `CREATE TRIGGER zz_w7_ad2_breaker BEFORE UPDATE ON public.payroll_run_headers
      FOR EACH ROW EXECUTE FUNCTION public.payroll_run_headers_no_truncate()`;
    try {
      await c.query('BEGIN');
      await c.query(`${apiRole('service_role')}; GRANT ALL ON public.payroll_run_headers TO service_role;
        GRANT USAGE ON SCHEMA auth, app TO service_role`);
      await c.query("INSERT INTO companies (id, name) VALUES ($1, 'W7 AD2 victim tenant')", [victim]);
      expect({ insert: await attempt(insert), trigger: await attempt(trigger) }).toEqual({ insert: 'ok', trigger: 'ok' });
      await c.query(MIGRATION);
      expect({ insert: await attempt(insert), trigger: await attempt(trigger) }).toEqual({ insert: '42501', trigger: '42501' });
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  }, 120_000);

  it('any other role holding TRIGGER, TRUNCATE or REFERENCES halts it', async () => {
    for (const [grant, role] of [['TRIGGER', 'w7_ad2_t1'], ['TRUNCATE', 'w7_ad2_t2'], ['REFERENCES (id)', 'w7_ad2_t3']]) {
      const got = await rerun(`CREATE ROLE ${role} NOLOGIN; GRANT ${grant} ON public.payroll_run_headers TO ${role}`, 'SELECT 1');
      expect(got.outcome).toBe(`1066: ${role} holds TRUNCATE, TRIGGER or REFERENCES on payroll_run_headers`);
    }
  }, 120_000);

  it('any other role with such a grant still halts the migration', async () => {
    const got = await rerun(`CREATE ROLE w7_ad2_future_pool NOLOGIN IN ROLE app_user;
      GRANT UPDATE (approved_by) ON public.payroll_run_headers TO w7_ad2_future_pool`, 'SELECT 1');
    expect(got.outcome).toBe('1066: w7_ad2_future_pool can still UPDATE payroll_run_headers.approved_by, which the application never writes directly');
  }, 120_000);
});

describe('L2: the documented rollback', () => {
  it('restores UPDATE and DELETE and app_service\'s DELETE policy; app_service_policy_drift() is empty before and after', async () => {
    const drift = 'SELECT why, what FROM public.app_service_policy_drift()';
    const policies = `SELECT polname FROM pg_policy WHERE polrelid = 'public.payroll_run_headers'::regclass AND polname LIKE 'app_service%' ORDER BY 1`;
    const c = await a.pool.connect();
    try {
      expect((await c.query(drift)).rows).toEqual([]);
      const before = (await c.query(policies)).rows.map((r) => String(r.polname));
      expect(before).not.toContain('app_service_delete');
      await c.query('BEGIN');
      await c.query('GRANT UPDATE, DELETE ON public.payroll_run_headers TO app_user');
      await c.query('SELECT public.app_service_sync_policies()');
      expect((await c.query(drift)).rows).toEqual([]);
      expect((await c.query(policies)).rows.map((r) => String(r.polname))).toContain('app_service_delete');
      const priv = (await c.query(`SELECT has_table_privilege('app_user', 'public.payroll_run_headers', 'UPDATE') AS u,
        has_table_privilege('app_user', 'public.payroll_run_headers', 'DELETE') AS d`)).rows[0];
      expect(priv).toEqual({ u: true, d: true });
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
    expect((await a.pool.query(drift)).rows).toEqual([]);
  });
});

describe('r3 04: a writer role a killed file left in the other fixture database does not break this file\'s cleanup', () => {
  it('the leftover (old fixed name, grant in the other database) and this file\'s own role are distinct; ours drops', async () => {
    const LEFTOVER = 'w7_ad2_header_writer';
    expect(HEADER_WRITER).toMatch(/^w7_ad2_header_writer_[0-9a-f]{8}$/);
    const here = new URL(process.env.DATABASE_URL!);
    const other = new URL(here.href);
    other.pathname = here.pathname === '/isaflow_test' ? '/isaflow_schema_fixture' : '/isaflow_test';
    const o = new pg.Client({ connectionString: other.href });
    await o.connect();
    try {
      await o.query(`CREATE ROLE ${LEFTOVER} NOLOGIN IN ROLE app_user`);
      await o.query(`GRANT UPDATE, DELETE ON public.payroll_run_headers TO ${LEFTOVER}`);
      const c = await a.pool.connect();
      try {
        await c.query('BEGIN');
        await useHeaderWriter(c);
        await c.query('COMMIT'); // as a committing suite does
        await dropHeaderWriter(c);
        const left = (await c.query('SELECT rolname FROM pg_roles WHERE rolname IN ($1, $2) ORDER BY 1', [HEADER_WRITER, LEFTOVER])).rows;
        expect(left).toEqual([{ rolname: LEFTOVER }]);
      } finally {
        c.release();
      }
    } finally {
      await o.query(`DROP OWNED BY ${LEFTOVER}`);
      await o.query(`DROP ROLE ${LEFTOVER}`);
      await o.end();
    }
  }, 120_000);
});

describe('r4 04: a killed file\'s writer role is dropped by the next file, unless it holds grants in the other database', () => {
  it('drops a leftover granted only here; keeps and logs one granted in the other database', async () => {
    const HERE_ONLY = 'w7_ad2_header_writer_deadbeef'; // repro r4/04_killed_file_leftover.sql
    const THERE = 'w7_ad2_header_writer_cafef00d';
    const other = new URL(process.env.DATABASE_URL!);
    other.pathname = other.pathname === '/isaflow_test' ? '/isaflow_schema_fixture' : '/isaflow_test';
    const o = new pg.Client({ connectionString: other.href });
    await o.connect();
    const c = await a.pool.connect();
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    try {
      await c.query(`CREATE ROLE ${HERE_ONLY} NOLOGIN NOSUPERUSER NOBYPASSRLS INHERIT IN ROLE app_user`);
      await c.query(`GRANT UPDATE, DELETE ON public.payroll_run_headers TO ${HERE_ONLY}`);
      await o.query(`CREATE ROLE ${THERE} NOLOGIN IN ROLE app_user`);
      await o.query(`GRANT UPDATE, DELETE ON public.payroll_run_headers TO ${THERE}`);
      const r = await dropLeftoverHeaderWriters(c);
      expect(r.dropped).toContain(HERE_ONLY);
      expect(r.kept).toContain(THERE);
      const roles = (await c.query('SELECT rolname FROM pg_roles WHERE rolname IN ($1, $2) ORDER BY 1', [HERE_ONLY, THERE])).rows;
      expect(roles).toEqual([{ rolname: THERE }]);
      const still = await o.query(`SELECT has_table_privilege($1, 'public.payroll_run_headers', 'DELETE') AS d`, [THERE]);
      expect(still.rows[0].d).toBe(true); // its grant in the other database is untouched
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('other fixture database'), expect.objectContaining({ role: THERE }));
    } finally {
      warn.mockRestore();
      await c.query(`DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${HERE_ONLY}') THEN
        DROP OWNED BY ${HERE_ONLY}; DROP ROLE ${HERE_ONLY}; END IF; END $$`);
      c.release();
      await o.query(`DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${THERE}') THEN
        DROP OWNED BY ${THERE}; DROP ROLE ${THERE}; END IF; END $$`);
      await o.end();
    }
  }, 120_000);

  it('re-throws any other error, after rolling the role\'s transaction back', async () => {
    const sent: string[] = [];
    const fake = {
      query: async (q: string) => {
        sent.push(q.split(' ')[0]);
        if (q.startsWith('SELECT')) return { rows: [{ rolname: 'w7_ad2_header_writer_0badc0de' }] };
        if (q.startsWith('DROP ROLE')) throw Object.assign(new Error('permission denied to drop role'), { code: '42501' });
        return { rows: [] };
      },
    };
    await expect(dropLeftoverHeaderWriters(fake as never)).rejects.toMatchObject({ code: '42501' });
    expect(sent).toEqual(['SELECT', 'BEGIN', 'DROP', 'DROP', 'ROLLBACK']);
  });
});
