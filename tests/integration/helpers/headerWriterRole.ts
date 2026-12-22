/**
 * Wave 7 AD2 (migration 1066): app_user holds UPDATE on four payroll_run_headers columns only and no DELETE, so a direct
 * write of any other column as app_user is refused with 42501 before any trigger runs. The header triggers (999n, 999x,
 * 1053, 1054) still bind every writer that does hold those privileges and is not a trusted restore identity
 * (platform_admin today). Suites that prove a trigger refuses a write "below the service" run that write as
 * HEADER_WRITER: app_user's own rights and policies (a member of app_user, INHERIT) plus table-level UPDATE and DELETE.
 * It is not superuser, not migration_admin and not the table owner, so payroll_run_trusted_restore says no.
 *
 * Call useHeaderWriter(client) inside the caller's transaction, in place of SET LOCAL ROLE app_user, on a connection
 * that logs in as the fixture's superuser (any role already SET in the transaction is reset first, so the CREATE ROLE
 * and GRANT never run as app_user). Each call creates or grants whatever the database lacks at that moment and depends
 * on no earlier suite. A concurrent creator (the cluster's other database) is tolerated.
 *
 * THE ROLE NEVER OUTLIVES THE TEST FILE, AND EACH FILE HAS ITS OWN. A caller that COMMITs leaves the role and its grant behind, and as a member of
 * app_user it would then show up in every later suite's role / grantee census on that shard (r035-n1b-rules-catalog went
 * red on GitHub for exactly this). So importing this module registers an afterAll that drops the role (DROP OWNED BY
 * first: its grant) when the importing file ends, whatever its callers did. Vitest runs after-hooks in reverse order of
 * registration, so it runs after the file's own afterAll hooks (which end its pools).
 *
 * A FILE KILLED BEFORE ITS afterAll still leaves its role (breaker #1993 round 4, repro 04_killed_file_leftover), and no
 * later file drops another file's random name. So importing this module also registers a beforeAll that drops every
 * other role with a name this module generates (w7_ad2_header_writer_<8 hex>) and grants only in this database
 * (dropLeftoverHeaderWriters). Neither hook connects unless DATABASE_URL names a disposable database. A role that still
 * holds grants in the cluster's other fixture database may belong to a file running there right now: its DROP ROLE fails
 * with dependent_objects_still_exist (2BP01), the per-role transaction rolls back, and it is logged and left alone.
 */
import { randomBytes } from 'node:crypto';
import pg, { type ClientBase } from 'pg';
import { afterAll, beforeAll } from 'vitest';
import { log } from '@/lib/logger';
import { isDisposableDb } from '../../helpers/assertDisposableDb';

/**
 * Unique per test file (vitest evaluates this module once per file): a role a killed earlier file left behind, with
 * grants in this or the cluster's other fixture database (DROP OWNED is per database), never collides with this
 * file's own, so this file's cleanup cannot fail on it (breaker #1993 round 3, repro 04).
 */
export const HEADER_WRITER = `w7_ad2_header_writer_${randomBytes(4).toString('hex')}`;

/** RESET ROLE, create HEADER_WRITER if needed, grant it UPDATE and DELETE on the headers, then SET LOCAL ROLE to it. */
export async function useHeaderWriter(c: Pick<ClientBase, 'query'>): Promise<void> {
  await c.query('RESET ROLE');
  await c.query(`DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = '${HEADER_WRITER}') THEN
        BEGIN
          CREATE ROLE ${HEADER_WRITER} NOLOGIN NOSUPERUSER NOBYPASSRLS INHERIT IN ROLE app_user;
        EXCEPTION WHEN duplicate_object OR unique_violation THEN
          RAISE NOTICE '${HEADER_WRITER} was created by a concurrent session';
        END;
      END IF;
    END $$`);
  await c.query(`GRANT UPDATE, DELETE ON public.payroll_run_headers TO ${HEADER_WRITER}`);
  await c.query(`SET LOCAL ROLE ${HEADER_WRITER}`);
}

/** Drops HEADER_WRITER and everything granted to it in this database, if it exists. */
export async function dropHeaderWriter(c: Pick<ClientBase, 'query'>): Promise<void> {
  await c.query(`DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = '${HEADER_WRITER}') THEN
        DROP OWNED BY ${HEADER_WRITER};
        DROP ROLE ${HEADER_WRITER};
      END IF;
    END $$`);
}

/**
 * Drops every w7_ad2_header_writer_<8 hex> role but this file's own whose grants are all in this database: DROP OWNED BY, then
 * DROP ROLE, in one transaction per role. On 2BP01 (grants left in the other database) that transaction rolls back and
 * the role is kept and logged; any other error is re-thrown. Runs as the fixture's superuser.
 */
export async function dropLeftoverHeaderWriters(
  c: Pick<ClientBase, 'query'>,
): Promise<{ dropped: string[]; kept: string[] }> {
  const { rows } = await c.query<{ rolname: string }>(
    String.raw`SELECT rolname FROM pg_catalog.pg_roles
      WHERE rolname ~ '^w7_ad2_header_writer_[0-9a-f]{8}$' AND rolname <> $1 ORDER BY rolname`,
    [HEADER_WRITER],
  );
  const dropped: string[] = [];
  const kept: string[] = [];
  for (const { rolname } of rows) {
    const id = `"${rolname.replace(/"/g, '""')}"`;
    await c.query('BEGIN');
    try {
      await c.query(`DROP OWNED BY ${id}`);
      await c.query(`DROP ROLE ${id}`);
      await c.query('COMMIT');
      dropped.push(rolname);
    } catch (e) {
      await c.query('ROLLBACK');
      if ((e as { code?: string }).code !== '2BP01') throw e;
      log.warn('headerWriterRole: kept a writer role that still holds grants in the other fixture database', {
        role: rolname,
        error: (e as Error).message,
      });
      kept.push(rolname);
    }
  }
  return { dropped, kept };
}

export async function withSuperuser(fn: (c: pg.Client) => Promise<unknown>): Promise<void> {
  // Before connecting: these hooks run ahead of any rig()'s own check. An unset URL is refused too (pg would fall back
  // to the PG* variables).
  if (!isDisposableDb()) {
    throw new Error('Refusing to run: DATABASE_URL is not a disposable database on this machine (headerWriterRole).');
  }
  const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  try {
    await fn(c);
  } finally {
    await c.end();
  }
}

beforeAll(() => withSuperuser(dropLeftoverHeaderWriters), 60_000);

afterAll(() => withSuperuser(dropHeaderWriter), 60_000);
