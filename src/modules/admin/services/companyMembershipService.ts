/**
 * Admin portal: link a user to a company, change that link's role, or remove it.
 *
 * Runs on the platform_admin pool inside withPlatformAdmin's request
 * transaction, so the row lock and the advisory lock below hold until COMMIT.
 * Migration 883's trigger already refuses a portal grant outside
 * ALLOWED_COMPANY_ROLES (never `owner`). The portal never demotes or removes a
 * company's last owner (Hein, 2026-10-16): checked here first, for the
 * message, and since migration 908b by the trigger too (RC011), which this
 * service answers as the same LAST_OWNER refusal. Linking never changes an existing link
 * (it used to upsert the role, which demoted an owner unchecked); the role is
 * changed only through setUserCompanyRole.
 *
 * Matching: a user id is compared case-insensitively (users.id is text; 883
 * counts owners the same way), an owner is `lower(btrim(role)) = 'owner'`
 * (stricter than 883's exact match), and the lock key is the trigger's own (`company_owners:` + the uuid's canonical text), so an app-side
 * owner demotion racing this one is judged after it.
 *
 * Every refusal is a CompanyMembershipError, raised when nothing has been
 * written (a no-op or aborted insert at most), which the routes answer as a 4xx with its message; anything else propagates (a 500
 * rolls the request back).
 */

import { sql } from '@/lib/neon';
import { insertCompanyMembership } from '@/lib/companyMembershipInsert';
import type { ModulePermission } from '@/lib/auth/permissionService';
import { log } from '@/lib/logger';
import { ErrorCode } from '@/lib/apiResponse';
import { isPgError } from '@/modules/admin/middleware/adminRequestErrors';
import { ALLOWED_COMPANY_ROLES, ONLY_OWNER_MESSAGE, isOnlyOwnerRefusal } from './adminUserActionsService';
import { PayRunApproverProtectedError, assertPayRunApproverRetained, type MemberChange } from '@/modules/accounting/services/core/payRunApproverGuard';

export type CompanyMembershipErrorCode = 'NOT_FOUND' | 'LAST_OWNER' | 'INVALID_ROLE' | 'ALREADY_LINKED' | 'PAY_RUN_APPROVER';

export class CompanyMembershipError extends Error {
  constructor(public readonly code: CompanyMembershipErrorCode, message: string) {
    super(message);
    this.name = 'CompanyMembershipError';
  }
}

/** The API error a route answers for each refusal: 404, 409, 400, 409, 409. */
export const MEMBERSHIP_ERROR_CODE: Record<CompanyMembershipErrorCode, ErrorCode> = {
  NOT_FOUND: ErrorCode.NOT_FOUND, LAST_OWNER: ErrorCode.CONFLICT,
  INVALID_ROLE: ErrorCode.BAD_REQUEST, ALREADY_LINKED: ErrorCode.CONFLICT, PAY_RUN_APPROVER: ErrorCode.CONFLICT,
};

const isOwner = (role: string) => role.trim().toLowerCase() === 'owner';

/** `write`, with the trigger's last-owner refusal (a write that raced the check below) answered as LAST_OWNER. */
async function lastOwnerGuarded(write: Promise<unknown>): Promise<void> {
  try {
    await write;
  } catch (err) {
    if (isOnlyOwnerRefusal(err)) throw new CompanyMembershipError('LAST_OWNER', ONLY_OWNER_MESSAGE);
    throw err;
  }
}

/** Refuses (PAY_RUN_APPROVER) a change that leaves a pending pay-run approval with no approver but its requester. */
async function assertKeepsPayRunApprover(companyId: string, userId: string, change: MemberChange): Promise<void> {
  try {
    await assertPayRunApproverRetained(companyId, userId, change);
  } catch (err) {
    if (err instanceof PayRunApproverProtectedError) throw new CompanyMembershipError('PAY_RUN_APPROVER', err.message);
    throw err;
  }
}

function assertGrantable(role: string): void {
  if (!ALLOWED_COMPANY_ROLES.includes(role)) {
    throw new CompanyMembershipError('INVALID_ROLE', `Role must be one of: ${ALLOWED_COMPANY_ROLES.join(', ')}`);
  }
}

/**
 * Lock the user's membership row(s) and return the role. One person can hold
 * case-variant rows (the unique key is case-sensitive); the DELETE / UPDATE
 * below match them all, so an owner row among them makes the link an owner's.
 * Throws NOT_FOUND when the user is not linked to the company.
 */
async function lockMembership(userId: string, companyId: string): Promise<string> {
  const rows = await sql<{ role: string }>`
    SELECT role FROM company_users
    WHERE lower(user_id::text) = lower(${userId}) AND company_id = ${companyId}::uuid
    ORDER BY (lower(btrim(role)) = 'owner') DESC
    FOR UPDATE
  `;
  // Search every row, not rows[0]: FOR UPDATE can return re-read values out of order.
  const role = rows.find(r => isOwner(r.role))?.role ?? rows[0]?.role;
  if (role === undefined) {
    throw new CompanyMembershipError('NOT_FOUND', 'This user is not linked to that company');
  }
  return role;
}

/** Throws LAST_OWNER when no OTHER person owns the company (counted as migration 883 counts). */
async function assertAnotherOwner(userId: string, companyId: string): Promise<void> {
  // The count below sees a racing demotion only because each statement takes a
  // fresh snapshot after the lock: READ COMMITTED. Refuse to judge under any other.
  const iso = await sql<{ level: string }>`SELECT current_setting('transaction_isolation') AS level`;
  if (iso[0]?.level !== 'read committed') {
    throw new Error(`last-owner check needs READ COMMITTED, got ${iso[0]?.level ?? 'unknown'}`);
  }
  await sql`SELECT pg_advisory_xact_lock(hashtextextended('company_owners:' || ${companyId}::uuid::text, 0))`;
  const rows = await sql<{ n: number }>`
    SELECT count(DISTINCT lower(user_id::text))::int AS n FROM company_users
    WHERE company_id = ${companyId}::uuid AND lower(btrim(role)) = 'owner'
      AND lower(user_id::text) <> lower(${userId})
  `;
  if ((rows[0]?.n ?? 0) === 0) throw new CompanyMembershipError('LAST_OWNER', ONLY_OWNER_MESSAGE);
}

/** Link a user to a company. An existing link is refused (ALREADY_LINKED), never re-roled. */
export async function addUserToCompany(userId: string, companyId: string, role: string): Promise<void> {
  assertGrantable(role);
  // The user must exist (breaker #1405 round 4, E2: a missing id got a membership, a 200 and an audit row), and stay
  // until this commits: FOR KEY SHARE makes a concurrent deleteUser's DELETE FROM users wait for it, and deleteUser
  // then sweeps the membership this adds (E1). company_users_user_id_fkey (996) does neither: it is checked only at
  // COMMIT, too late for this 404 and for deleteUser's wait. The
  // weakest row lock: it conflicts only with a DELETE or key change of the user, never with an UPDATE of the row.
  const user = await sql`SELECT 1 FROM users WHERE id = ${userId} FOR KEY SHARE`;
  if (user.length === 0) throw new CompanyMembershipError('NOT_FOUND', 'That user does not exist');
  // A competing insert of the same link at the same instant is retried, not a 500: the retry sees it and inserts
  // nothing, the ALREADY_LINKED below, as a moment later (companyMembershipInsert.ts).
  const rows = await insertCompanyMembership(null, () => sql<{ id: string }>`
    INSERT INTO company_users (user_id, company_id, role, created_at)
    SELECT ${userId}, ${companyId}::uuid, ${role}, NOW()
    WHERE NOT EXISTS (
      SELECT 1 FROM company_users
      WHERE lower(user_id::text) = lower(${userId}) AND company_id = ${companyId}::uuid
    )
    ON CONFLICT (user_id, company_id) DO NOTHING
    RETURNING id
  `).catch((err: unknown) => {
    // A missing company (company_users_company_id_fkey). The failed insert was rolled
    // back to its savepoint, so the 404's COMMIT writes nothing.
    if (isPgError(err, '23503', 'company_users_company_id_fkey')) {
      throw new CompanyMembershipError('NOT_FOUND', 'That company does not exist');
    }
    throw err;
  });
  if (rows.length === 0) {
    throw new CompanyMembershipError('ALREADY_LINKED', 'This user is already linked to that company; change the role instead');
  }
  log.info('addUserToCompany', { userId, companyId, role }, 'AdminCompanyMembership');
}

export async function removeUserFromCompany(userId: string, companyId: string): Promise<{ previousRole: string }> {
  const previousRole = await lockMembership(userId, companyId);
  if (isOwner(previousRole)) {
    await assertAnotherOwner(userId, companyId);
  }
  // After the owner lock, never before it: the approver lock is a leaf (payRunApproverGuard), memberWrites takes it last too.
  await assertKeepsPayRunApprover(companyId, userId, null);
  await lastOwnerGuarded(sql`
    DELETE FROM company_users
    WHERE lower(user_id::text) = lower(${userId}) AND company_id = ${companyId}::uuid
  `);
  log.info('removeUserFromCompany', { userId, companyId, previousRole }, 'AdminCompanyMembership');
  return { previousRole };
}

/**
 * Remove a membership whose user has NO users row (an orphan written before migration 996's foreign key, NOT VALID),
 * matched on exactly this user_id. Lingering access if the identity comes back, so an admin must be able to remove it
 * (review #1405 round 7). Only for a caller that found no stored user. Returns the removed role, null when no such
 * membership exists, or 'user_exists' when a users row appeared meanwhile (nothing removed). A last owner's row is
 * still refused (the role guard's RC011, LAST_OWNER).
 */
export async function removeOrphanMembership(
  userId: string, companyId: string,
): Promise<{ previousRole: string } | null | 'user_exists'> {
  const rows = await sql<{ role: string }>`
    SELECT role FROM company_users WHERE user_id = ${userId} AND company_id = ${companyId}::uuid FOR UPDATE
  `;
  if (rows.length === 0) return null;
  // Re-checked under the membership lock (review #1405 round 8): a user created since the caller's look-up makes it no
  // orphan; the caller then takes the normal path (and audits without orphan:true).
  const user = await sql`SELECT 1 FROM users WHERE lower(id) = lower(${userId}) LIMIT 1`;
  if (user.length > 0) return 'user_exists';
  // The member writers' lock order (payRunApproverGuard.ts header): rows, then the company's owner lock, then the
  // approver lock. Taking the approver lock first deadlocked against a concurrent owner removal (review #1405 round 8).
  if (isOwner(rows[0]!.role)) await assertAnotherOwner(userId, companyId);
  await assertKeepsPayRunApprover(companyId, userId, null);
  await lastOwnerGuarded(sql`DELETE FROM company_users WHERE user_id = ${userId} AND company_id = ${companyId}::uuid`);
  log.info('removeOrphanMembership', { userId, companyId, previousRole: rows[0]!.role }, 'AdminCompanyMembership');
  return { previousRole: rows[0]!.role };
}

/** Change a link's role; `changed` is false (and nothing is written) when it already has that role. */
export async function setUserCompanyRole(
  userId: string,
  companyId: string,
  role: string,
): Promise<{ previousRole: string; changed: boolean }> {
  assertGrantable(role);
  const previousRole = await lockMembership(userId, companyId);
  if (previousRole === role) return { previousRole, changed: false };
  if (isOwner(previousRole)) {
    await assertAnotherOwner(userId, companyId);
  }
  await assertKeepsPayRunApprover(companyId, userId, role);
  await lastOwnerGuarded(sql`
    UPDATE company_users SET role = ${role}
    WHERE lower(user_id::text) = lower(${userId}) AND company_id = ${companyId}::uuid
  `);
  log.info('setUserCompanyRole', { userId, companyId, previousRole, role }, 'AdminCompanyMembership');
  return { previousRole, changed: true };
}

/**
 * The admin portal's edit of company_users.approve_withheld (migration 1010c): the manager default of Approve and Payroll withheld for one
 * member. platform_admin. Withholding is refused (PAY_RUN_APPROVER) while it would strand a pending pay run (#1670 Codex).
 */
export async function setApproveWithheldByAdmin(userId: string, companyId: string, withheld: boolean): Promise<void> {
  await lockMembership(userId, companyId);
  if (withheld) await assertKeepsPayRunApprover(companyId, userId, { approveWithheld: true });
  await sql`
    UPDATE company_users SET approve_withheld = ${withheld}
    WHERE lower(user_id::text) = lower(${userId}) AND company_id = ${companyId}::uuid
  `;
  log.info('setApproveWithheldByAdmin', { userId, companyId, withheld }, 'AdminCompanyMembership');
}

/**
 * The admin portal's module permission for one member (company_user_permissions): platform_admin, inside withPlatformAdmin's request
 * transaction (so a failed audit write rolls it back). No app role may write the table (migration 1010d); the platform_admin role keeps its
 * own grant. The route has proved the user is a member of the company.
 */
export async function setModulePermissionByAdmin(
  companyId: string, userId: string, moduleKey: string, perms: Partial<ModulePermission>,
): Promise<void> {
  // Unticking Payroll Approve must not strand a pending pay run (PAY_RUN_APPROVER, #1670 Codex).
  if (moduleKey === 'payroll') await assertKeepsPayRunApprover(companyId, userId, { payrollRow: { canApprove: perms.canApprove ?? false } });
  await sql`
    INSERT INTO company_user_permissions (
      company_id, user_id, module_key,
      can_read, can_write, can_delete, can_export, can_approve,
      account_range_from, account_range_to, restrictions, updated_at
    ) VALUES (
      ${companyId}::UUID, ${userId}, ${moduleKey},
      ${perms.canRead ?? false}, ${perms.canWrite ?? false}, ${perms.canDelete ?? false},
      ${perms.canExport ?? false}, ${perms.canApprove ?? false},
      ${perms.accountRangeFrom ?? null}, ${perms.accountRangeTo ?? null},
      ${JSON.stringify(perms.restrictions ?? {})}::JSONB, NOW()
    )
    ON CONFLICT (company_id, user_id, module_key) DO UPDATE SET
      can_read = EXCLUDED.can_read, can_write = EXCLUDED.can_write,
      can_delete = EXCLUDED.can_delete, can_export = EXCLUDED.can_export,
      can_approve = EXCLUDED.can_approve,
      account_range_from = EXCLUDED.account_range_from,
      account_range_to   = EXCLUDED.account_range_to,
      restrictions       = EXCLUDED.restrictions,
      updated_at         = NOW()
  `;
  log.info('setModulePermissionByAdmin', { companyId, userId, moduleKey }, 'AdminCompanyMembership');
}

/** The admin portal's reset of a member to their role defaults (every permission row deleted); platform_admin, as above. */
export async function resetPermissionsByAdmin(companyId: string, userId: string): Promise<void> {
  await assertKeepsPayRunApprover(companyId, userId, { payrollRow: 'reset' }); // the role default may hold no Payroll Approve
  await sql`DELETE FROM company_user_permissions WHERE company_id = ${companyId}::UUID AND user_id = ${userId}`;
  log.info('resetPermissionsByAdmin', { companyId, userId }, 'AdminCompanyMembership');
}
