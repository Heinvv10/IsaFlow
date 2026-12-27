/**
 * Approval Workflow Service
 * Configurable approval rules for financial documents.
 * Checks if documents require approval before processing.
 */

import { sql } from '@/lib/neon';
import { log } from '@/lib/logger';
import {
  assertDecidingSession, assertMayDecide,
  ApprovalRuleNotFoundError, ApprovalRequestNotFoundError,
} from './approvalAuthority';
import { assertDocumentUnchanged } from './approvalDecideDocument';
import { mapRule, mapRequest } from './approvalMatching';
import { assertMayDemand, assertMayEditRule, type RuleActor } from './approvalRuleGuards';
import { deleteRuleRow, insertRuleRow, updateRuleRow } from './approvalRuleWrites';
import { withRuleRefusals } from './approvalRuleRefusals';
import { lockApprovalRequestForUpdate } from './approvalRequestLock';
import { SOLE_APPROVER } from './approvalSelfApproval';
import { decideRequestRow } from './approvalRequestWrites';
import { assertRuleDocumentTypeCreatable } from './approvalDocumentTypes';
import { assertRuleDocumentTypeOffered, assertRuleInput } from './approvalRuleInput';

// Re-exported so every existing import site keeps working after the
// checkApproval/mapper split that kept this file under the 300-line ceiling.
export { checkApproval, CONDITION_OPERATORS, isConditionOperator } from './approvalMatching';
export type { ConditionOperator } from './approvalMatching';
// requestApproval lives beside the document resolution it is built on; re-exported
// so every existing import site keeps working.
export { requestApproval } from './approvalDocuments';

// ── Types ────────────────────────────────────────────────────────────────────

// `credit_note` / `payment` / `journal_entry` are legacy (never enforceable); a note's type follows credit_notes.type (approvalDocumentTypes.ts).
export type DocumentType = 'customer_invoice' | 'supplier_invoice' | 'payment' | 'journal_entry' | 'credit_note'
  | 'customer_credit_note' | 'supplier_credit_note' | 'supplier_payment' | 'payment_batch' | 'manual_journal'
  | 'pay_run';
export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'cancelled';

export interface ApprovalRule {
  id: string;
  name: string;
  documentType: DocumentType;
  conditionField: string;
  conditionOperator: string;
  conditionValue: number;
  approverRole: string;
  isActive: boolean;
  priority: number;
  createdAt: string;
}

export interface ApprovalRequest {
  id: string;
  /** Nullable on the live schema; rows predating the scoped insert can carry NULL. */
  ruleId: string | null;
  ruleName?: string;
  /**
   * The approver role this request was raised under, snapshot at raise time
   * (migration 669). It ratchets up and never down, so lowering the bound rule
   * — or rebinding the request to a laxer one — cannot weaken a pending request.
   * NULL on rows raised before 669: those are governed by the live rule.
   */
  requiredRole: string | null;
  documentType: DocumentType;
  documentId: string;
  documentReference: string | null;
  amount: number | null;
  /** approval_document_digest() of the content requested (migration 708); NULL = binds nothing. */
  documentDigest: string | null;
  status: ApprovalStatus;
  requestedBy: string;
  requestedByName?: string;
  requestedAt: string;
  decidedBy: string | null;
  decidedByName?: string;
  decidedAt: string | null;
  decisionNotes: string | null;
}

export interface ApprovalCheckResult {
  requiresApproval: boolean;
  matchedRule: ApprovalRule | null;
  existingRequest: ApprovalRequest | null;
}

// ── Rule CRUD ────────────────────────────────────────────────────────────────

// The input checks (operator, field, role, amount, isActive) live in
// approvalRuleInput.ts (300-line ceiling); re-exported for every import site.
export {
  ApprovalOperatorInvalidError, ApprovalFieldInvalidError, ApprovalRoleInvalidError, ApprovalAmountInvalidError,
  ApprovalActiveFlagInvalidError, ApprovalNameInvalidError, ApprovalDocumentTypeInvalidError, CONDITION_FIELDS,
} from './approvalRuleInput';

export async function listRules(companyId?: string): Promise<ApprovalRule[]> {
  if (!companyId) return [];
  const rows = (await sql`
    SELECT * FROM approval_rules
    WHERE company_id = ${companyId} AND document_type <> 'pay_run'
    ORDER BY priority ASC, name ASC
  `) as Record<string, unknown>[];
  return rows.map(mapRule);
}

export async function createRule(companyId: string, input: {
  name: string;
  documentType: DocumentType;
  conditionField?: string;
  conditionOperator?: string;
  conditionValue?: number;
  approverRole?: string;
}, actor: RuleActor): Promise<ApprovalRule> {
  assertRuleDocumentTypeCreatable(input.documentType);
  assertRuleDocumentTypeOffered(input.documentType);
  assertRuleInput(input);
  // The rank the NEW rule will demand, defaulted the same way the INSERT does.
  // Without this an admin refused a weakening of the owner-only rule simply
  // creates a manager-level rule beside it and the control is gone.
  assertMayDemand(actor, input.approverRole || 'admin');
  // approval_rule_create (migration 881) repeats every check above, applies
  // the same defaults and trim, and writes the audit row in the same statement.
  const row = await withRuleRefusals(() => insertRuleRow(companyId, input, actor));
  log.info('Created approval rule', { id: row.id, name: input.name }, 'accounting');
  return mapRule(row);
}

export async function updateRule(companyId: string, id: string, input: Partial<{
  name: string;
  conditionField: string;
  conditionOperator: string;
  conditionValue: number;
  approverRole: string;
  isActive: boolean;
}>, actor: RuleActor): Promise<ApprovalRule> {
  assertRuleInput(input);
  // Both ends: assertMayEditRule ranks the role the rule demands TODAY, this
  // ranks the one it is being moved to. Ranking only the current role let an
  // admin lower an admin-level rule to `viewer`.
  assertMayDemand(actor, input.approverRole);
  const before = await assertMayEditRule(companyId, id, actor, input);
  if (!before) throw new ApprovalRuleNotFoundError(id);
  // approval_rule_update (881): the same checks under the same lock, NULL =
  // unchanged (the COALESCE this UPDATE used), and the audit row.
  const row = await withRuleRefusals(() => updateRuleRow(companyId, id, input, actor));
  if (!row) throw new ApprovalRuleNotFoundError(id);
  return mapRule(row);
}

/** False when the id names no rule this company owns — the route answers 404. */
export async function deleteRule(companyId: string, id: string, actor: RuleActor): Promise<boolean> {
  const before = await assertMayEditRule(companyId, id, actor, 'delete');
  if (!before) return false;
  // approval_rule_delete (881): the same checks, the DELETE (a rule a request
  // names is still a 23503) and the audit row.
  return withRuleRefusals(() => deleteRuleRow(companyId, id, actor));
}

// ── Approval Requests ────────────────────────────────────────────────────────

/** List approval requests with optional status filter */
/** `includePayRun`: the caller holds Payroll read; without it the pay_run requests (a run's amount) are left out in the query itself (#1656 round 8). */
export async function listRequests(companyId: string, status: ApprovalStatus | undefined, includePayRun: boolean): Promise<ApprovalRequest[]> {
  // Name lookup goes through approval_list_member_name (mig 1065, over 714's
  // approval_company_member_name: the stored ids are lower-case), not a
  // plain join to `users`: app_user can only SELECT its own row there
  // (users_self_read, FORCE RLS), so a join resolved a name only when the
  // caller happened to be the requester/decider themselves — everyone else's
  // request showed "Unknown" regardless of whether the requester had a name.
  const rows = status
    ? (await sql`
        SELECT ar.*, rl.name AS rule_name,
               public.approval_list_member_name(ar.company_id, ar.requested_by::TEXT) AS requested_by_name,
               public.approval_list_member_name(ar.company_id, ar.decided_by::TEXT) AS decided_by_name
        FROM approval_requests ar
        LEFT JOIN approval_rules rl ON rl.id = ar.rule_id AND rl.company_id = ar.company_id
        WHERE ar.company_id = ${companyId} AND ar.status = ${status} AND (${includePayRun}::BOOLEAN OR ar.document_type <> 'pay_run')
        ORDER BY ar.created_at DESC
      `) as Record<string, unknown>[]
    : (await sql`
        SELECT ar.*, rl.name AS rule_name,
               public.approval_list_member_name(ar.company_id, ar.requested_by::TEXT) AS requested_by_name,
               public.approval_list_member_name(ar.company_id, ar.decided_by::TEXT) AS decided_by_name
        FROM approval_requests ar
        LEFT JOIN approval_rules rl ON rl.id = ar.rule_id AND rl.company_id = ar.company_id
        WHERE ar.company_id = ${companyId} AND (${includePayRun}::BOOLEAN OR ar.document_type <> 'pay_run')
        ORDER BY ar.created_at DESC
      `) as Record<string, unknown>[];
  return rows.map(mapRequest);
}

/** Approve or reject a request */
export async function decideRequest(companyId: string, 
  requestId: string,
  decision: 'approved' | 'rejected',
  decidedBy: string,
  notes?: string,
  /** The document digest the approver was shown; required to approve a request that carries one. */
  expectedDigest?: string | null,
): Promise<ApprovalRequest> {
  // Lock BEFORE the authority is computed, so the row assertMayDecide reads is
  // the row this UPDATE writes. A concurrent rebind can otherwise move the
  // request onto a different rule between the two statements.
  await assertDecidingSession();
  await lockApprovalRequestForUpdate(companyId, requestId);
  const selfApproval = await assertMayDecide(companyId, requestId, decidedBy, decision);
  if (decision === 'approved') await assertDocumentUnchanged(companyId, requestId, expectedDigest);
  // approval_request_decide (migration 872) repeats every check above in SQL,
  // is the only way a decision is written, and writes the sole-approver (Q2)
  // audit row itself in the same transaction (as durable as audit_log is).
  const rows = await decideRequestRow(companyId, requestId, decision, decidedBy, notes || null, expectedDigest);
  if (!rows[0]) throw new ApprovalRequestNotFoundError(requestId);
  log.info('Approval decided', {
    id: requestId, decision, soleApproverSelfApproval: selfApproval?.selfApproval === SOLE_APPROVER,
  }, 'accounting');
  return mapRequest(rows[0]);
}

/** Get pending approval count for dashboard badge */
/** `includePayRun`: the caller holds Payroll read. Without it the pay_run requests are not counted, in the query (#1656 round 8). */
export async function getPendingCount(companyId: string | undefined, includePayRun: boolean): Promise<number> {
  if (!companyId) return 0;
  const rows = (await sql`
    SELECT COUNT(*) AS count FROM approval_requests
    WHERE company_id = ${companyId} AND status = 'pending' AND (${includePayRun}::BOOLEAN OR document_type <> 'pay_run')
  `) as Record<string, unknown>[];
  return Number(rows[0]?.count ?? 0);
}
