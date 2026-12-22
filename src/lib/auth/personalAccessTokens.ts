/**
 * Personal Access Token (PAT) authentication — PRD-10 Layer 3.
 * Pure functions + DB queries. Mirrors src/lib/auth/captureApiKeyAuth.ts but
 * with user-scoped tokens and explicit scope vocabulary.
 *
 * Token format: pat_<32 base62 chars>. SHA-256 of the full plaintext stored in
 * personal_access_tokens.token_hash. Plaintext is shown to the user ONCE at
 * creation; revocation is instant (revoked_at IS NULL filter on every lookup).
 */

import { isoOrNull } from './tokenExpiry';
import { createHash, randomBytes } from 'crypto';
import { sql } from '@/lib/neon';
import { log } from '@/lib/logger';
import { migrationAdminPool } from './migrationAdminPool';

type Row = Record<string, unknown>;

/** Scope vocabulary for PRD-10 Layer 3. Canonical list lives in the
 *  zero-import patScopes.ts (client-bundle safe); re-exported here for
 *  server-side consumers. Layer 2 (OAuth) extends this. */
export { PAT_SCOPES, type PatScope } from './patScopes';
import { PAT_SCOPES } from './patScopes';
import { assertNotImpersonating } from './impersonationGuard';
import { messageOf } from '@/lib/thrownValue';

export interface PatContext {
  patId: string;
  userId: string;
  companyId: string;
  scopes: string[];
  /** ISO timestamp, or null when unreadable; token_info reports it so an agent knows when to ask for a new token. */
  expiresAt: string | null;
}

/**
 * Generate a new raw PAT, its SHA-256 hash, and a display prefix.
 * Raw token must be shown to the user immediately — only the hash persists.
 */
export function generatePat(): { raw: string; hash: string; prefix: string } {
  // 32 bytes → 43 base64url chars; we use base62 by stripping non-alphanumerics
  // from base64. Rejection-sampling keeps it simple and deterministic in length.
  let body = '';
  while (body.length < 32) {
    const chunk = randomBytes(48).toString('base64').replace(/[^A-Za-z0-9]/g, '');
    body += chunk;
  }
  body = body.slice(0, 32);
  const raw = `pat_${body}`;
  const hash = createHash('sha256').update(raw).digest('hex');
  const prefix = raw.slice(0, 12); // "pat_" + 8 chars — safe for display
  return { raw, hash, prefix };
}

/**
 * Look up an active, non-expired PAT by raw token. Returns null on miss.
 * Updates last_used_{at,ip} fire-and-forget.
 */
export async function validatePat(rawToken: string, ip: string | null): Promise<PatContext | null> {
  if (!rawToken.startsWith('pat_')) return null;

  const hash = createHash('sha256').update(rawToken).digest('hex');

  const rows = (await sql`
    SELECT id, user_id, company_id, scopes, expires_at
    FROM personal_access_tokens
    WHERE token_hash = ${hash}
      AND revoked_at IS NULL
      AND expires_at > NOW()
    LIMIT 1
  `) as Row[];

  if (rows.length === 0) {
    log.warn('PAT: invalid, revoked, or expired token presented', {}, 'pat');
    return null;
  }

  const row = rows[0]!;

  // Fire-and-forget — never block the request on a timestamp update.
  sql`
    UPDATE personal_access_tokens
    SET last_used_at = NOW(), last_used_ip = ${ip}::inet
    WHERE id = ${row.id as string}::uuid
  `.catch((err: unknown) =>
    log.warn(
      'PAT: failed to update last_used_at',
      { err: messageOf(err) },
      'pat',
    ),
  );

  return {
    patId: row.id as string,
    userId: row.user_id as string,
    companyId: row.company_id as string,
    scopes: Array.isArray(row.scopes) ? (row.scopes as string[]) : [],
    expiresAt: isoOrNull(row.expires_at),
  };
}

export interface PatListItem {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  expiresAt: string;
  lastUsedAt: string | null;
  createdAt: string;
}

export async function listPats(userId: string, companyId: string): Promise<PatListItem[]> {
  const rows = (await sql`
    SELECT id, name, token_prefix, scopes, expires_at, last_used_at, created_at
    FROM personal_access_tokens
    WHERE user_id = ${userId}
      AND company_id = ${companyId}::uuid
      AND revoked_at IS NULL
    ORDER BY created_at DESC
  `) as Row[];

  return rows.map((r) => ({
    id: r.id as string,
    name: r.name as string,
    prefix: r.token_prefix as string,
    scopes: Array.isArray(r.scopes) ? (r.scopes as string[]) : [],
    expiresAt: (r.expires_at as Date).toISOString(),
    lastUsedAt: r.last_used_at ? (r.last_used_at as Date).toISOString() : null,
    createdAt: (r.created_at as Date).toISOString(),
  }));
}

export interface CreatePatInput {
  userId: string;
  companyId: string;
  name: string;
  scopes: string[];
  expiresInDays: number;
}

export async function createPat(input: CreatePatInput): Promise<{ id: string; raw: string; prefix: string }> {
  await assertNotImpersonating(); // R-032: a Login-as session mints no credential as the target
  // Defence-in-depth — API layer also validates against PAT_SCOPES, but if
  // createPat is ever called from another path (e.g. future OAuth Layer 2
  // re-using the table) we must not accept arbitrary scope strings.
  const validScopes = new Set<string>(PAT_SCOPES);
  for (const s of input.scopes) {
    if (!validScopes.has(s)) {
      throw new Error(`createPat: unknown scope "${s}"`);
    }
  }

  const { raw, hash, prefix } = generatePat();
  const days = Math.max(1, Math.min(365, Math.floor(input.expiresInDays)));

  // On the migration_admin pool, keyed on the caller's verified user and
  // company (S-07c): a row here is a live bearer credential, so no app role may
  // write the table (migration 930), and the RLS owner policy it replaces
  // followed request.jwt.claims, which injected SQL can forge.
  const rows = (await migrationAdminPool().query(
    `INSERT INTO personal_access_tokens
       (user_id, company_id, token_hash, token_prefix, name, scopes, expires_at)
     VALUES ($1, $2::uuid, $3, $4, $5, $6, NOW() + ($7 || ' days')::interval)
     RETURNING id`,
    [input.userId, input.companyId, hash, prefix, input.name, input.scopes, days],
  )).rows as Row[];

  if (!rows[0]) throw new Error('createPat: insert returned no row');

  log.info('PAT created', { userId: input.userId, companyId: input.companyId, name: input.name, scopes: input.scopes }, 'pat');
  return { id: rows[0].id as string, raw, prefix };
}

/**
 * Revoke EVERY live PAT belonging to a user, across all their companies.
 *
 * Used by suspendUser: a suspended user's PAT is already blocked at the
 * bearerPipeline gate, but revoking at source means a future code path that
 * forgets the gate still cannot mint ledger writes with it. Company-scoped
 * revokePat cannot serve this — suspension is a user-level act with no company
 * in hand. validatePat filters on `revoked_at IS NULL`, so this takes effect
 * on the very next request.
 *
 * Returns the number of tokens actually revoked (already-revoked rows are not
 * re-stamped, so the count is honest).
 */
export async function revokeAllUserPats(userId: string): Promise<number> {
  const rows = (await sql`
    UPDATE personal_access_tokens
    SET revoked_at = NOW()
    WHERE user_id = ${userId}
      AND revoked_at IS NULL
    RETURNING id
  `) as Row[];

  if (rows.length > 0) log.info('All PATs revoked for user', { userId, count: rows.length }, 'pat');
  return rows.length;
}

// On the migration_admin pool, like createPat: UPDATE of revoked_at could as
// well set it back to NULL and revive a revoked token, so no app role may
// write it (migration 930).
export async function revokePat(id: string, userId: string, companyId: string): Promise<boolean> {
  const rows = (await migrationAdminPool().query(
    `UPDATE personal_access_tokens
        SET revoked_at = NOW()
      WHERE id = $1::uuid
        AND user_id = $2
        AND company_id = $3::uuid
        AND revoked_at IS NULL
      RETURNING id`,
    [id, userId, companyId],
  )).rows as Row[];

  const ok = rows.length > 0;
  if (ok) log.info('PAT revoked', { id, userId, companyId }, 'pat');
  return ok;
}
