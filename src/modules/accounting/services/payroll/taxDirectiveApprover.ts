/**
 * Four eyes on approving a tax directive, lump sum or regular pay (Hein's ruling, #1266 round 2).
 *
 * The person who captured a directive (`requested_by`) may not approve it while the company has ANOTHER member who could:
 * an owner, admin or manager (the payroll roles, DEFAULT_WRITE_ROLES) in good standing, read through the R-035 definer
 * approval_company_other_members (migration 708; it answers only for the caller in its own company). A company
 * with no such other member may self-approve; the approval's audit row then says so (`selfApproval: 'sole_approver'`,
 * the pay-run wording). Every approval writes that `approve` audit row in the same transaction as the status change.
 * The roster AS OF CAPTURE counts too (#1266 round 3 L-a): the members who could approve when the directive was created
 * (approvers_at_create, migration 979) block self-approval while their account is active, even if demoted since.
 * Judged by person (ids compared case-folded), before the write; the refusal is a 403 (TaxDirectiveSelfApprovalError).
 */
import { sql, withSavepoint } from '@/lib/neon';
import type { DbRow } from '@/lib/neon';
import { DEFAULT_WRITE_ROLES } from '@/lib/auth/writeRoles';
import { isActiveUserAccount } from '@/lib/auth/userAccountStatus';
import { ID_MAY_NOT_DECIDE, idMayDecide } from '@/modules/accounting/services/gl/approvalRank';
import { logAuditOrThrow } from '@/modules/accounting/services/core/auditTrailService';

export class TaxDirectiveSelfApprovalError extends Error {
  readonly code = 'TAX_DIRECTIVE_SELF_APPROVAL';
  constructor(message = 'You captured this directive, so you cannot approve it yourself while another owner, admin or manager could. To proceed: '
      + 'ask another owner, admin or manager to approve it; or, if nobody else can any more (the member who could approve it when it '
      + 'was captured has left or been removed), cancel this directive and create it again, so that today\'s members are recorded.') {
    super(message);
    this.name = 'TaxDirectiveSelfApprovalError';
  }
}

/** Whether `approverId` approving directive `id` is a self-approval; throws when another member could approve instead. */
export async function judgeDirectiveApprover(companyId: string, id: string, approverId: string): Promise<{ selfApproval: boolean }> {
  if (!idMayDecide(approverId)) throw new TaxDirectiveSelfApprovalError(ID_MAY_NOT_DECIDE);
  const row = ((await sql`
    SELECT requested_by::text AS requested_by, approvers_at_create FROM tax_directives WHERE company_id = ${companyId}::uuid AND id = ${id}::uuid
  `) as DbRow[])[0];
  const creator = row?.requested_by == null ? null : String(row.requested_by).toLowerCase();
  if (creator !== approverId.toLowerCase()) return { selfApproval: false };
  if (await anotherApproverBlocks(companyId, approverId, (row?.approvers_at_create ?? []) as string[])) throw new TaxDirectiveSelfApprovalError();
  return { selfApproval: true };
}

/**
 * Run a write to tax_directives, answering 1065's trigger (tax_directive_decider_guard, RA002) with the refusal of
 * judgeDirectiveApprover. It holds the rule where no judge ran: approving a directive that is approved already. In a
 * savepoint, so the write is undone before withAuth commits the 403.
 */
export async function underDeciderGuard<T>(write: () => Promise<T>): Promise<T> {
  try {
    return await withSavepoint('tax_directive_write', write);
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code === 'RA002') throw new TaxDirectiveSelfApprovalError(ID_MAY_NOT_DECIDE);
    throw err;
  }
}

/**
 * Whether someone other than `actorId` blocks a self-approval: a member who could approve now, or one on `roster` (the
 * approvers recorded when the act being approved was taken: a directive's capture, a leaver exit) still active whatever
 * their role now, or removed from the company since (a removal counts as a demotion).
 */
export async function anotherApproverBlocks(companyId: string, actorId: string, roster: readonly string[]): Promise<boolean> {
  // The company's other members through the R-035 definer (users is RLS-scoped to oneself: a plain join sees nobody),
  // in good standing (isActiveUserAccount: active, not suspended).
  // A member who may approve nothing (idMayDecide) blocks nobody, now or on the recorded roster.
  const others = ((await sql`
    SELECT m.user_id, m.role, m.is_active, m.status, m.suspended_at FROM approval_company_other_members(${companyId}::uuid, ${actorId}::text) m
  `) as Array<{ user_id: string; role: string; is_active: boolean | null; status: string | null; suspended_at: string | null }>).filter(m => idMayDecide(String(m.user_id)));
  const writers: readonly string[] = DEFAULT_WRITE_ROLES;
  // Roster as of the act (L-a): anyone who could approve then still blocks while their account is active, whatever their role
  // now; one whose membership was REMOVED since cannot be seen at all, so a removal counts as a demotion and blocks too (the
  // creator captures the directive again to start from today's roster).
  const atCreate = new Set(roster.filter(idMayDecide).map(u => u.toLowerCase()));
  const present = new Set(others.map(m => String(m.user_id).toLowerCase()));
  const blocks = (m: (typeof others)[number]) => isActiveUserAccount(m) && (writers.includes(String(m.role)) || atCreate.has(String(m.user_id).toLowerCase()));
  const removedSince = [...atCreate].some(u => !present.has(u));
  return removedSince || others.some(blocks);
}

/** The approval's audit row, written on the request's transaction (it commits or rolls back with the status change). */
export async function auditDirectiveApproval(
  companyId: string, id: string, userId: string, selfApproval: boolean, expiryDate: string | null,
): Promise<void> {
  await logAuditOrThrow({
    companyId, userId, action: 'approve', entityType: 'tax_directive', entityId: id,
    changes: {
      fields: [],
      // approvedExpiry: the expiry as approved ('' = none, the tax year's end): the most a leaver-exit undo may restore (Hein, #1266).
      metadata: { status: 'approved', approvedExpiry: expiryDate ?? '', ...(selfApproval ? { selfApproval: 'sole_approver' } : {}) },
    },
  });
}

/**
 * The company's other owner / admin / manager members with an active account, stored on the directive at capture
 * (approvers_at_create). Read through the R-035 definer approval_company_other_members, which sees the whole roster
 * whatever the creator's role (company_users RLS shows a manager only their own row). The definer answers only inside
 * the creator's own request; a caller with no request claims (a service context) reads company_users directly, which
 * that context sees whole.
 */
export async function approversAtCreate(companyId: string, creatorId: string): Promise<string[]> {
  const inRequest = ((await sql`
    SELECT NULLIF(current_setting('request.jwt.claims', true), '') IS NOT NULL AS has_claims
  `) as DbRow[])[0]?.has_claims === true;
  const members = (inRequest
    ? await sql`SELECT m.user_id, m.role, m.is_active, m.status, m.suspended_at FROM approval_company_other_members(${companyId}::uuid, ${creatorId}::text) m`
    : await sql`
        SELECT cu.user_id, cu.role, TRUE AS is_active, NULL::text AS status, NULL::timestamptz AS suspended_at
        FROM company_users cu WHERE cu.company_id = ${companyId}::uuid AND lower(cu.user_id) <> ${creatorId.toLowerCase()}
      `) as Array<{ user_id: string; role: string; is_active: boolean | null; status: string | null; suspended_at: string | null }>;
  const writers: readonly string[] = DEFAULT_WRITE_ROLES;
  return members.filter(m => idMayDecide(String(m.user_id)) && writers.includes(String(m.role)) && isActiveUserAccount(m)).map(m => String(m.user_id)).sort();
}
