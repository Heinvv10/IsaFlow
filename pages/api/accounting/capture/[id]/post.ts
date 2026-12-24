/**
 * POST /api/accounting/capture/[id]/post
 * Runs the AI invoice pipeline for the capture event, then marks it posted.
 */

import type { NextApiResponse } from 'next';
import { withErrorHandler } from '@/lib/api-error-handler';
import { respondIfLockTimeout } from '@/lib/apiDocumentLock';
import { apiResponse, ErrorCode } from '@/lib/apiResponse';
import { withAuth, withWriteAccess, type CompanyAuthedRequest } from '@/lib/auth';
import { withCsrf } from '@/lib/auth/withCsrf';
import { log } from '@/lib/logger';
import { sql } from '@/lib/neon';
import {
  validatePipelineInput,
  matchSupplierFromExtraction,
  buildInvoiceFromExtraction,
  determineApprovalRoute,
  computePipelineConfidence,
  type PipelineThresholds,
} from '@/modules/accounting/services/core/aiInvoicePipelineService';
import type { ExtractedDocument } from '@/modules/accounting/types/documentCapture.types';
import { refusesUnattendedApproval } from '@/modules/accounting/services/core/unattendedPostingGate';
import { mayApproveSupplierInvoices } from '@/modules/accounting/services/ap/billApprovePermission';
import { recordApproveWithheld } from '@/modules/accounting/services/core/approvePermission';
import { capturePostBody } from '@/modules/accounting/services/capture/capturePostResponse';
import { decide } from '@/modules/accounting/services/capture/autoPublishGateService';
import { raiseUnattendedApproval, unattendedBillStatus } from '@/modules/accounting/services/gl/approvalUnattended';
import { isCaptureEventPostable } from '@/modules/accounting/services/capture/captureEventLock';
import { computeFingerprint } from '@/modules/accounting/services/capture/captureDeduplicationService';
import { extractedBillDueDate, insertCaptureBillLines, planCaptureBillLines } from '@/modules/accounting/services/capture/captureBillLines';
import {
  runCapturePostFollowUps,
  type PublishedDecision,
} from '@/modules/accounting/services/capture/capturePostFollowUps';
import { respondCapturedDocumentRefusal } from '@/modules/accounting/services/capture/capturePostingClaim';
import {
  CAPTURED_DOCUMENT_REFUSAL_MESSAGE,
  claimCapturedDocumentForPosting,
  lockCaptureEventForPosting,
  refusalForPosting,
} from '@/modules/accounting/services/capture/captureRowLock';

type Row = Record<string, unknown>;

const DEFAULT_THRESHOLDS: PipelineThresholds = {
  autoApproveConfidence: 0.95,
  routeApprovalConfidence: 0.85,
  highValueAmount: 100000,
  lowValueAutoApproveAmount: 5000,
};

async function handler(req: CompanyAuthedRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    return apiResponse.methodNotAllowed(res, req.method ?? '', ['POST']);
  }

  const { companyId } = req;
  const userId = req.user?.id ?? '';
  const eventId = req.query.id as string;

  if (!eventId) return apiResponse.badRequest(res, 'eventId is required');

  // Load event + document, holding BOTH rows for the rest of the request.
  //
  // This is the only posting button in the product (capture/inbox.tsx), and it
  // read no document state at all: it selected `ce.status` and stamped
  // `captured_documents.status = 'matched'` at the end, so a receipt already
  // turned into a GL journal by receipt-to-journal could be posted again here
  // as an auto-approved supplier invoice carrying the same tax_amount — one
  // slip, the same input VAT in the VAT201 twice, no concurrency in it. The
  // event lock is also what makes the status refusal below meaningful (R-058):
  // two concurrent requests both read a postable status and both INSERT a
  // supplier_invoice. Nothing is written yet, so contention on either row is a
  // retryable 409 — the contract R-058 gave this route.
  let event;
  try {
    event = await lockCaptureEventForPosting(companyId, eventId);
  } catch (err) {
    if (respondIfLockTimeout(res, err)) return;
    throw err;
  }

  if (!event) {
    return apiResponse.notFound(res, 'Capture event', eventId);
  }

  // Postable is an ALLOW-list (`captureEventLock.ts`), not `status === 'posted'`.
  // Naming one value left every OTHER terminal state postable: a user could
  // discard a captured document and then post it anyway, with no race at all.
  if (!isCaptureEventPostable(event.eventStatus)) {
    return apiResponse.badRequest(
      res,
      event.eventStatus === 'posted'
        ? 'Event already posted'
        : `Event cannot be posted from status '${event.eventStatus}'`,
    );
  }

  const readRefusal = refusalForPosting({
    status: event.documentStatus,
    posted_at: event.documentPostedAt,
  });
  if (readRefusal) {
    return apiResponse.badRequest(res, CAPTURED_DOCUMENT_REFUSAL_MESSAGE[readRefusal]);
  }

  if (!event.extractedData) {
    return apiResponse.badRequest(res, 'Document has no extracted data — extraction may still be in progress');
  }

  const documentId = event.documentId;
  const extracted = event.extractedData as ExtractedDocument;

  // Validate
  const validation = validatePipelineInput(extracted);
  if (!validation.valid) {
    return apiResponse.badRequest(res, `Validation failed: ${validation.errors.join(', ')}`);
  }

  // Match supplier
  const suppliers = await sql`
    SELECT id, name, vat_number FROM suppliers WHERE company_id = ${companyId} AND is_active = true AND deleted_at IS NULL
  ` as Row[];

  const supplierMatch = matchSupplierFromExtraction(
    extracted,
    suppliers.map((s) => ({ id: s.id as string, name: s.name as string })),
  );

  if (!supplierMatch) {
    return apiResponse.success(res, {
      status: 'manual_review',
      reason: `No matching supplier found for "${extracted.vendorName}"`,
      extractedVendor: extracted.vendorName,
      confidence: 0,
    });
  }

  const invoiceInput = buildInvoiceFromExtraction(extracted, supplierMatch.supplierId);
  const pipelineConfidence = computePipelineConfidence(extracted, supplierMatch);

  // The VAT segment comes from the SUPPLIER RECORD, never from the OCR'd
  // `extracted.vendorVatNumber`. Every other producer of duplicate_fingerprint
  // — ai-invoice-pipeline, supplierInvoiceService, migrationApService,
  // recurringTransactionService, sageSupplierInvoiceImportService, and
  // migrations 412 and 670 — reads `suppliers.vat_number`. Calling the same
  // helper with a different argument produces a different string, so this route
  // stored fingerprints the lookup could not match and 670 would rewrite away
  // from what the next capture of the same bill computes: the exact-match step
  // missed and the bill was accrued twice. The supplier row is also the
  // stronger identity — it is what the invoice is booked against, whereas the
  // document's VAT number is a per-scan extraction that varies with OCR quality
  // and is absent on documents that do not print one.
  const supplierVatNumber =
    (suppliers.find((s) => s.id === supplierMatch.supplierId)?.vat_number as string | null | undefined) ?? null;

  // Auto-publish gate: duplicate check + rule evaluation
  const gateDecision = await decide({
    companyId,
    supplierId: supplierMatch.supplierId,
    invoiceNumber: invoiceInput.invoiceNumber ?? null,
    totalAmount: invoiceInput.totalAmount,
    invoiceDate: invoiceInput.invoiceDate,
    vatNumber: supplierVatNumber,
    extractionConfidence: pipelineConfidence,
  });

  if (gateDecision.outcome === 'duplicate_blocked') {
    await sql`
      UPDATE capture_events
      SET status = 'failed', error = 'duplicate', updated_at = NOW()
      WHERE id = ${eventId}::uuid AND company_id = ${companyId}
    `;
    log.info('Capture blocked: duplicate invoice', { eventId, hit: gateDecision.hit }, 'capture-post');
    return apiResponse.error(res, ErrorCode.CONFLICT, 'Duplicate invoice detected', { hit: gateDecision.hit });
  }

  // A refund booked as a supplier invoice reverses the entry, and a document
  // whose own text prints more than one total approves a figure nobody chose:
  // measured on the k076 corpus, three mixed-basket slips were auto-approved
  // here at R230.00 against a payable of R253.00 — a WORSE figure than the
  // reader this branch replaced produced. Neither may go through unattended,
  // nor may figures the regex/OCR fallback recovered (K-072 round 14 policy),
  // and all three override `auto_publish`, whose rules judge the supplier and
  // the duplicate history rather than whether the amount is legible.
  // Nor a bill whose lines or amounts need checking (needsVatReview), whatever the supplier's rule says.
  const unattendedRefused = refusesUnattendedApproval(extracted) || invoiceInput.needsVatReview === true;
  const pipelineRoute = determineApprovalRoute(pipelineConfidence, invoiceInput.totalAmount, DEFAULT_THRESHOLDS);
  // #1656: a bill this would approve, posted by a person without Suppliers & AP Approve: draft + manual review, said and audited.
  const approveWithheld = !unattendedRefused && (gateDecision.outcome === 'auto_publish' || pipelineRoute === 'auto_approve')
    && !(await mayApproveSupplierInvoices(companyId, userId));
  const approvalRoute = unattendedRefused || approveWithheld ? 'manual_review' : pipelineRoute;
  const invoiceStatus = unattendedRefused || approveWithheld
    ? 'draft'
    : gateDecision.outcome === 'auto_publish' ? 'approved' : (approvalRoute === 'auto_approve' ? 'approved' : 'draft');
  // R-035 (B1): under an enforced approval rule an auto-approval becomes a draft plus a request.
  const approval = await unattendedBillStatus(companyId, invoiceStatus === 'approved', invoiceInput.totalAmount);
  const linePlan = await planCaptureBillLines( // R-131: lines or a refusal, before the claim so a 4xx commits nothing
    companyId, invoiceInput, extracted.lineItems?.length ?? 0, event.resolvedGlAccountId, gateDecision.rule);
  if ('refusal' in linePlan) return apiResponse.badRequest(res, linePlan.refusal);

  // Claim the document BEFORE the first ledger write, and AFTER the
  // duplicate-blocked branch above — that branch answers 409 having written the
  // event's 'failed' stamp, and `withAuth` COMMITs on a 4xx, so claiming any
  // earlier would leave a blocked document marked posted and unrecoverable.
  //
  // This is the last point at which a 4xx is safe here: everything above is a
  // SELECT or a pure function, and a refusal matched no row.
  const claimRefusal = await claimCapturedDocumentForPosting(companyId, documentId, null, { spend: 'invoice' });
  if (claimRefusal) {
    return respondCapturedDocumentRefusal(res, claimRefusal);
  }

  // ONE producer of duplicate_fingerprint, never an inline expression. This
  // route used to build the string in the INSERT itself, and the total was a JS
  // number bound as a parameter and cast to text there: it rendered `115`, not
  // the NUMERIC(15,2) column's `115.00`, so every
  // bill captured through this route stored a fingerprint that findDuplicate's
  // exact-match step (which calls computeFingerprint) could never match, and
  // the same bill posted a second accrual journal against the payable control
  // account. Migration 670 canonicalises the stored column once; this keeps it
  // canonical from here on.
  const captureFingerprint = computeFingerprint(
    supplierVatNumber,
    invoiceInput.invoiceNumber ?? null,
    invoiceInput.totalAmount,
  );

  const { dueDate, source: dueDateSource } = await extractedBillDueDate(companyId, supplierMatch.supplierId, invoiceInput); // the scan's terms rank last
  // Create supplier invoice.
  const [invoice] = await sql`
    INSERT INTO supplier_invoices (
      company_id, invoice_number, supplier_id, invoice_date, due_date, due_date_source,
      subtotal, tax_rate, tax_amount, total_amount, payment_terms,
      reference, status, created_by, notes,
      duplicate_fingerprint, source_document_id
    ) VALUES (
      ${companyId}, ${invoiceInput.invoiceNumber}, ${supplierMatch.supplierId}::uuid,
      ${invoiceInput.invoiceDate}::date, ${dueDate}::date, ${dueDateSource},
      ${invoiceInput.subtotal ?? invoiceInput.totalAmount - invoiceInput.taxAmount}, ${invoiceInput.taxRate},
      ${invoiceInput.taxAmount}, ${invoiceInput.totalAmount},
      ${invoiceInput.paymentTerms ?? null}, ${invoiceInput.reference ?? null},
      ${approval.status}, ${userId}, ${invoiceInput.notes ?? null},
      ${captureFingerprint}, ${documentId}::uuid
    )
    RETURNING id, invoice_number, status
  ` as Row[];

  if (!invoice) return apiResponse.internalError(res, null, 'Failed to create invoice');
  if (approveWithheld) {
    await recordApproveWithheld({ companyId, userId, module: 'suppliers', entityType: 'supplier_invoice', entityId: String(invoice.id),
      entityRef: invoice.invoice_number == null ? null : String(invoice.invoice_number), path: 'capture_post' });
  }
  const slip = await insertCaptureBillLines(invoice.id as string, linePlan.lines); // before: requestApproval's digest (mig 708) hashes them

  // Record coding for the learning loop (both auto_publish and route_review paths).
  // At this point gateDecision is guaranteed to be auto_publish | route_review
  // (duplicate_blocked returned early above).
  const publishedDecision = gateDecision as PublishedDecision;
  // census-exempt(runCapturePostFollowUps, posting): a bill the person may not approve is stored draft (approveWithheld), so the follow-ups settle nothing. captureApprovePermission
  const { provisionalAttach, threeWayMatch } = await runCapturePostFollowUps({
    companyId,
    userId,
    eventId,
    documentId,
    invoiceId: invoice.id as string,
    invoiceStatus: String(invoice.status),
    supplierId: supplierMatch.supplierId,
    supplierName: supplierMatch.supplierName,
    vendorVatNumber: extracted.vendorVatNumber,
    totalAmount: invoiceInput.totalAmount,
    invoiceDate: invoiceInput.invoiceDate,
    decision: publishedDecision,
    slip,
  });
  const approvalRequest = approval.gated // after the attach, which may re-plan inherited dimensions (P5-2b): binds their digest
    ? await raiseUnattendedApproval(companyId, 'supplier_invoice', invoice.id as string, userId) : null;

  const finalStatus = provisionalAttach.settlementRefused ? 'draft' : invoice.status; // R-127: withdrawn auto-approval
  const finalRoute = provisionalAttach.settlementRefused ? 'manual_review' : approvalRoute;
  return apiResponse.success(res, capturePostBody({
    invoice, status: finalStatus, supplierMatch, pipelineConfidence, approvalRoute: finalRoute, warnings: validation.warnings,
    decision: publishedDecision, approveWithheld, followUps: { provisionalAttach, threeWayMatch },
    approvalRequired: approval.gated, approvalRequest,
  }));
}

export default withAuth(withErrorHandler(withCsrf(withWriteAccess(handler as Parameters<typeof withWriteAccess>[0]))));
