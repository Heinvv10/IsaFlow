/**
 * A captured document's CONTENT identity (R-088): the same slip uploaded twice,
 * or forwarded by email and again by WhatsApp, is two `captured_documents`
 * rows with one `raw_bytes_sha256`.
 *
 * The posting claim (`capturePostingClaim.ts`) and the row locks
 * (`captureRowLock.ts`) are keyed on the ROW, so they stop a double-click on
 * one document and never meet the second upload: measured, one slip uploaded
 * three times posted three journals and a R3 450 bank credit for a R1 150
 * receipt. No marker rule (COPY / REPRINT) can close that, because the copy is
 * byte-identical to the original.
 *
 * The upload itself is never blocked — a copy is ordinary evidence and may be
 * attached, viewed or discarded. Only POSTING a copy of a posted document is
 * refused, and only when the original's claim is still standing: reversing
 * its journal, cancelling its invoice or rejecting its claim releases
 * `posted_at` (`capturePostingClaimRelease.ts`), and the copy becomes postable.
 *
 * A NULL hash matches nothing. Rows ingested before the legacy upload recorded
 * one carry no identity, and inventing one would refuse unrelated documents.
 * The index behind the lookup (`idx_captured_documents_sha_company`,
 * migration 436) is deliberately NON-unique: production already holds copies,
 * and a copy must still be storable.
 */

import { sql } from '@/lib/neon';
import type { DbRow } from '@/lib/neon';

/** The posted document a candidate is a copy of, and how an operator can undo what it produced. */
export interface PostedContentCopy {
  id: string;
  fileName: string;
  /** The sentence telling the operator what to do — named for the state the original's output is in. */
  remedy: string;
}

/** The statuses of the live ledger rows the original produced (K-072's three liveness predicates). */
export interface CopyOutputs {
  journals: string[];
  invoices: string[];
  claims: string[];
}

/**
 * The undo that exists for each state the original's output can be in.
 *
 * "Reverse or cancel" is not one: a DRAFT journal cannot be reversed
 * (`reverseJournalEntry`: "Can only reverse posted entries") — confirming or
 * rejecting the original discards the draft and releases the claim
 * (`releaseUnpostedCaptureClaim`). A paid invoice cannot be cancelled, and an
 * approved or posted expense claim has no path that hands its document back.
 * Every sentence below names an action the product actually has.
 */
export function copyRemedy(out: CopyOutputs): string {
  if (out.claims.some((s) => s === 'approved' || s === 'posted')) {
    return "Discard this copy: the original's expense claim is already approved, and nothing hands its document back.";
  }
  const steps: string[] = [];
  if (out.journals.some((s) => s !== 'draft')) steps.push("reverse the original's journal");
  else if (out.journals.length > 0) {
    steps.push('confirm or reject the original in document capture, which discards its draft journal');
  }
  if (out.invoices.some((s) => s === 'paid' || s === 'partially_paid')) {
    // NOT "credit it". A credit note writes no `supplier_invoices.status`
    // (`creditNoteService` only reads the table), so nothing releases the
    // document — and `cancelSupplierInvoice`, the only AP caller of the
    // release, throws "Cannot cancel invoice with payments" on exactly this
    // status. Voiding the payment is what exists: it rolls `amount_paid` back
    // and returns the invoice to 'approved' / 'partially_paid'
    // (`voidSupplierPayment`), after which the cancel goes through and
    // releases. Both steps, in this order, or the operator follows a remedy
    // that cannot work (round-2 MEDIUM-1).
    steps.push("void the payment on the original's supplier invoice, then cancel the invoice");
  } else if (out.invoices.length > 0) steps.push("cancel the original's supplier invoice");
  if (out.claims.length > 0) steps.push("reject or cancel the original's expense claim");
  if (steps.length === 0) {
    steps.push('confirm or reject the original in document capture to release it (nothing live stands behind its claim)');
  }
  return `Discard this copy — or, to post it instead, first ${steps.join('; ')}.`;
}

function contentHash(hash: unknown): string | null {
  return typeof hash === 'string' && hash.length > 0 ? hash : null;
}

/**
 * Serialise every posting of one content hash in one company, for the rest of
 * the request transaction.
 *
 * Without it two copies posted at once are two different rows, each locked by
 * its own request; both read "no posted copy" before either commits, and both
 * post. Taken by `lockCapturedDocumentForUpdate` inside its bounded
 * `lock_timeout` window, right after the row lock, so a wait here is answered
 * as a retryable lock timeout and never escapes as a 500. The row lock is
 * always taken first and no path holds this key while waiting on a document
 * row, so there is no cycle.
 */
export async function lockCapturedContent(companyId: string, hash: unknown): Promise<void> {
  const key = contentHash(hash);
  if (!key) return;
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`captured_content:${companyId}:${key}`}::TEXT, 0))`;
}

/**
 * Another document in this company with the same content whose posting claim
 * is standing, or null.
 *
 * "Standing" is `posted_at IS NOT NULL` — the K-072 fence, not a second
 * definition of liveness. `posted_at` is written only by a posting route and
 * cleared only by the release paths once nothing the document produced is
 * still live, so it means "a posting route put this content in the ledger".
 * It does NOT cover a document merely attached as evidence to a provisional
 * bank journal (`provisional/[jeId]/attach`), which K-072 left unclaimed — so
 * a copy of such a document is not refused here.
 *
 * The original's live outputs are read too, so the refusal can name an undo
 * that exists for the state they are in (`copyRemedy`).
 */
export async function findPostedContentCopy(
  companyId: string,
  documentId: string,
  hash: unknown,
): Promise<PostedContentCopy | null> {
  const key = contentHash(hash);
  if (!key) return null;
  const [row] = (await sql`
    SELECT id, file_name FROM captured_documents
     WHERE company_id = ${companyId}
       AND raw_bytes_sha256 = ${key}
       AND id <> ${documentId}::uuid
       AND posted_at IS NOT NULL
     ORDER BY posted_at, id
     LIMIT 1`) as DbRow[];
  if (!row) return null;
  const original = String(row.id);
  const [out] = (await sql`
    SELECT
      ARRAY(SELECT je.status::TEXT FROM gl_journal_entries je
             WHERE je.company_id = ${companyId} AND je.source_document_id = ${original}::uuid
               AND je.source = 'auto_expense_receipt' AND je.reversed_at IS NULL) AS journals,
      ARRAY(SELECT si.status::TEXT FROM supplier_invoices si
             WHERE si.company_id = ${companyId} AND si.source_document_id = ${original}::uuid
               AND si.status <> 'cancelled') AS invoices,
      ARRAY(SELECT ec.status::TEXT FROM expense_claim_lines ecl
              JOIN expense_claims ec ON ec.id = ecl.claim_id AND ec.company_id = ecl.company_id
             WHERE ecl.company_id = ${companyId} AND ecl.source_document_id = ${original}::uuid
               AND ec.status NOT IN ('rejected', 'cancelled')) AS claims`) as DbRow[];
  const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);
  return {
    id: original,
    fileName: String(row.file_name),
    remedy: copyRemedy({ journals: list(out?.journals), invoices: list(out?.invoices), claims: list(out?.claims) }),
  };
}
