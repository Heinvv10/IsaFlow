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

/** The posted document a candidate is a copy of. */
export interface PostedContentCopy {
  id: string;
  fileName: string;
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
 * still live, so it is exactly "this content is in the ledger".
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
  return row ? { id: String(row.id), fileName: String(row.file_name) } : null;
}
