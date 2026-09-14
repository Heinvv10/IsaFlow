/**
 * The capture POSTING CLAIM: the `posted_at` fence every posting route stamps
 * before its first ledger write, and the refusal it answers with.
 *
 * Split out of `captureRowLock.ts` (K-072 round 18), which carries the locks
 * the claim is taken under and had grown past the 300-line cap. Why the fence
 * is `posted_at` and not `status`, and which routes it reaches, is documented
 * at the top of that file; `captureRowLock` re-exports everything here, so
 * callers import from one place.
 *
 * The claim answers three questions, and every posting route asks all three
 * through it rather than spelling any of them itself:
 *   - has THIS document already been posted (or rejected)?          K-072 / R-070
 *   - has anybody actually read it yet?                              R-077
 *   - is it a byte-identical copy of a document already posted?     R-088
 */

import { sql } from '@/lib/neon';
import type { DbRow } from '@/lib/neon';
import { findPostedContentCopy, type PostedContentCopy } from './captureContentCopy';

/**
 * Why a posting route refused the document.
 *
 * One reason, one message: telling an operator "already posted to a journal"
 * about a document that was merely rejected — or merely attached to a bank
 * transaction, or never read — is a false statement about the ledger.
 */
export type CapturedDocumentRefusal = 'already_posted' | 'rejected' | 'not_extracted' | 'duplicate_content';

export const CAPTURED_DOCUMENT_REFUSAL_MESSAGE: Record<CapturedDocumentRefusal, string> = {
  already_posted: 'Document already posted',
  rejected: 'Document was rejected — reopen it before posting',
  not_extracted: 'Document has not been extracted yet — no total has been read from it, so there is nothing to post',
  duplicate_content: 'An identical copy of this document is already posted',
};

/**
 * Whether extraction has produced something a posting route can book.
 *
 * `captured_documents.extracted_data` is `JSONB DEFAULT '{}'` (migration 233)
 * and every ingest path but the legacy upload inserts the row before any
 * reading exists, so the column is TRUTHY while it holds nothing: each route's
 * `!extracted_data` refusal never fired, and post-expense booked an expense
 * claim from a 'received' event with no reading behind it (R-077). A total is
 * the one field every posting route books from; without one there is no
 * amount to post, whatever else the object carries. A string is refused too —
 * the routes do arithmetic on it.
 */
export function hasExtractedTotal(extracted: unknown): boolean {
  if (typeof extracted !== 'object' || extracted === null || Array.isArray(extracted)) return false;
  const total = (extracted as { totalAmount?: unknown }).totalAmount;
  return typeof total === 'number' && Number.isFinite(total);
}

/**
 * The refusal a locked document row earns, or null when it may be posted.
 *
 * `posted_at` is the fence; `status` is consulted for one value only, the
 * terminal `'rejected'` an operator set deliberately. Every other status —
 * including the `'matched'` that attaching the slip to a bank transaction
 * writes — is postable, which is the whole point of moving off the column.
 * A caller that forgets to pass `extracted_data` fails CLOSED: the missing
 * key reads as an unread document, never as a postable one.
 */
export function refusalForPosting(
  row: { status?: unknown; posted_at?: unknown; extracted_data?: unknown },
): CapturedDocumentRefusal | null {
  if (row.posted_at != null) return 'already_posted';
  if (row.status === 'rejected') return 'rejected';
  if (!hasExtractedTotal(row.extracted_data)) return 'not_extracted';
  return null;
}

/** What a failed claim tells the caller: the reason, the sentence, and the original a copy was refused for. */
export interface CapturedDocumentClaimRefusal {
  reason: CapturedDocumentRefusal;
  message: string;
  /** Set for `duplicate_content` only: the posted document this one is a copy of. */
  originalDocumentId: string | null;
}

function claimRefusal(reason: CapturedDocumentRefusal): CapturedDocumentClaimRefusal {
  return { reason, message: CAPTURED_DOCUMENT_REFUSAL_MESSAGE[reason], originalDocumentId: null };
}

/**
 * The sentence names the original, because the remedy is on THAT document, not
 * this one — and names the undo that exists for the state its output is in.
 */
function copyRefusal(copy: PostedContentCopy): CapturedDocumentClaimRefusal {
  return {
    reason: 'duplicate_content',
    message: `${CAPTURED_DOCUMENT_REFUSAL_MESSAGE.duplicate_content}: captured document ${copy.id}`
      + ` (${copy.fileName}). ${copy.remedy}`,
    originalDocumentId: copy.id,
  };
}

/**
 * The document cannot be posted: already claimed by another route or request,
 * rejected by an operator, never extracted, or a copy of a posted document.
 *
 * Thrown rather than returned where the claim happens inside a service, so the
 * route can answer 400 with the same wording it uses for its own read guard.
 * Safe to answer 4xx with, and only because of WHERE it is thrown: the claim is
 * every caller's LAST read-only step, so a refusal has written nothing and
 * `withAuth`'s commit-on-4xx commits nothing.
 */
export class CapturedDocumentAlreadyPostedError extends Error {
  readonly code = 'CAPTURED_DOCUMENT_ALREADY_POSTED';
  readonly refusal: CapturedDocumentRefusal;
  constructor(refusal: CapturedDocumentRefusal | CapturedDocumentClaimRefusal = 'already_posted') {
    const detail = typeof refusal === 'string' ? claimRefusal(refusal) : refusal;
    super(detail.message);
    this.name = 'CapturedDocumentAlreadyPostedError';
    this.refusal = detail.reason;
  }
}

/**
 * Claim the document for posting: stamp `posted_at`, but only from a row that
 * has not been claimed, has not been rejected, has been extracted, and is not
 * a byte-identical copy of a document already posted in this company.
 *
 * The read under `lockCapturedDocumentForUpdate` refuses the ordinary second
 * attempt with an accurate message. This is the fence behind it: the checks
 * are re-run here on the row the caller holds, and the UPDATE carries the
 * `posted_at` / `status` predicates itself, so a caller reaching the write
 * without the lock still cannot post what another path settled.
 *
 * The COPY check (R-088) is why this is not one statement. Each upload is its
 * own row, so the row lock and `posted_at` — which stop a double-click on ONE
 * document — never meet the second upload of the same slip. The identity is
 * `raw_bytes_sha256`, recorded by every ingest path; two copies posted at once
 * are serialised by the content lock `lockCapturedDocumentForUpdate` takes
 * alongside the row lock, so the second one's lookup here sees the first
 * one's committed claim.
 *
 * Callers MUST run it BEFORE their first ledger write and answer a refusal with
 * a 4xx. That ordering is the safe one: `withAuth` COMMITs the request
 * transaction on a 4xx, so a refusal here commits nothing, while every failure
 * AFTER it throws and rolls the claim back with the journal.
 *
 * `status = 'matched'` is stamped alongside because the inbox reads that column
 * to show the document as settled; it is now a consequence of posting, never
 * the thing that decides it. `document_category` is stamped for the two routes
 * that set it; passing null leaves the column untouched.
 *
 * Returns null when the claim succeeded, otherwise why it did not. A row that
 * does not exist (wrong tenant, deleted) reports 'already_posted' — the caller
 * has already answered NOT_FOUND for that case from its own earlier read.
 */
export async function claimCapturedDocumentForPosting(
  companyId: string,
  documentId: string,
  documentCategory: string | null = null,
): Promise<CapturedDocumentClaimRefusal | null> {
  const [row] = (await sql`
    SELECT status, posted_at, extracted_data, raw_bytes_sha256 FROM captured_documents
    WHERE id = ${documentId}::uuid AND company_id = ${companyId}`) as DbRow[];
  if (!row) return claimRefusal('already_posted');
  const own = refusalForPosting(row);
  if (own) return claimRefusal(own);

  const copy = await findPostedContentCopy(companyId, documentId, row.raw_bytes_sha256);
  if (copy) return copyRefusal(copy);

  const rows = (await sql`
    UPDATE captured_documents
       SET posted_at = NOW(),
           status = 'matched',
           document_category = COALESCE(${documentCategory}, document_category),
           updated_at = NOW()
     WHERE id = ${documentId}::uuid
       AND company_id = ${companyId}
       AND posted_at IS NULL
       AND status <> 'rejected'
    RETURNING id`) as DbRow[];
  if (rows.length === 1) return null;

  // Settled between the read and the write — only possible for a caller that
  // does not hold the row lock. Report what settled it.
  const [after] = (await sql`
    SELECT status, posted_at, extracted_data FROM captured_documents
    WHERE id = ${documentId}::uuid AND company_id = ${companyId}`) as DbRow[];
  return claimRefusal((after && refusalForPosting(after)) || 'already_posted');
}
