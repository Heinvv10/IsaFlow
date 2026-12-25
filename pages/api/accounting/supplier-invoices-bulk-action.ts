/**
 * Supplier Invoice Bulk Actions API
 * POST /api/accounting/supplier-invoices-bulk-action
 *   { action: 'approve' | 'cancel' | 'post_gl', invoiceIds: UUID[] }
 *
 * Runs each per-id action sequentially and reports outcome per id.
 *
 * The whole request — every id in the batch — runs in ONE transaction on the
 * ALS-bound client (withAuth, PR #264); the workflow services open none of
 * their own. So the per-id try/catch alone does not isolate anything: an error
 * that aborts the transaction (a 55P03 lock timeout, most of all, now that
 * every action here takes a row lock) leaves every sibling failing 25P02, and
 * withAuth's COMMIT on a <500 response is executed by PostgreSQL as ROLLBACK
 * without raising — reporting `succeeded: N` for writes that no longer exist.
 * Each id is therefore wrapped in its own SAVEPOINT: a failed row rolls back to
 * it, the transaction stays usable, and successful sibling rows survive.
 *
 * Replaces the previous client-side fan-out (N parallel POSTs to
 * supplier-invoices-action) which had no atomicity story and provided no
 * per-id failure reporting.
 */

import { BILL_BUSY, holdBillsOneByOne } from '@/modules/accounting/services/bank/supplierPaymentPrelock';
import { z } from 'zod';
import type { NextApiResponse } from 'next';
import { withErrorHandler } from '@/lib/api-error-handler';
import { itemFailureMessage, respondRowHeld } from '@/lib/apiDocumentLock';
import { isHeldRowError } from '@/lib/lockTimeout';
import { apiResponse } from '@/lib/apiResponse';
import {
  withAuth,
  type AuthenticatedNextApiRequest,
  type CompanyAuthedRequest,
  withWriteAccess,
} from '@/lib/auth';
import { withCsrf } from '@/lib/auth/withCsrf';
import { log } from '@/lib/logger';
import { als } from '@/lib/als';
import { sql, withSavepoint } from '@/lib/neon';
import { checkRateLimit } from '@/lib/rateLimit';
import { UUID } from '@/lib/schemas/common';
import {
  approveSupplierInvoice,
  cancelSupplierInvoice,
} from '@/modules/accounting/services/ap/supplierInvoiceService';
import { postSupplierInvoiceToGL } from '@/modules/accounting/services/ap/supplierInvoiceWorkflowService';
import { BankControlError } from '@/modules/accounting/services/bank/bankControlRefusal';
import type { LateClaimInfo } from '@/modules/accounting/services/gl/vatLateClaimPlan';
import { assertNotImpersonating, ImpersonationForbiddenError } from '@/lib/auth/impersonationGuard';
import { ApprovalRequiredError } from '@/modules/accounting/services/gl/approvalGate';
import { openBudgetGate, recordBudgetRefusal } from '@/modules/accounting/services/budgets/budgetCheck';
import { SUPPLIER_INVOICE_APPROVE_REFUSED, mayApproveSupplierInvoices } from '@/modules/accounting/services/ap/billApprovePermission';
import { BUDGET_REASON_MAX, BudgetExceededError, type BudgetGate } from '@/modules/accounting/services/budgets/budgetCheckTypes';
import { lockPosClosedByBilling } from '@/modules/accounting/services/ap/purchaseOrderBillingClose';

const Schema = z.object({
  action: z.enum(['approve', 'cancel', 'post_gl']),
  invoiceIds: z.array(UUID).min(1).max(200),
  /** Budgets P5-2: one reason for the batch's over-budget bills (warn); recorded on their events. */
  budgetReason: z.string().trim().max(BUDGET_REASON_MAX).optional(),
});

type PoRef = { poId: string; poNumber: string; reopenedTo?: string };
const NOTHING: { lateClaim?: LateClaimInfo; warnings?: string[]; budgetWarnings?: string[]; reopened?: PoRef[]; unchecked?: PoRef[] } = {};

interface ItemResult {
  invoiceId: string;
  /** The bill's number, so a screen can name it; null when the id is not one of this company's bills. */
  invoiceNumber: string | null;
  ok: boolean;
  error?: string;
  /** R-035: why the approval gate refused this bill (APPROVAL_REQUIRED / _PENDING / _STALE); BUDGET_EXCEEDED (P5-2). */
  reason?: string;
  /** Set when the bill's input VAT was claimed late (s16(3)) — gl/vatLateClaimPlan. */
  lateClaim?: LateClaimInfo;
  warnings?: string[];
  /** Budgets P5-2 (warn policy): the over-budget lines this bill was approved against; a cancel: the POs it reopened. */
  budgetWarnings?: string[];
  /** A cancel (PR #1703): the POs it reopened, and those closed by billing meanwhile that it could not re-check. */
  reopenedPurchaseOrders?: PoRef[];
  uncheckedPurchaseOrders?: PoRef[];
}

/**
 * The numbers the results are named by — this company's bills only. Naming is
 * cosmetic, so a failure must not stop the action: it runs in its OWN savepoint
 * (a caught SQL error still poisons the transaction otherwise), is logged, and
 * leaves the results unnamed (null), which the screen words by count.
 */
async function billNumbers(companyId: string, ids: string[]): Promise<Map<string, string | null>> {
  try {
    const rows = await withSavepoint('bulk_supplier_invoice_numbers', async () => (await sql`
      SELECT id::TEXT AS id, invoice_number FROM supplier_invoices
      WHERE company_id = ${companyId}::UUID AND id = ANY(${ids}::UUID[])
    `) as Array<{ id: string; invoice_number: string | null }>);
    return new Map(rows.map((r) => [r.id, r.invoice_number]));
  } catch (err) {
    log.warn('Bulk supplier invoice numbers not read; results go unnamed', { error: err }, 'accounting-api');
    return new Map();
  }
}

async function handler(req: AuthenticatedNextApiRequest, res: NextApiResponse) {
  const { companyId } = req as CompanyAuthedRequest;
  if (req.method !== 'POST') {
    return apiResponse.methodNotAllowed(res, req.method || 'UNKNOWN', ['POST']);
  }

  // Budgets P5-2 (review round 5): each refused id writes an event and an audit row, and a new reason per call escapes
  // the 60 s dedupe. Charged per id (as the budget preview is), BEFORE validation so a refused call still counts:
  // 600 ids a minute per user, three full 200-id batches.
  const rawIds = (req.body as { invoiceIds?: unknown } | undefined)?.invoiceIds;
  const units = Array.isArray(rawIds) ? Math.max(1, Math.min(rawIds.length, 200)) : 1;
  if (!(await checkRateLimit(`supplier-invoice-bulk:${req.user.id}`, { max: 600, windowSecs: 60, cost: units }))) {
    res.setHeader('Retry-After', '60');
    return apiResponse.tooManyRequests(res, 'Too many bulk invoice actions; wait a minute and try again.');
  }

  const parsed = Schema.safeParse(req.body);
  if (!parsed.success) {
    return apiResponse.validationError(
      res,
      parsed.error.flatten().fieldErrors as Record<string, string[]>,
    );
  }

  const { action, invoiceIds, budgetReason } = parsed.data;
  const userId = req.user.id;
  // #1656: Suppliers & AP "Approve" (User Access), for the whole batch before any bill is read. Every action posts or
  // reverses a journal (approve, post_gl; cancel reverses an approved bill's), so every action asks it (gate everything).
  if (!(await mayApproveSupplierInvoices(companyId, userId))) {
    return apiResponse.forbidden(res, SUPPLIER_INVOICE_APPROVE_REFUSED);
  }
  const results: ItemResult[] = [];
  let held = 0;

  // Sorted, NOT the order the client sent. Every action below now takes a row
  // lock (approve via lockSupplierInvoiceForUpdate, cancel via its own
  // FOR UPDATE) and holds it to the end of this request's single transaction.
  // Two overlapping batches that walk the same rows in opposite orders deadlock
  // on each other (40P01) — this route with the grid's selection order, and
  // `bulk_approve_supplier_invoices`, which sorts for exactly this reason. A
  // total order over the locked rows makes that impossible: the batch that gets
  // there first simply blocks the other. Sorting also cannot change the outcome,
  // since each id is processed independently and reported by id.
  // Lower-cased first (Codex gate review L13): the lock order is the database's id order, whatever case the client sent.
  const ordered = [...new Set(invoiceIds.map((id) => id.toLowerCase()))].sort();

  const numberOf = await billNumbers(companyId, ordered);

  // Budgets P5-2 (spec §3c, census finding 6): the company budget lock, when the policy is block, is
  // taken ONCE here, before the loop and outside every item savepoint. Per item it would be taken
  // after items 1..k-1's journal-number locks (deadlock against a single approve), and a savepoint
  // rolled back would release it. Held → BudgetCheckLockTimeoutError → 503 (withErrorHandler).
  // A "Login as" session is refused by every approve / Post to GL before its first read; refuse it before the gate
  // too, so it never takes (or waits on) the company budget lock (P5-2 review R4). Thrown: the whole request is 403.
  if (action !== 'cancel') await assertNotImpersonating();
  const budgetGate: BudgetGate | null = action === 'cancel' ? null : await openBudgetGate(companyId, 'take');
  const budget = budgetGate ? { channel: 'bulk' as const, lock: 'held' as const, gate: budgetGate, reason: budgetReason ?? null } : undefined;
  // PR #1703 breaker B5-6: each cancel locks its bill's POs closed by billing before the bill; across a batch that is bill 1, then
  // bill 2's POs, a cycle with a link call (PO -> bills). So every bill's POs (the PO rows only) are taken first, sorted, outside the
  // item savepoints; each bill is locked by its own cancel inside its item's savepoint (a held bill fails that item alone), which then
  // re-reads its POs closed by billing meanwhile with NOWAIT (purchaseOrderBillingClose.recheckClosedByBilling). Named limit B6-DL1:
  // POs closed by billing after the batch's start are not in the up-front set (docs/design/mcp-po-bill-links.md).
  const heldPos = action === 'cancel' ? await lockPosClosedByBilling(companyId, ordered) : undefined;

  // Every bill a cancel can get, before the first one numbers its journal (supplierPaymentPrelock).
  const busy = action === 'cancel' ? await holdBillsOneByOne(companyId, ordered) : new Set<string>();

  for (const invoiceId of ordered) {
    if (busy.has(invoiceId)) {
      held += 1;
      results.push({ invoiceId, invoiceNumber: numberOf.get(invoiceId) ?? null, ok: false, error: BILL_BUSY });
      continue;
    }
    try {
      // A person's bulk APPROVE opts in to the s16(3) late claim. Post to GL does
      // not: its bill was already approved, so already in the filed figures.
      // `warnings`: a cost-centre pick the posting dropped (gl/dimensions/costCentrePick).
      const { lateClaim, warnings, budgetWarnings, reopened, unchecked } = await withSavepoint('bulk_supplier_invoice_item', async (): Promise<typeof NOTHING> => {
        switch (action) {
          case 'approve':
            return approveSupplierInvoice(companyId, invoiceId, userId, { allowLateInputClaim: true, budget });
          case 'cancel': {
            // census-exempt(cancelSupplierInvoice, payroll-read): a ledger or return action: the payroll tables its chain reads feed a refusal or the month's ETI carry; the answer names no employee and no one person's pay
            const r = await cancelSupplierInvoice(companyId, invoiceId, userId, { heldPos });
            return { ...NOTHING, budgetWarnings: r.budgetWarnings.length > 0 ? r.budgetWarnings : undefined,
              reopened: r.reopenedPurchaseOrders, unchecked: r.uncheckedPurchaseOrders };
          }
          case 'post_gl': {
            const r = await postSupplierInvoiceToGL(companyId, invoiceId, userId, { budget });
            return { ...NOTHING, warnings: r.warnings, budgetWarnings: r.budgetWarnings };
          }
        }
        return NOTHING;
      });
      results.push({ invoiceId, invoiceNumber: numberOf.get(invoiceId) ?? null, ok: true, ...(lateClaim ? { lateClaim } : {}), ...(warnings ? { warnings } : {}),
        ...(budgetWarnings ? { budgetWarnings } : {}), ...(reopened?.length ? { reopenedPurchaseOrders: reopened } : {}),
        ...(unchecked?.length ? { uncheckedPurchaseOrders: unchecked } : {}) });
    } catch (err) {
      // R-032 L5: the session, not this id, is refused — every id would be. Answer 403.
      if (err instanceof ImpersonationForbiddenError) throw err;
      const message = itemFailureMessage(err, 'Action failed');
      log.warn('Bulk supplier invoice action failed for one id', {
        action, invoiceId, error: message,
      }, 'accounting-api');
      if (isHeldRowError(err)) held += 1;
      results.push({ invoiceId, invoiceNumber: numberOf.get(invoiceId) ?? null, ok: false, error: message, ...(err instanceof ApprovalRequiredError ? { reason: err.reason } : {}),
        ...(err instanceof BankControlError ? { reason: err.code } : {}), // step 2: e.g. IMPORTER_MAY_NOT_ALLOCATE
        ...(err instanceof BudgetExceededError ? { reason: err.code } : {}) });
      // P5-2: the item's savepoint rolled the refused approval back; its `refused` event is written now, on
      // the request transaction, in its own savepoint. Not caught: a refusal that cannot be recorded fails the batch.
      if (err instanceof BudgetExceededError && !als.getStore()?.txUnusable) {
        await withSavepoint('bulk_si_budget_event', () => recordBudgetRefusal(err));
      }

      // The savepoint's own ROLLBACK TO failed, so the connection is genuinely
      // aborted and nothing this request wrote can commit. Reporting the rows
      // that "succeeded" before it would be a lie the caller cannot detect —
      // withAuth's COMMIT is executed as ROLLBACK and still returns 200. Fail
      // the whole request instead so withErrorHandler answers 5xx.
      if (als.getStore()?.txUnusable) {
        throw new Error(
          `Bulk ${action} aborted: the transaction became unusable at ${invoiceId} `
          + `(${message}). No row in this batch was saved.`,
        );
      }
    }
  }

  // D11: every id a held row means nothing was committed: 503 + Retry-After. Mixed results keep the 200 per-item answer.
  if (held > 0 && held === results.length) {
    return respondRowHeld(res, 'These invoices are being processed by another request — retry in a moment.', 'ROW_LOCK_TIMEOUT');
  }

  const succeeded = results.filter((r) => r.ok).length;
  const failed = results.length - succeeded;

  return apiResponse.success(res, {
    action,
    total: results.length,
    succeeded,
    failed,
    results,
  });
}

export default withAuth(withErrorHandler(withCsrf(withWriteAccess(handler))));
