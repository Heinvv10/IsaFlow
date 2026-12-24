/**
 * Bank Categorisation Rules API
 * GET  — list all rules
 * POST — create a new rule. Under the `bank_rule` switch a rule that would
 *        auto-post is HELD for another person's approval: the answer is
 *        { status: 'pending_approval', changeId, applied: 0 } and nothing runs.
 *        Otherwise { ...rule, status: 'applied', applied }.
 *
 * Audit: docs/codex/browser-audits/monthly-close-market-readiness-audit.md
 * Finding 4 — make rule effects explicit, default to suggest-only.
 */

import { respondIfLockTimeout } from '@/lib/apiDocumentLock';
import type { NextApiRequest, NextApiResponse } from 'next';
import { z } from 'zod';
import { withErrorHandler } from '@/lib/api-error-handler';
import { apiResponse } from '@/lib/apiResponse';
import { refuseWithoutApprove, respondIfApprovePermissionRefused } from '@/modules/accounting/services/core/approvePermissionResponse';
import { autoPostApprovalGuard } from '@/modules/accounting/services/bank/bankRuleAutoPostApproval';
import { mayApprove } from '@/modules/accounting/services/core/approvePermission';
import { withAuth, type AuthenticatedNextApiRequest, type CompanyAuthedRequest, withWriteAccess} from '@/lib/auth';
import { withCsrf } from '@/lib/auth/withCsrf';
import { UUID } from '@/lib/schemas/common';
import { AUTO_APPLY_MODES } from '@/modules/accounting/services/shared/autoAllocateStrategy';
import { getRules, createRule, applyRules } from '@/modules/accounting/services/bank/bankRulesService';
import { CustomerNotInCompanyError, SupplierNotInCompanyError } from '@/modules/accounting/services/core/contactDirectoryService';
import { isBankAllocationRefusal } from '@/modules/accounting/services/bank/bankAllocationRefusal';

const CreateRuleSchema = z.object({
  ruleName: z.string().min(1).max(200),
  matchField: z.enum(['description', 'reference', 'both']),
  matchType: z.enum(['contains', 'starts_with', 'ends_with', 'exact']),
  matchPattern: z.string().min(1).max(500),
  glAccountId: UUID.optional().nullable(),
  supplierId: UUID.optional().nullable(),
  clientId: UUID.optional().nullable(),
  descriptionTemplate: z.string().max(500).optional().nullable(),
  priority: z.number().int().optional(),
  // Suggest-only by default. The UI must opt in to auto-posting because that
  // creates and posts a journal entry on every match.
  autoCreateEntry: z.boolean().optional().default(false),
  vatCode: z.enum(['none', 'standard', 'zero_rated', 'exempt']).optional().default('none'),
  // What an auto-posted supplier/customer line does with its cash. Only
  // meaningful alongside autoCreateEntry — see migration 676.
  autoApply: z.enum(AUTO_APPLY_MODES).optional(),
  bankAccountId: UUID.optional().nullable(),
}).refine(
  v => Boolean(v.glAccountId) || Boolean(v.supplierId) || Boolean(v.clientId),
  { message: 'glAccountId, supplierId, or clientId is required' },
);

async function handler(req: NextApiRequest, res: NextApiResponse) {
  const { companyId } = req as CompanyAuthedRequest;
  const userId = (req as AuthenticatedNextApiRequest).user.id;

  if (req.method === 'GET') {
    const rules = await getRules(companyId);
    return apiResponse.success(res, { items: rules });
  }

  if (req.method === 'POST') {
    const parsed = CreateRuleSchema.safeParse(req.body);
    if (!parsed.success) {
      return apiResponse.validationError(res, parsed.error.flatten().fieldErrors);
    }
    const input = parsed.data;
    // #1656 (round 4): an auto-create rule posts entries for the lines it matches, like an auto-posting template: Banking Approve, before any write.
    if (input.autoCreateEntry === true && await refuseWithoutApprove(res, companyId, userId, 'banking', 'auto-posting bank rules')) return;
    const mayApproveBanking = await mayApprove(companyId, userId, 'banking');
    let rule;
    try {
      rule = await createRule(companyId, {
        ruleName: input.ruleName,
        matchField: input.matchField,
        matchType: input.matchType,
        matchPattern: input.matchPattern,
        glAccountId: input.glAccountId || undefined,
        supplierId: input.supplierId || undefined,
        clientId: input.clientId || undefined,
        descriptionTemplate: input.descriptionTemplate || undefined,
        priority: input.priority ?? 100,
        autoCreateEntry: input.autoCreateEntry,
        vatCode: input.vatCode,
        // Omitted rather than defaulted here: the service and the column own
        // the default, and a second copy of it is how two entry points drift.
        ...(input.autoApply === undefined ? {} : { autoApply: input.autoApply }),
      }, userId, autoPostApprovalGuard(mayApproveBanking)); // under the rule lock: a rule that posts (its flag, or company auto-post being on) needs Banking Approve
    } catch (err) {
      // Refused before the INSERT, so nothing has been written.
      if (respondIfApprovePermissionRefused(res, err)) return; // a rule that posts, no Banking Approve: 403 before the INSERT
      if (err instanceof CustomerNotInCompanyError || err instanceof SupplierNotInCompanyError || isBankAllocationRefusal(err)) {
        return apiResponse.badRequest(res, err.message);
      }
      throw err;
    }

    // Held for approval (the `bank_rule` switch): no rule exists yet, so
    // nothing runs — a creation awaiting approval never posts on the spot.
    if (rule.status === 'pending_approval') return apiResponse.success(res, { ...rule, applied: 0 });

    // Auto-apply on create: run only the new rule so the returned `applied`
    // count reflects this rule's matches and not the entire ruleset.
    let applied = 0;
    let skips: Record<string, number> = {};
    // #1656 (round 3): the auto-apply allocates (posts) the lines the rule matches: only a person with Banking Approve gets it; the rule itself is saved either way.
    if (input.bankAccountId && mayApproveBanking) {
      let result;
      try {
        result = await applyRules(companyId, input.bankAccountId, userId, [rule.id]);
      } catch (err) {
        if (respondIfLockTimeout(res, err)) return; // a busy bill: 503, and the rule is not saved either
        throw err;
      }
      applied = result.applied;
      // The run's autoPost* skip counts too, which the create toast reads (applyToast.reportCreated): a rule
      // pointed at a header account skips every line, and `applied: 0` alone would not say why.
      skips = Object.fromEntries(Object.entries(result)
        .filter((e): e is [string, number] => e[0].startsWith('autoPost') && typeof e[1] === 'number'));
    }

    return apiResponse.success(res, { ...rule, applied, ...skips });
  }

  return apiResponse.methodNotAllowed(res, req.method!, ['GET', 'POST']);
}


export default withAuth(withErrorHandler(withCsrf(withWriteAccess(handler))));
