/**
 * 1065 (wave 7 AAb) made a case-twin membership impossible: company_users has a unique index on
 * (company_id, lower(user_id)). A suite that tests a defence BEHIND that index (RA009, counting owners or approvers by
 * person) has to plant the twin the index refuses, so it suspends the index for its own run and restores it after its
 * cleanup. The restore recreates the index exactly as 1065 does and fails loudly if a twin row was left behind.
 */
import type { Pool } from 'pg';

export const CASE_TWIN_INDEX = 'company_users_company_id_lower_user_id_key';

/** Drops the index; returns the restore to call last in afterAll (after the suite's own cleanup). */
export async function suspendCaseTwinIndex(pool: Pick<Pool, 'query'>): Promise<() => Promise<void>> {
  await pool.query(`DROP INDEX IF EXISTS public.${CASE_TWIN_INDEX}`);
  return async () => {
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS ${CASE_TWIN_INDEX} ON public.company_users (company_id, pg_catalog.lower(user_id))`);
  };
}
