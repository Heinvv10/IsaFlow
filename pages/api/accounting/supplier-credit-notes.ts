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
import { withErrorHandler } from '@/lib/api-error-handler';
import { apiResponse } from '@/lib/apiResponse';
import { JOURNAL_DATE_REFUSED, withJournalDateRefusal } from '@/lib/apiJournalDate';
import { withAuth, type AuthenticatedNextApiRequest, type CompanyAuthedRequest, withWriteAccess } from '@/lib/auth';
import { withCsrf } from '@/lib/auth/withCsrf';
import { log } from '@/lib/logger';
import { VatRateDateError } from '@/lib/vat/standardRate';
import { DOCUMENT_LINE_VAT_TYPES, normaliseVatType } from '@/modules/accounting/services/shared/vatTypes';
import { lineAmount, vatDocumentTotals, vatLineAmounts, type VatLineAmounts } from '@/modules/accounting/services/shared/vatLineAmounts';
import { respondIfLockTimeout } from '@/lib/apiDocumentLock';
import {
  getCreditNotes,
  getCreditNoteById,
  createCreditNote,
  CreditNoteLinkError,
  approveCreditNote,
  cancelCreditNote,
} from '@/modules/accounting/services/ar/creditNoteService';
import type { CreditNote, CreditNoteStatus } from '@/modules/accounting/types/ar.types';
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
import { ApprovalRequiredError, describeApprovalGate } from '@/modules/accounting/services/gl/approvalGate';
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
        const approval = note.status === 'draft'
          ? await describeApprovalGate(companyId, 'supplier_credit_note', note.id) : null;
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
        description, lineItems, submitAction, glAccountId,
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
      };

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

      // W1 family (P2.1): negative/zero lines invert the CN's GL at approve.
      for (const li of lineItems) {
        if (li === null || typeof li !== 'object') return apiResponse.badRequest(res, 'Each line item must be an object');
        if (!(Number(li.quantity) > 0)) {
          return apiResponse.badRequest(res, 'Line quantities must be positive');
        }
        if (Number(li.unitPrice) < 0) {
          return apiResponse.badRequest(res, 'Line unit prices cannot be negative');
        }
        // NaN passes both tests above, and Infinity the first: either would throw in the pricing below (a 500).
        if (typeof li.quantity !== 'number' || typeof li.unitPrice !== 'number'
            || !Number.isFinite(li.quantity) || !Number.isFinite(li.unitPrice)
            || Math.abs(li.quantity) >= 1e12 || Math.abs(li.unitPrice) >= 1e12) {
          return apiResponse.badRequest(res, 'Line quantities and unit prices must be numbers');
        }
        // credit_notes.subtotal is numeric(15,2): a line that large overflows the INSERT (22003, a 500).
        if (li.quantity * li.unitPrice >= 1e12) return apiResponse.badRequest(res, 'A line amount is too large');
      }

      // VAT per line, by the line's VAT type at the rate of the credit date (shared/vatLineAmounts). A line naming
      // no type is standard, as every line was before the type was read.
      const vatTypes = lineItems.map((li) => (li.vatType == null ? 'standard' : normaliseVatType(li.vatType)));
      const badLine = vatTypes.findIndex((t) => !t || !(DOCUMENT_LINE_VAT_TYPES as readonly string[]).includes(t));
      if (badLine >= 0) {
        return apiResponse.badRequest(res, `Line ${badLine + 1}: unknown VAT type. Use one of ${DOCUMENT_LINE_VAT_TYPES.join(', ')}.`);
      }
      let lines: VatLineAmounts[];
      try {
        lines = lineItems.map((li, i) => vatLineAmounts(lineAmount(li.quantity, li.unitPrice), vatTypes[i]!, creditDate));
      } catch (err) {
        if (err instanceof VatRateDateError) return apiResponse.badRequest(res, 'creditDate must be a date (YYYY-MM-DD)');
        throw err;
      }
      const totals = vatDocumentTotals(lines);
      // numeric(15,2): many lines each under the line cap can still overflow the note's own columns.
      if (totals.total >= 1e13) return apiResponse.badRequest(res, 'The credit note total is too large');
      // The header has one rate column: the rate of the note's rated lines, 0 when it has none. On a note mixing
      // rated and unrated lines tax_amount is NOT tax_rate × subtotal, so readers that print the rate beside the
      // VAT label go through vatTotalLabel, and the journal posts tax_amount.
      const taxRate = Math.max(0, ...lines.map((l) => l.ratePct));

      const note = await createCreditNote(companyId, {
        type: 'supplier',
        supplierId,
        supplierInvoiceId: supplierInvoiceId || undefined,
        creditDate,
        reason: description || reference || undefined,
        subtotal: totals.subtotal,
        taxRate,
        taxAmount: totals.vat,
        projectId: undefined,
        glAccountId: glAccountId || undefined,
      }, userId);

      // Auto-post if requested
      if (submitAction === 'post') {
        // The same Approve as the pre-write refusal above, asked again where the approval happens (the census sees only this one dominate).
        await assertMayApprove(companyId, userId, 'suppliers', 'supplier credit notes');
        let posted: CreditNote;
        try {
          // Not wrapped: the note was created above, so a window refusal stays the 500 that rolls both back.
          posted = await approveCreditNote(companyId, note.id, userId, { autoApply: 'fifo' });
        } catch (err) {
          // R-035: the draft above STAYS — a 409 is committed by withAuth, and
          // the gate refuses before approveCreditNote writes anything — so the
          // answer names it for the client to submit for approval. Left to the
          // catch below it was a 500, which rolled the draft back with it.
          if (!(err instanceof ApprovalRequiredError)) throw err;
          return apiResponse.conflict(res, err.message, {
            reason: err.reason, requiredRole: err.requiredRole, requestId: err.requestId, creditNoteId: note.id,
          });
        }
        log.info('Supplier credit note created and posted', { id: posted.id }, 'accounting-api');
        // The bills this note actually settled — see the same note in
        // credit-notes-action: the link does not say where the money went.
        return apiResponse.created(res, {
          ...posted,
          applied_to_invoice_ids: (await listCreditNoteAllocations(companyId, posted.id))
            .map((l) => ({ invoice_id: l.invoiceId, amount: l.amount })),
        });
      }

      log.info('Supplier credit note created as draft', { id: note.id }, 'accounting-api');
      return apiResponse.created(res, note);
    } catch (err) {
      if (respondIfImpersonationForbidden(res, err)) return;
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
      const { id, action, autoApply } = req.body as { id?: string; action?: string; autoApply?: string };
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
        const posted = await withJournalDateRefusal(res, () => approveCreditNote(companyId, id, userId, { autoApply: parsedAutoApply }));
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

export default withAuth(withErrorHandler(withCsrf(withWriteAccess(handler as never))));
