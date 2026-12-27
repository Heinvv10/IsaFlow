/**
 * 1065 (wave 7 AAb) made a case-twin membership impossible: company_users has a unique index on
 * (company_id, lower(user_id)). A suite that tests a defence BEHIND that index (RA009, counting owners or approvers by
 * person) has to plant the twin the index refuses, so it suspends the index for its own run and restores it after its
 * cleanup. The restore recreates the index exactly as 1065 does and fails loudly if a twin row was left behind.
 */
import { afterAll, beforeAll } from 'vitest';
import { Pool } from 'pg';

export const CASE_TWIN_INDEX = 'company_users_company_id_lower_user_id_key';

/** Drops the index; returns the restore to call last in afterAll (after the suite's own cleanup). */
export async function suspendCaseTwinIndex(pool: Pick<Pool, 'query'>): Promise<() => Promise<void>> {
  await pool.query(`DROP INDEX IF EXISTS public.${CASE_TWIN_INDEX}`);
  return async () => {
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS ${CASE_TWIN_INDEX} ON public.company_users (company_id, pg_catalog.lower(user_id))`);
  };
}

/**
 * 1065 also made a user id with a capital impossible (CHECK users_id_lower_case). A suite that tests how the code folds
 * the case of an id written before it, or the case twins it ended, calls this once at the top, before its own hooks: the
 * CHECK is lifted first and restored last (afterAll hooks run in reverse), on a connection of its own. The restore
 * validates every row, so it fails loudly if one with a capital was left behind.
 */
export function allowCapitalUserIds(): void {
  const run = async (sql: string) => {
    const own = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
    try { await own.query(sql); } finally { await own.end(); }
  };
  beforeAll(() => run('ALTER TABLE public.users DROP CONSTRAINT IF EXISTS users_id_lower_case'));
  afterAll(() => run('ALTER TABLE public.users ADD CONSTRAINT users_id_lower_case CHECK (id::text = pg_catalog.lower(id::text))'));
}
