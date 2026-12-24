/**
 * Supplier Credit Notes API
 * GET  /api/accounting/supplier-credit-notes          - List supplier credit notes
 * GET  /api/accounting/supplier-credit-notes?id=UUID  - Get one supplier credit note and, while it
 *   is a draft, its derived approval state (R-035)
 * POST /api/accounting/supplier-credit-notes          - Create draft supplier credit note
 * PATCH /api/accounting/supplier-credit-notes         - Update status (post / reverse)
 */

import { SupplierCreditNoteRefusal } from '@/modules/accounting/services/ap/supplierCreditNoteRules';
import type { NextApiResponse } from 'next';
import { keepIdempotentAnswer, withHttpIdempotency } from '@/lib/idempotency/withHttpIdempotency';
import { withErrorHandler } from '@/lib/api-error-handler';
import { apiResponse } from '@/lib/apiResponse';
import { JOURNAL_DATE_REFUSED, withJournalDateRefusal } from '@/lib/apiJournalDate';
import { withAuth, type AuthenticatedNextApiRequest, type CompanyAuthedRequest, withWriteAccess } from '@/lib/auth';
import { withCsrf } from '@/lib/auth/withCsrf';
import { log } from '@/lib/logger';
import { respondIfLockTimeout } from '@/lib/apiDocumentLock';
import { supplierBillKind } from '@/modules/accounting/services/ap/supplierOpeningBill';
import { approvedNoteVatMoved } from '@/modules/accounting/services/ap/supplierCreditNoteRules';
import { priceSupplierCreditLines } from '@/modules/accounting/services/ap/supplierCreditNoteLines';
import {
  OpenBillsChangedError, approveAsPreviewed, createAndPostAsPreviewed, parseExpectedApplication,
} from '@/modules/accounting/services/ap/supplierCreditNotePreview';
import {
  getCreditNotes,
  getCreditNoteById,
  createCreditNote,
  CreditNoteLinkError,
  cancelCreditNote,
} from '@/modules/accounting/services/ar/creditNoteService';
import type { CreditNoteStatus } from '@/modules/accounting/types/ar.types';
import {
  CREDIT_NOTE_AUTO_APPLY,
  listCreditNoteAllocations,
  parseCreditNoteAutoApply,
} from '@/modules/accounting/services/shared/creditNoteFifo';
import { getPeriodStatusForDate } from '@/modules/accounting/services/gl/periodStatusService';
import { ClosedFiscalPeriodError } from '@/modules/accounting/services/gl/journalEntryPostingGuards';
import { VatPeriodLockedError } from '@/modules/accounting/services/gl/journalVatLockGuard';
import { ReversalBeforeOriginalError } from '@/modules/accounting/services/gl/journalEntryReversalDate';
import { assertNotImpersonating, respondIfImpersonationForbidden } from '@/lib/auth/impersonationGuard';
import { describeApprovalGate } from '@/modules/accounting/services/gl/approvalGate';
import { respondIfApprovalRequired } from '@/modules/accounting/services/gl/approvalGateResponse';
import { isDimensionRefusal } from '@/modules/accounting/services/gl/dimensions/dimensionTypes';
import { CreditNoteDimensionRefusal } from '@/modules/accounting/services/ar/creditNoteHeaderTags';
import { MirroredNoteVatRefusal } from '@/modules/accounting/services/ap/supplierCreditNoteMirrorApprove';
import { BillLineAccountRefusal } from '@/modules/accounting/services/ap/billLineAccountGuard';
import { respondIfJournalHasLiveBankLine } from '@/lib/apiJournalLiveBankLine';
import { respondIfApprovePermissionRefused } from '@/modules/accounting/services/core/approvePermissionResponse';
import { approveRefusedMessage, assertMayApprove, mayApprove } from '@/modules/accounting/services/core/approvePermission';

/** A real calendar date written YYYY-MM-DD; anything else is left to the date validation below, not the period lookup's cast. */
function isRealIsoDate(v: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

const KEEP_NOT_SAVED = 'The choice to keep it on the supplier\'s account was not saved: choose it again when you post.';

const shownJournal = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);

async function handler(req: AuthenticatedNextApiRequest, res: NextApiResponse) {
  const { companyId } = req as CompanyAuthedRequest;
  const userId = req.user.id;

  // ─── GET ──────────────────────────────────────────────────────────────────
  if (req.method === 'GET') {
    try {
      const { id, status, limit, offset } = req.query;
      if (id) {
        const note = await getCreditNoteById(companyId, id as string);
        if (!note) return apiResponse.notFound(res, 'Supplier Credit Note', id as string);
        if (note.type !== 'supplier') return apiResponse.notFound(res, 'Supplier Credit Note', id as string);
        // R-035: the derived approval state, while the note can still be posted.
        let approval = note.status === 'draft'
          ? await describeApprovalGate(companyId, 'supplier_credit_note', note.id) : null;
        // The bill moved under an approval: posting would ask for a new one, so the page offers to submit.
        if (approval?.state === 'approved' && await approvedNoteVatMoved(companyId, note.id) !== null) approval = { ...approval, state: 'stale' };
        return apiResponse.success(res, { ...note, approval });
      }
      const result = await getCreditNotes(companyId, {
        type: 'supplier',
        status: status as CreditNoteStatus | undefined,
        limit: limit ? Number(limit) : undefined,
        offset: offset ? Number(offset) : undefined,
      });
      return apiResponse.success(res, result);
    } catch (err) {
      log.error('supplier-credit-notes GET failed', { error: err }, 'accounting-api');
      return apiResponse.internalError(res, err, 'Failed to get supplier credit notes');
    }
  }

  // ─── POST ─────────────────────────────────────────────────────────────────
  if (req.method === 'POST') {
    try {
      const {
        supplierId, supplierInvoiceId, creditDate, reference,
        description, lineItems, submitAction, glAccountId, autoApply, journalFingerprint,
      } = req.body as {
        supplierId?: string;
        supplierInvoiceId?: string;
        /** 892: the account credited when no linked bill's legs can take it; default_expense when omitted. */
        glAccountId?: string;
        creditDate?: string;
        reference?: string;
        description?: string;
        lineItems?: Array<{ description: string; quantity: number; unitPrice: number; vatType?: unknown }>;
        notes?: string;
        submitAction?: 'draft' | 'post';
        /** `expectedApplication` is optional: sent, posting applies exactly that or nothing; left out, it applies what is open. */
        /** On 'post': what the credit lowers. Missing is 'fifo' (open bills oldest first; a named bill only); 'none' keeps it on account. */
        autoApply?: string;
        /** On 'post': the preview's `journalFingerprint`; another journal is refused. Optional. */
        journalFingerprint?: string;
      };
      const parsedOnCreate = autoApply === undefined ? 'fifo' as const : parseCreditNoteAutoApply(autoApply);
      if (parsedOnCreate === null) return apiResponse.badRequest(res, `autoApply must be one of: ${CREDIT_NOTE_AUTO_APPLY.join(', ')}`);

      // R-032 L5: create-and-post is a posting; refuse it before the draft is written.
      if (submitAction === 'post') await assertNotImpersonating();
      // #1656 (review of #1670, M1): and so is the Approve it takes: refused before the draft is written, so a refused
      // create-and-post leaves nothing behind for a retry to duplicate.
      if (submitAction === 'post' && !(await mayApprove(companyId, userId, 'suppliers'))) {
        return apiResponse.forbidden(res, approveRefusedMessage('suppliers', 'supplier credit notes'));
      }
      if (!supplierId) return apiResponse.badRequest(res, 'supplierId is required');
      if (!creditDate) return apiResponse.badRequest(res, 'creditDate is required');
      // Create-and-post into a period that is not open is refused here, before the draft is written: a 4xx after the
      // draft would be committed (withAuth) and leave it behind, a 5xx would roll back but hide the reason. A date no
      // period covers passes: posting creates its fiscal year.
      if (submitAction === 'post' && isRealIsoDate(creditDate) && (await getPeriodStatusForDate(companyId, creditDate)) === 'closed') {
        return apiResponse.badRequest(res, 'The credit date is in a closed fiscal period, so the credit note cannot be posted and nothing was saved. Choose a date in an open period, or save it as a draft.');
      }
      if (!lineItems || lineItems.length === 0) return apiResponse.badRequest(res, 'At least one line item is required');

      const priced = priceSupplierCreditLines(lineItems, creditDate);
      if ('error' in priced) return apiResponse.badRequest(res, priced.error);
      const expected = parseExpectedApplication((req.body as { expectedApplication?: unknown }).expectedApplication);
      if (expected === 'invalid') return apiResponse.badRequest(res, 'expectedApplication must be a list of { invoiceId, amount }');
      // An opening balance's VAT is for the person to choose: no line is priced as standard by default.
      if (supplierInvoiceId && lineItems.some((l: { vatType?: unknown }) => !l.vatType)
        && await supplierBillKind(companyId, String(supplierInvoiceId)) === 'opening') {
        return apiResponse.badRequest(res, 'This bill came in as an opening balance: choose the VAT type on every line.');
      }

      const input = {
        type: 'supplier' as const,
        supplierId,
        supplierInvoiceId: supplierInvoiceId || undefined,
        creditDate,
        reason: description || reference || undefined,
        subtotal: priced.subtotal,
        taxRate: priced.taxRate,
        taxAmount: priced.vat,
        projectId: undefined,
        glAccountId: glAccountId || undefined,
      };

      // Auto-post if requested
      if (submitAction === 'post') {
        // The same Approve as the pre-write refusal above, asked again where the approval happens (the census sees only this one dominate).
        await assertMayApprove(companyId, userId, 'suppliers', 'supplier credit notes');
        const result = await createAndPostAsPreviewed(companyId, userId, input, expected, parsedOnCreate, shownJournal(journalFingerprint), lineItems.length);
        // R-035: the draft STAYS — a 409 is committed by withAuth — so the answer names it for the client to submit for approval.
        if ('approval' in result) {
          const { approval, note } = result;
          const lost = parsedOnCreate === 'none' ? ` ${KEEP_NOT_SAVED}` : '';
          keepIdempotentAnswer(res); // the draft is committed: a resend must get this answer, not raise a second one
          return apiResponse.conflict(res, `${approval.message}${lost}`, {
            reason: approval.reason, requiredRole: approval.requiredRole, requestId: approval.requestId, creditNoteId: note.id,
          });
        }
        const { posted } = result;
        log.info('Supplier credit note created and posted', { id: posted.id }, 'accounting-api');
        // The bills this note actually settled — see the same note in
        // credit-notes-action: the link does not say where the money went.
        return apiResponse.created(res, {
          ...posted,
          applied_to_invoice_ids: (await listCreditNoteAllocations(companyId, posted.id))
            .map((l) => ({ invoice_id: l.invoiceId, amount: l.amount })),
        });
      }

      const note = await createCreditNote(companyId, input, userId, undefined, lineItems.length);
      log.info('Supplier credit note created as draft', { id: note.id }, 'accounting-api');
      return apiResponse.created(res, note);
    } catch (err) {
      if (respondIfImpersonationForbidden(res, err)) return;
      if (err instanceof OpenBillsChangedError) return apiResponse.conflict(res, err.message, { reason: 'OPEN_BILLS_CHANGED' });
      // Numbering the note (and, on 'post', its journal) waits on the company+year number lock (migration 858).
      if (respondIfLockTimeout(res, err)) return;
      // Before any write: a supplier or bill the note may not name (FX PR0 adds a foreign bill).
      if (err instanceof CreditNoteLinkError) return apiResponse.badRequest(res, err.message);
      // 892, before any write: the note's own account (bill-line rule), header CC1/CC2/BU on a linked note.
      if (err instanceof BillLineAccountRefusal || err instanceof CreditNoteDimensionRefusal || err instanceof SupplierCreditNoteRefusal) {
        return apiResponse.badRequest(res, err.message, { code: err.code });
      }
      log.error('supplier-credit-notes POST failed', { error: err }, 'accounting-api');
      return apiResponse.internalError(res, err, 'Failed to create supplier credit note');
    }
  }

  // ─── PATCH ────────────────────────────────────────────────────────────────
  if (req.method === 'PATCH') {
    try {
      const { id, action, autoApply, journalFingerprint } = req.body as { id?: string; action?: string; autoApply?: string; journalFingerprint?: unknown };
      // Refused rather than coerced: a caller that meant to keep the credit on
      // account must not have it spent by a typo. See creditNoteFifo.
      const parsedAutoApply = autoApply === undefined ? 'fifo' as const : parseCreditNoteAutoApply(autoApply);
      if (parsedAutoApply === null) {
        return apiResponse.badRequest(res, `autoApply must be one of: ${CREDIT_NOTE_AUTO_APPLY.join(', ')}`);
      }
      if (!id) return apiResponse.badRequest(res, 'id is required');
      if (!action) return apiResponse.badRequest(res, 'action is required');

      const existing = await getCreditNoteById(companyId, id);
      if (!existing) return apiResponse.notFound(res, 'Supplier Credit Note', id);
      if (existing.type !== 'supplier') return apiResponse.notFound(res, 'Supplier Credit Note', id);

      if (action === 'post') {
        await assertMayApprove(companyId, userId, 'suppliers', 'supplier credit notes'); // #1656: pre-write (403)
        const expected = parseExpectedApplication((req.body as { expectedApplication?: unknown }).expectedApplication);
        if (expected === 'invalid') return apiResponse.badRequest(res, 'expectedApplication must be a list of { invoiceId, amount }');
        const posted = await withJournalDateRefusal(res, () => approveAsPreviewed(companyId, id, userId, { autoApply: parsedAutoApply }, expected, shownJournal(journalFingerprint)));
        if (posted === JOURNAL_DATE_REFUSED) return;
        return apiResponse.success(res, {
          ...posted,
          applied_to_invoice_ids: (await listCreditNoteAllocations(companyId, posted.id))
            .map((l) => ({ invoice_id: l.invoiceId, amount: l.amount })),
        });
      }

      if (action === 'reverse') {
        await assertMayApprove(companyId, userId, 'suppliers', 'supplier credit notes'); // #1656 (round 3): cancelling reverses the note's journal, as 'post' approves it (403)
        // census-exempt(cancelCreditNote, payroll-read): a ledger or return action: the payroll tables its chain reads feed a refusal or the month's ETI carry; the answer names no employee and no one person's pay
        const reversed = await withJournalDateRefusal(res, () => cancelCreditNote(companyId, id, userId));
        if (reversed === JOURNAL_DATE_REFUSED) return;
        return apiResponse.success(res, reversed);
      }

      return apiResponse.badRequest(res, `Unknown action: ${action}. Valid: post, reverse`);
    } catch (err) {
      if (respondIfJournalHasLiveBankLine(res, err)) return; // a live bank line books the journal: 400, pre-write
      // 'reverse' (cancelCreditNote): the refusal comes from dating the
      // reversal (resolveReversalDateDetailed) BEFORE reverseJournalEntry
      // claims anything, and the cancel's only earlier statements are the
      // credit-note row lock and reads — so this 4xx commits nothing. 'post'
      // (approveCreditNote) refuses in createJournalEntry before its draft,
      // after only reads of the note.
      if (respondIfImpersonationForbidden(res, err)) return;
      if (err instanceof OpenBillsChangedError) return apiResponse.conflict(res, err.message, { reason: 'OPEN_BILLS_CHANGED' });
      // R-035: 'post' refused by the approval gate, under the row lock and before any write.
      if (respondIfApprovalRequired(res, err)) return;
      if (respondIfApprovePermissionRefused(res, err)) return; // #1656: no Suppliers & AP Approve, pre-write
      // A period that is not open refuses the post (assertCreditNoteCanPost / postJournalEntry): the user's fix, not a 500.
      if (err instanceof ClosedFiscalPeriodError || err instanceof VatPeriodLockedError || err instanceof ReversalBeforeOriginalError || isDimensionRefusal(err)) {
        return apiResponse.badRequest(res, err.message);
      }
      // 892: 'post' re-checks the note's own account and its header tags under the row lock, before any write;
      // 988: and a mirror_bill note against its bill's standing VAT, under the bill's key, before any write.
      if (err instanceof BillLineAccountRefusal || err instanceof CreditNoteDimensionRefusal || err instanceof MirroredNoteVatRefusal
        || err instanceof SupplierCreditNoteRefusal) {
        return apiResponse.badRequest(res, err.message, { code: err.code });
      }
      // 'reverse' runs under the credit-note cancel's flow lock budget (D8 round 10): 503 + Retry-After.
      if (respondIfLockTimeout(res, err)) return;
      log.error('supplier-credit-notes PATCH failed', { error: err }, 'accounting-api');
      return apiResponse.internalError(res, err, 'Failed to update supplier credit note');
    }
  }

  return apiResponse.methodNotAllowed(res, req.method ?? 'UNKNOWN', ['GET', 'POST', 'PATCH']);
}

// A resend under the same Idempotency-Key answers with the first result: a lost answer never books a second note, also when the
// bill is paid or the credit stays on account (nothing about the bills would differ then). Refusals are pre-write or in a
// savepoint; the one answer that commits a write and is not a 2xx, the draft an approval rule holds, is kept (keepIdempotentAnswer).
// The wrapper goes around POST only: it replays by body, so a GET under a reused key would get another note's answer.
const once = withHttpIdempotency('supplier-credit-notes', handler as never) as unknown as typeof handler;
const routed: typeof handler = (req, res) => (req.method === 'POST' ? once(req, res) : handler(req, res));

export default withAuth(withErrorHandler(withCsrf(withWriteAccess(routed as never))));
