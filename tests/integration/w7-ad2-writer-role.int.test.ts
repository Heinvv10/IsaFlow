/**
 * Wave 7 AD2 (#1993): the test-only header writer role (helpers/headerWriterRole.ts) removes only what it made, and
 * connects only to a disposable database. Disposable fixture (rig -> assertDisposable).
 *
 *  - r3 04: a role a killed file left in the other fixture database does not break this file's cleanup;
 *  - r4 04: a later file drops such a leftover, unless it holds grants in the other database;
 *  - a role with a name the helper does not generate is left alone;
 *  - neither of the helper's hooks connects unless DATABASE_URL names a disposable database.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import { log } from '@/lib/logger';
import { rig } from './brkr.helpers';
import { cleanup, type R } from './payroll-bank-file.helpers';
import { HEADER_WRITER, dropHeaderWriter, dropLeftoverHeaderWriters, useHeaderWriter, withSuperuser } from './helpers/headerWriterRole';

let a: R;

beforeAll(async () => {
  a = await rig('w7-ad2-wr');
  await a.setup();
}, 240_000);
afterAll(async () => { if (a) await cleanup(a); }, 120_000);

type Db = Pick<pg.ClientBase, 'query'>;
type Made = Array<[Db, string]>;
/** CREATE ROLE, recorded only once it succeeded, so dropMade() removes nothing this run did not create. */
async function createRole(made: Made, db: Db, role: string, options = 'NOLOGIN'): Promise<void> {
  await db.query(`CREATE ROLE ${role} ${options}`);
  made.push([db, role]);
}
/** Drops each recorded role, with its grants in the database it was created from, unless the test already did. */
async function dropMade(made: Made): Promise<void> {
  for (const [db, role] of made) {
    await db.query(`DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = '${role}') THEN
      DROP OWNED BY ${role}; DROP ROLE ${role}; END IF; END $$`);
  }
}

describe('r3 04: a writer role a killed file left in the other fixture database does not break this file\'s cleanup', () => {
  it('the leftover (old fixed name, grant in the other database) and this file\'s own role are distinct; ours drops', async () => {
    const LEFTOVER = 'w7_ad2_header_writer';
    expect(HEADER_WRITER).toMatch(/^w7_ad2_header_writer_[0-9a-f]{8}$/);
    const here = new URL(process.env.DATABASE_URL!);
    const other = new URL(here.href);
    other.pathname = here.pathname === '/isaflow_test' ? '/isaflow_schema_fixture' : '/isaflow_test';
    const o = new pg.Client({ connectionString: other.href });
    await o.connect();
    const made: Made = [];
    try {
      await createRole(made, o, LEFTOVER, 'NOLOGIN IN ROLE app_user');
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
      await dropMade(made);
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
    const made: Made = [];
    try {
      await createRole(made, c, HERE_ONLY, 'NOLOGIN NOSUPERUSER NOBYPASSRLS INHERIT IN ROLE app_user');
      await c.query(`GRANT UPDATE, DELETE ON public.payroll_run_headers TO ${HERE_ONLY}`);
      await createRole(made, o, THERE, 'NOLOGIN IN ROLE app_user');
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
      await dropMade(made);
      c.release();
      await o.end();
    }
  }, 120_000);

  it('leaves a role whose name this helper does not generate', async () => {
    const OTHERS = ['w7_ad2_header_writer_keepme', 'w7_ad2_header_writer_0123456789'];
    const c = await a.pool.connect();
    const made: Made = [];
    try {
      for (const r of OTHERS) await createRole(made, c, r);
      await dropLeftoverHeaderWriters(c);
      const roles = (await c.query('SELECT rolname FROM pg_roles WHERE rolname = ANY($1) ORDER BY 1', [OTHERS])).rows;
      expect(roles.map((r) => r.rolname)).toEqual([...OTHERS].sort());
    } finally {
      await dropMade(made);
      c.release();
    }
  }, 120_000);

  it('cleanup leaves a role that was there before: a failed CREATE ROLE is not recorded', async () => {
    const PRIOR = `w7_ad2_prior_${HEADER_WRITER.slice(-8)}`;
    const c = await a.pool.connect();
    const before: Made = [];
    const made: Made = [];
    try {
      await createRole(before, c, PRIOR);
      await expect(createRole(made, c, PRIOR)).rejects.toMatchObject({ code: '42710' });
      await dropMade(made);
      expect((await c.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [PRIOR])).rowCount).toBe(1);
    } finally {
      await dropMade(before);
      c.release();
    }
  }, 120_000);

  it('neither hook connects to a database that is not disposable', async () => {
    const connect = vi.spyOn(pg.Client.prototype, 'connect').mockImplementation((async () => undefined) as never);
    const work = vi.fn(async () => undefined);
    try {
      for (const url of [
        'postgresql://localhost:5432/isaflow_dev',
        'postgresql://db.example.test:5432/isaflow_test',
        'postgresql://localhost:5432/isaflow_test?host=db.example.test', // pg lets the query override the host
        'postgresql://localhost/isaflow_test', // no port: pg takes PGPORT
        'postgresql://localhost:7772/isaflow_test', // the shared server's port
        '',
      ]) {
        vi.stubEnv('DATABASE_URL', url);
        await expect(withSuperuser(work), url).rejects.toThrow(/^DATABASE_URL /);
      }
      expect(connect).not.toHaveBeenCalled();
      expect(work).not.toHaveBeenCalled();
    } finally {
      connect.mockRestore();
      vi.unstubAllEnvs();
    }
  });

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
