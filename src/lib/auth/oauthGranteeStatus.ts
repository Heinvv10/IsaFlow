// src/lib/auth/oauthGranteeStatus.ts
/**
 * The grantee's account status for POST /api/oauth/token (oauth.ts exchangeCode and refreshAccessToken): tokens go
 * only to an account in good standing (isActiveUserAccount).
 *
 * Read on the caller's migration_admin client inside its transaction, so whatever the caller does with the answer
 * (or a throw) rolls back the code's use or the rotation with it. `false` only for an account read and found switched
 * off, which the caller answers with invalid_grant: a connected app may drop the connection for good on it. A status
 * that cannot be read throws instead (a database error or lock timeout as it came; no row as a plain error), which
 * the route answers 5xx: the code and the refresh token stay valid and the next try works. The grant references
 * users(id) ON DELETE CASCADE, so no row on this client means the row was not visible, never an account switched off.
 */
import type { PoolClient } from 'pg';
import { log } from '@/lib/logger';
import { isActiveUserAccount, type UserAccountRow } from './userAccountStatus';

export async function granteeIsActive(client: PoolClient, userId: string): Promise<boolean> {
  const rows = (await client.query(
    'SELECT is_active, status, suspended_at FROM public.users WHERE id = $1 LIMIT 1', [userId],
  )).rows as UserAccountRow[];
  if (rows.length === 0) {
    log.error('OAuth token: the grantee account status could not be read', { userId }, 'oauth');
    throw new Error('OAuth grantee account status could not be read');
  }
  if (isActiveUserAccount(rows[0])) return true;
  log.warn('OAuth token refused: account not in good standing', { userId }, 'oauth');
  return false;
}
