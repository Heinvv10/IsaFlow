/**
 * R-084: which journals a subledger document OWNS, and how a payment's posting
 * is split between the documents it settles. The one definition both
 * partitions of the reconciliation read.
 *
 * The decomposition has two partitions, and each must cover the control
 * account exactly once: documents that claim a journal
 * (`unpostedDocumentService` plus unapplied cash) and journals no document
 * claims (`unappliedCashService`'s orphans). Before this file each partition
 * decided for itself what a document claimed, and they disagreed in four ways,
 * each worth a false item on books that tie:
 *
 *  - A CANCELLED document. A void or cancel reverses the journal and keeps the
 *    link to the ORIGINAL, so the original was "claimed" (by a document nothing
 *    counted any more) and its reversal was an orphan: -400 on a voided payment
 *    with +400 unexplained, a false +/-230 pair on a cancelled credit note.
 *    RULE: a document owns its journal, and once it is cancelled it also owns
 *    the reversal of that journal. The two net to zero on the document that
 *    posted them; at a date between them each partition sees the same half.
 *  - A BATCH payment. `processBatch` links its journal to
 *    `supplier_payment_batches` only, so the bills it settled read as "not on
 *    the control account" by the payment and the journal as a posting with no
 *    document. RULE: the batch owns the journal of every payment in it that
 *    has none of its own.
 *  - A payment applied to SEVERAL documents. The invoice leg summed the whole
 *    payment journal onto every invoice it touched, so a receipt of 800 applied
 *    400 to each of two invoices credited 1600. RULE: each allocation carries
 *    its SHARE of the posting, and the shares of one posting add up to what it
 *    applied; the remainder is unapplied cash. One split, read by both sides.
 *  - A payment's LIVENESS. Unapplied cash dropped a NULL-status payment
 *    (`<> 'cancelled'`) while the orphan scan counted it as claiming its
 *    journal, so its cash vanished into the residual. RULE: cancelled is the
 *    only status that releases a payment's application.
 */

import { sql } from '@/lib/neon';
import type { SubledgerRole } from '../gl/controlAccountService';

type Fragment = ReturnType<typeof sql>;

export interface OwnershipScope {
  companyId: string;
  asAtDate: string;
  /** Every candidate control account. */
  controlAccountIds: readonly string[];
}

/**
 * The journals the document aliased `doc` owns, as a uuid[]: its own, and the
 * reversal of it once the document is cancelled (NULL otherwise). `doc` must
 * expose `gl_journal_entry_id` and `status`. The one spelling of the rule —
 * the document partition sums these journals, the orphan scan excludes them.
 *
 * An id list rather than an `OR` over `reversal_of_id`, because both readers
 * need an index: `je.id = ANY(...)` is a primary-key probe, and the reversal
 * is found through the UNIQUE (company_id, reversal_of_id) index — at most one
 * per entry. An `OR` over the two columns defeats both and turned the orphan
 * scan's exclusion into a nested scan (3.6s on isaflow_dev's largest AR book).
 */
export function ownedJournalIds(s: OwnershipScope, doc: string): Fragment {
  return sql`ARRAY[${sql.unsafe(doc)}.gl_journal_entry_id,
    CASE WHEN ${sql.unsafe(doc)}.status = 'cancelled' THEN (
      SELECT r.id FROM gl_journal_entries r
      WHERE r.company_id = ${s.companyId}::UUID
        AND r.reversal_of_id = ${sql.unsafe(doc)}.gl_journal_entry_id) END]::uuid[]`;
}

/**
 * The movement on the control accounts, as at the date, of every journal the
 * document aliased `doc` owns — a correlated scalar. `direction` names which
 * leg counts as positive.
 */
export function ownedControlMovement(
  s: OwnershipScope,
  doc: string,
  direction: 'debit' | 'credit',
): Fragment {
  const signed = direction === 'debit' ? 'jl.debit - jl.credit' : 'jl.credit - jl.debit';
  return sql`COALESCE((
    SELECT SUM(${sql.unsafe(signed)})
    FROM gl_journal_entries je
    JOIN gl_journal_lines jl ON jl.journal_entry_id = je.id
                            AND jl.company_id = ${s.companyId}::UUID
                            AND jl.gl_account_id = ANY(${[...s.controlAccountIds]}::uuid[])
    WHERE je.company_id = ${s.companyId}::UUID
      AND je.status = 'posted'
      AND je.entry_date <= ${s.asAtDate}::DATE
      AND je.id = ANY(${ownedJournalIds(s, doc)})
  ), 0)`;
}

/**
 * Every payment POSTING: the document that owns a payment journal, with the
 * cash that journal put on control (`posted`, positive in the cash direction)
 * and what live payments applied from it (`allocated`). One row per journal.
 *
 * On AP a batch is the owner of the journal its payments share; a payment
 * with a journal of its own owns that one.
 */
export function paymentPostings(s: OwnershipScope, role: 'ar' | 'ap'): Fragment {
  if (role === 'ar') {
    return sql`
      SELECT p.id, p.payment_number AS document_number, c.name AS entity_name,
             p.payment_date AS document_date, p.created_at,
             p.gl_journal_entry_id, p.status,
             ${ownedControlMovement(s, 'p', 'credit')} AS posted,
             CASE WHEN p.status IS DISTINCT FROM 'cancelled' THEN COALESCE((
               SELECT SUM(a.amount_allocated) FROM customer_payment_allocations a
               WHERE a.payment_id = p.id), 0) ELSE 0 END AS allocated
      FROM customer_payments p
      LEFT JOIN customers c ON c.id = p.client_id AND c.company_id = ${s.companyId}::UUID
      WHERE p.company_id = ${s.companyId}::UUID
        AND p.gl_journal_entry_id IS NOT NULL`;
  }
  return sql`
    SELECT p.id, p.payment_number AS document_number, sup.name AS entity_name,
           p.payment_date AS document_date, p.created_at,
           p.gl_journal_entry_id, p.status,
           ${ownedControlMovement(s, 'p', 'debit')} AS posted,
           CASE WHEN p.status IS DISTINCT FROM 'cancelled' THEN COALESCE((
             SELECT SUM(a.amount_allocated) FROM payment_allocations a
             WHERE a.payment_id = p.id), 0) ELSE 0 END AS allocated
    FROM supplier_payments p
    LEFT JOIN suppliers sup ON sup.id = p.supplier_id AND sup.company_id = ${s.companyId}::UUID
    WHERE p.company_id = ${s.companyId}::UUID
      AND p.gl_journal_entry_id IS NOT NULL

    UNION ALL

    SELECT b.id, b.batch_number AS document_number, NULL::text AS entity_name,
           b.batch_date AS document_date, b.created_at,
           b.gl_journal_entry_id, b.status,
           ${ownedControlMovement(s, 'b', 'debit')} AS posted,
           COALESCE((
             SELECT SUM(a.amount_allocated)
             FROM supplier_payments bp
             JOIN payment_allocations a ON a.payment_id = bp.id
             WHERE bp.company_id = ${s.companyId}::UUID
               AND bp.batch_id = b.id
               AND bp.gl_journal_entry_id IS NULL
               AND bp.status IS DISTINCT FROM 'cancelled'), 0) AS allocated
    FROM supplier_payment_batches b
    WHERE b.company_id = ${s.companyId}::UUID
      AND b.gl_journal_entry_id IS NOT NULL`;
}

/**
 * Per settled document, its share of every payment posting applied to it:
 * `invoice_id`, `applied` (positive, in the cash direction). The shares of one
 * posting add up to LEAST(allocated, posted) — exactly what unapplied cash
 * treats as applied — so the two partitions split each posting once.
 *
 * A grouped relation to JOIN, computed once per statement. A correlated
 * per-document form was tried and planned the posting derivation once per
 * document; this one derives each posting once.
 */
export function appliedPaymentShares(s: OwnershipScope, role: 'ar' | 'ap'): Fragment {
  const allocations = role === 'ar'
    ? sql`
        SELECT a.invoice_id, a.amount_allocated, p.id AS owner_id
        FROM customer_payment_allocations a
        JOIN customer_payments p ON p.id = a.payment_id AND p.company_id = ${s.companyId}::UUID
        WHERE p.status IS DISTINCT FROM 'cancelled'`
    : sql`
        SELECT a.invoice_id, a.amount_allocated,
               CASE WHEN p.gl_journal_entry_id IS NULL THEN p.batch_id ELSE p.id END AS owner_id
        FROM payment_allocations a
        JOIN supplier_payments p ON p.id = a.payment_id AND p.company_id = ${s.companyId}::UUID
        WHERE p.status IS DISTINCT FROM 'cancelled'`;
  return sql`
    SELECT al.invoice_id,
           SUM(al.amount_allocated * LEAST(po.allocated, po.posted) / po.allocated) AS applied
    FROM (${allocations}) al
    JOIN (${paymentPostings(s, role)}) po ON po.id = al.owner_id
    WHERE po.allocated <> 0
    GROUP BY al.invoice_id`;
}

/**
 * `je` is claimed by some document of this subledger — it is counted by the
 * document partition, so the orphan scan must not count it again. Also
 * excludes a soft-delete's reversal (see unappliedCashService).
 */
export function unclaimedJournalFilter(s: OwnershipScope, role: SubledgerRole): Fragment {
  const c = s.companyId;
  const owned = (table: string) => sql`
    SELECT unnest(${ownedJournalIds(s, 'd')}) AS id FROM ${sql.unsafe(table)} d WHERE d.company_id = ${c}::UUID`;
  const tables = role === 'ar'
    ? ['customer_invoices', 'customer_payments', 'customer_write_offs', 'credit_notes']
    : ['supplier_invoices', 'supplier_payments', 'supplier_payment_batches', 'credit_notes'];
  const [t1, t2, t3, t4] = tables.map(owned);
  return sql`
    AND je.id NOT IN (
      SELECT claimed.id FROM (${t1} UNION ALL ${t2} UNION ALL ${t3} UNION ALL ${t4}) claimed
      WHERE claimed.id IS NOT NULL)
    AND NOT EXISTS (SELECT 1 FROM soft_delete_journal_reversals r
                    WHERE r.company_id = ${c}::UUID AND r.reversal_journal_entry_id = je.id)`;
}
