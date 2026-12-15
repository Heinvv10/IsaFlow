/**
 * Wave 7 AD2 (migration 1066): app_user no longer holds UPDATE on payroll_run_headers.status / approval_history or
 * DELETE on the table, so a direct write as app_user is refused with 42501 before any trigger runs. The header triggers
 * (999n, 999x, 1053, 1054) still bind every writer that does hold those privileges and is not a trusted restore identity
 * (platform_admin today). Suites that prove a trigger refuses a write "below the service" run that write as
 * HEADER_WRITER: app_user's own rights and policies (a member of app_user, INHERIT) plus exactly what 1066 took away.
 * It is not superuser, not migration_admin and not the table owner, so payroll_run_trusted_restore says no.
 *
 * Call useHeaderWriter(client) inside the caller's transaction, in place of SET LOCAL ROLE app_user, on a connection
 * that logs in as the fixture's superuser (any role already SET in the transaction is reset first, so the CREATE ROLE
 * and GRANT never run as app_user). The role and its grant persist exactly as that transaction does: committed with it,
 * gone with its ROLLBACK, so each call creates or grants whatever the database lacks at that moment and depends on no
 * earlier suite. A concurrent creator (the cluster's other database) is tolerated.
 */
import type { ClientBase } from 'pg';

export const HEADER_WRITER = 'w7_ad2_header_writer';

/** RESET ROLE, create HEADER_WRITER if needed, grant it what 1066 revoked from app_user, then SET LOCAL ROLE to it. */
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
