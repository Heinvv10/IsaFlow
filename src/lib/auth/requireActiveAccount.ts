// src/lib/auth/requireActiveAccount.ts
/**
 * Account-standing guard for the auth routes that own a plain `sql` handle
 * rather than a pipeline transaction.
 *
 * withAuth, bearerPipeline and withPlatformAdmin each already fetch a users
 * row inside their own pg client, so they join the standing columns into that
 * query and call `isActiveUserAccount` directly. The routes that mint or renew
 * a session (login, refresh, 2fa-challenge) have no such query — this is their
 * shared lookup, so the standing rule keeps exactly one definition.
 *
 * Returns `null` to allow, or the refusal payload to send with a 403.
 *
 * Deliberately NOT an existence check: registration creates the GoTrue identity
 * before tenantProvisioningService INSERTs into public.users, so a missing row
 * means "not provisioned yet", not "revoked". 58 live GoTrue identities in
 * production currently have no profile row; requiring one would lock them all
 * out of signing in.
 */
import type { NextApiResponse } from 'next';
import { sql } from '@/lib/neon';
import { log } from '@/lib/logger';
import { verifyTokenSignature } from './gotrue';
import { isActiveUserAccount, SUSPENDED_ACCOUNT_ERROR, type UserAccountRow } from './userAccountStatus';

/** A connection that can read the row: what a route inside a transaction that cannot see `users` passes. */
export interface AccountReader {
  query(text: string, values: unknown[]): Promise<{ rows: unknown[] }>;
}

/**
 * `reader`: read the row on this connection instead of `sql`. A route whose `sql` runs inside a transaction that
 * cannot see the caller's users row (POST /api/invitations/<t>/accept: withInviteToken's transaction, where `users`
 * is readable only by auth.uid(), which is empty there) must pass one that can (its migration_admin client):
 * through `sql` it reads no row, which this treats as "not provisioned yet" and allows.
 */
export async function requireActiveAccount(
  userId: string,
  reader?: AccountReader,
): Promise<{ code: string; message: string } | null> {
  const rows = reader
    ? (await reader.query('SELECT is_active, status, suspended_at FROM public.users WHERE id = $1 LIMIT 1', [userId]))
      .rows as UserAccountRow[]
    : await sql<UserAccountRow>`
    SELECT is_active, status, suspended_at
    FROM users
    WHERE id = ${userId}
    LIMIT 1
  `;
  const account = rows[0];
  if (account && !isActiveUserAccount(account)) return { ...SUSPENDED_ACCOUNT_ERROR };
  return null;
}

/**
 * The account-standing gate for the second-factor routes that act on the access cookie alone (2fa-status,
 * 2fa-confirm, 2fa-disable): answers and returns true when the token's signature fails (401) or its account is not
 * in good standing (403), before the route reads, changes or completes a factor. Only the signature is checked
 * here, for a subject to look up: GoTrue still judges the token itself, as before, on the route's own call.
 */
export async function refuseInactiveTokenAccount(res: NextApiResponse, token: string, route: string): Promise<boolean> {
  let userId: string;
  try {
    userId = (await verifyTokenSignature(token)).sub;
  } catch {
    res.status(401).json({ success: false, error: { code: 'INVALID_TOKEN', message: 'Invalid or expired token' } });
    return true;
  }
  const refusal = await requireActiveAccount(userId);
  if (!refusal) return false;
  log.warn(`${route} refused: account not in good standing`, { userId }, 'Auth');
  res.status(403).json({ success: false, error: refusal });
  return true;
}
