/**
 * The one way the app INSERTs into company_users (census: tests/unit/services/core/companyMembershipInsertCensus.test.ts).
 *
 * company_users is unique twice over the pair: company_users_company_id_user_id_key (company_id, user_id), the key
 * the writers' ON CONFLICT names, and, since migration 1065, MEMBERSHIP_CASE_KEY (company_id, lower(user_id)), which
 * refuses two memberships whose ids differ only in letter case. ON CONFLICT arbitrates only on the index it names.
 * When two transactions insert the same membership at the same instant and both pass that index's pre-check before
 * either entry lands, the second meets the first in MEMBERSHIP_CASE_KEY, which checks normally: it waits for the
 * first to commit and raises 23505 there, instead of what it would do a moment later (take its DO UPDATE / DO NOTHING
 * branch, or, a plain INSERT, raise 23505 on the arbiter key).
 *
 * insertCompanyMembership runs the caller's INSERT in a savepoint and, on a 23505 on exactly MEMBERSHIP_CASE_KEY,
 * rolls back to it and runs the INSERT once more. The competing row is committed by then, so the retry meets it on
 * the arbiter's pre-check and takes the caller's conflict branch, as an insert arriving a moment later would have:
 * the caller goes on as in that serial order. A plain INSERT without ON CONFLICT then raises 23505 on the arbiter
 * key, as it would serially. A second 23505 on MEMBERSHIP_CASE_KEY means a committed membership whose user id
 * differs only in case (what 1065 refuses on purpose), not a race, and is thrown. Every other error is thrown at once,
 * never retried.
 */
import { withSavepoint } from '@/lib/neon';
import { log } from '@/lib/logger';
import { messageOf, once } from '@/lib/thrownValue';

export const MEMBERSHIP_CASE_KEY = 'company_users_company_id_lower_user_id_key';
const SAVEPOINT = 'company_membership_insert';

/** A connection whose transaction the caller owns (a pool client, or provisionTenant's QueryRunner). */
export interface SavepointClient { query(text: string): Promise<unknown> }

/** A 23505 on MEMBERSHIP_CASE_KEY (read once: a hostile getter is no match, never a throw here). */
export function isMembershipCaseRace(err: unknown): boolean {
  const pgErr = err as { code?: unknown; constraint?: unknown } | null | undefined;
  return once(() => pgErr?.code === '23505' && pgErr.constraint === MEMBERSHIP_CASE_KEY) === true;
}

/** `fn` in a savepoint on `client`: released on success; on a throw rolled back to, and the error re-thrown. */
async function inClientSavepoint<T>(client: SavepointClient, fn: () => Promise<T>): Promise<T> {
  await client.query(`SAVEPOINT ${SAVEPOINT}`);
  let result: T;
  try {
    result = await fn();
  } catch (err) {
    // A failed ROLLBACK TO leaves the transaction aborted: the retry (if any) then fails on its own error, and the
    // caller's ROLLBACK ends the transaction. The original error is the one thrown here.
    await client.query(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}`).catch((rbErr: unknown) => {
      log.warn('company membership insert: ROLLBACK TO SAVEPOINT failed', { message: messageOf(rbErr) }, 'DB');
    });
    throw err;
  }
  await client.query(`RELEASE SAVEPOINT ${SAVEPOINT}`);
  return result;
}

/**
 * Runs `insert` (the caller's INSERT INTO company_users) as described above. `client`: the connection whose
 * transaction it runs in; null: the request transaction (`sql`, through withSavepoint).
 */
export async function insertCompanyMembership<T>(client: SavepointClient | null, insert: () => Promise<T>): Promise<T> {
  try {
    return client ? await inClientSavepoint(client, insert) : await withSavepoint(SAVEPOINT, insert);
  } catch (err) {
    if (!isMembershipCaseRace(err)) throw err;
  }
  return insert();
}
