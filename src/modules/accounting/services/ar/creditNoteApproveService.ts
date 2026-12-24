/**
 * Credit-note APPROVAL — the posting path.
 *
 * Split from creditNoteService.ts for the 300-line cap in CLAUDE.md; the
 * division is by direction, not convenience. Everything here moves the ledger
 * and takes the row lock first. creditNoteService re-exports it, so
 * `@/modules/accounting/services/ar/creditNoteService` remains the single
 * import surface every caller and test mock already uses.
 */

import { holdBillForSupplierNote } from '../ap/supplierCreditNoteRules';
import { sql } from '@/lib/neon';
import { fmtDate } from '@/lib/fmtDate';
import { log } from '@/lib/logger';
import { createJournalEntry, postJournalEntry } from '../gl/journalEntryService';
import { getSystemAccount } from '../gl/systemAccountResolver';
import type { CreditNote } from '../../types/ar.types';
import type { JournalLineInput } from '../../types/gl.types';
import { lockCreditNoteForUpdate } from './creditNoteLock';
import { mapRow } from './creditNoteMapper';
import { actorMeta, type PostingActorOpts } from '../gl/journalEntryMeta';
import {
  applyCreditNote,
  deriveCreditNoteStatus,
  type CreditNoteApplication,
  type CreditNoteAutoApply,
} from '../shared/creditNoteFifo';
import { assertNotImpersonating } from '@/lib/auth/impersonationGuard';
import { assertApprovalCleared } from '../gl/approvalGate';
import { creditNoteApprovalType } from '../gl/approvalDocumentTypes';
import { creditNoteRevenueJournalLines, recordCreditNoteRevenueAllocations } from './invoiceRevenuePosting';
import { creditNoteHeaderOf, creditNoteHeaderTags } from './creditNoteHeaderTags';
import type { CreditNoteAllocation } from './invoiceRevenueLines';
import { ArPostingAfterWriteError } from './arErrors';
import { assertApplicationRecorded } from '../shared/creditNoteApplicationInvariant';
import { assertApplicationWithinPostedCredit } from '../shared/creditNotePostedCredit';
import { afterJournalWritten, assertCreditNoteCanPost, lockInvoiceCreditNotes } from './creditNotePostingChecks';
import { lockCustomerWalkKeys } from '../shared/creditNoteWalkKeys';
import { assertStoredDocumentPostable, storedDocumentsSettleable } from '../shared/documentCurrency';
import { POST_AS_STORED, assertPostsStoredDimensions } from '../gl/dimensions/dimensionStoredPosting';
import {
  assertSupplierNoteHeaderTags, recordCreditNoteExpenseAllocations,
} from '../ap/supplierCreditNoteExpenseLines';
import { holdOpenSupplierBills } from '../ap/supplierCreditNoteWalkLock';
import { BillChangedError, journalFingerprint, supplierNoteJournalLines } from '../ap/supplierCreditNoteJournal';
import { ackMatchesOf, assertMirroredNoteVatStands, isoOf } from '../ap/supplierCreditNoteMirrorApprove';
import { mirrorApprovedCreditNote } from '../intercompany/outboxService';
import { syncGroupRowFor } from '../intercompany/mirrorHooks';

/**
 * `autoApply` defaults to 'fifo': a credit note exists to reduce what the
 * counterparty owes or is owed, and leaving it on account by default is what
 * left credit sitting unconsumed while the same entity's oldest documents aged.
 * 'none' keeps the pre-FIFO behaviour — the linked document only.
 */
export type ApproveCreditNoteOpts = PostingActorOpts & {
  autoApply?: CreditNoteAutoApply;
  /** A supplier note: the journal the person was shown; another one is refused (`BillChangedError`). */
  journalFingerprint?: string;
};

export async function approveCreditNote(
  companyId: string,
  id: string,
  userId: string,
  // Optional and last-positional so every existing caller keeps human
  // attribution. Without it createJournalEntry falls back to
  // defaultHumanMeta(userId) and an MCP-approved credit note posts labelled
  // `human:<userId>` — claiming the token owner did it by hand, and invisible
  // to list_agent_postings, which filters posting_agent LIKE 'mcp:%'.
  opts?: ApproveCreditNoteOpts,
): Promise<CreditNote> {
  await assertNotImpersonating(); // R-032 L5: first, before any read or write
  try {
    // FOR UPDATE, not a plain SELECT: the status check below and the posting
    // that follows are a check-then-act pair. Two concurrent approvals of the
    // same draft both read 'draft' and both post a journal — reproduced against
    // a real database — and a linked note also bumps the invoice's amount_paid
    // on each pass, double-crediting the receivable. The lock holds for the rest
    // of the request, so the second caller re-reads the settled status and
    // refuses here instead.
    const cn = await lockCreditNoteForUpdate(companyId, id);
    if (!cn) throw new Error(`Credit note ${id} not found`);
    // Next statement after the row read: one approval at a time per linked invoice (lock order: ar/.claude.md).
    // A supplier note's bill takes the same key (892): two notes on one bill must not take one leg twice.
    // A customer note: its linked invoice's key and, for a FIFO walk, every candidate's, as ONE sorted set (round 8).
    const walkKeys = String(cn.type) === 'customer' && String(cn.status) === 'draft'
      ? await lockCustomerWalkKeys(companyId, cn.client_id ? String(cn.client_id) : null, cn.customer_invoice_id ? String(cn.customer_invoice_id) : null, (opts?.autoApply ?? 'fifo') === 'fifo', Number(cn.total_amount))
      : null;
    if (!walkKeys && cn.supplier_invoice_id) await lockInvoiceCreditNotes(String(cn.supplier_invoice_id));
    else if (!walkKeys && cn.customer_invoice_id) await lockInvoiceCreditNotes(String(cn.customer_invoice_id));
    if (String(cn.status) !== 'draft') throw new Error(`Cannot approve credit note with status: ${cn.status}`);
    // R-035 PR3: under the lock and before any other read or write, so a
    // refusal (ApprovalRequiredError, answered 409) has written nothing.
    await assertApprovalCleared(companyId, creditNoteApprovalType(String(cn.type)), id);
    // Before any write: a draft raised before the rule is refused here, with what to do.
    if (String(cn.type) === 'supplier' && cn.supplier_invoice_id) {
      Object.assign(cn, await holdBillForSupplierNote(companyId, String(cn.supplier_invoice_id), { id, net: Number(cn.subtotal),
        vat: Number(cn.tax_amount ?? 0), hasAccount: !!cn.gl_account_id, creditDate: fmtDate(cn.credit_date)!,
        lines: (cn.vat_basis ?? 'rate') === 'rate' ? 1 : 0 }));
    }
    // One lock order for linked and unlinked notes: the bills before the journal number, so two approvals cannot deadlock.
    if (String(cn.type) === 'supplier' && !cn.supplier_invoice_id && cn.supplier_id && (opts?.autoApply ?? 'fifo') === 'fifo') {
      await holdOpenSupplierBills(companyId, String(cn.supplier_id));
    }
    // 988: a mirror_bill note is re-checked against the VAT its bill still carries (under the bill's key, pre-write).
    await assertMirroredNoteVatStands(companyId, {
      id, number: String(cn.credit_note_number), type: String(cn.type), subtotal: Number(cn.subtotal), taxAmount: Number(cn.tax_amount),
      billId: cn.supplier_invoice_id ? String(cn.supplier_invoice_id) : null, vatBasis: String(cn.vat_basis ?? 'rate'),
      createdAt: isoOf(cn.created_at), ackMatches: ackMatchesOf(cn.vat_ack_matches),
    });
    // A customer note's header job / CC1 / CC2 / BU: refused on a linked note, posted on an unlinked one.
    const headerTags = String(cn.type) === 'customer' ? await creditNoteHeaderTags(companyId, creditNoteHeaderOf(cn)) : null;
    // A supplier note's CC1 / CC2 / BU: refused on a note linked to a bill (892), posted on an unlinked one.
    const supplierTags = String(cn.type) === 'supplier' ? assertSupplierNoteHeaderTags({
      supplierInvoiceId: cn.supplier_invoice_id ? String(cn.supplier_invoice_id) : null,
      cc1Id: cn.cc1_id ? String(cn.cc1_id) : null, cc2Id: cn.cc2_id ? String(cn.cc2_id) : null,
      buId: cn.bu_id ? String(cn.bu_id) : null,
    }) : null;
    // FX PR0, before any write: the note itself, and the invoice approving it
    // applies to — a ZAR note would otherwise add rands to a USD amount_paid.
    await assertStoredDocumentPostable(companyId, 'credit_note', id);
    const [linkedType, linked] = String(cn.type) === 'customer'
      ? ['customer_invoice', cn.customer_invoice_id] as const
      : ['supplier_invoice', cn.supplier_invoice_id] as const;
    if (linked) await assertStoredDocumentPostable(companyId, linkedType, String(linked));
    // FX PR0: settlement leaves a foreign note, or the foreign document it is linked to, unapplied (the note
    // still posts). Read here, before the journal: a failure after it is written must not be the route's 400.
    const settles = await storedDocumentsSettleable(companyId, [['credit_note', id], ...(linked ? [[linkedType, String(linked)] as const] : [])]);

    let lines: JournalLineInput[];
    let allocations: CreditNoteAllocation[] = [];
    // A supplier note's CC1/CC2/BU ride on its expense leg only — never AP/VAT (brief §5.3).
    const dims = {
      ...(cn.cc1_id ? { cc1Id: String(cn.cc1_id) } : {}),
      ...(cn.cc2_id ? { cc2Id: String(cn.cc2_id) } : {}),
      ...(cn.bu_id ? { buId: String(cn.bu_id) } : {}),
    };
    // As stored (and approved), never re-derived from the project's current FNO (dimensionStoredPosting).
    await assertPostsStoredDimensions(companyId, String(cn.status), [dims], () => `Credit note ${String(cn.credit_note_number)}`);

    if (String(cn.type) === 'customer') {
      // Customer CN: DR Revenue, CR Accounts Receivable
      const revenueAccount = await getSystemAccount('default_revenue', companyId);
      const arAccount = await getSystemAccount('receivable', companyId);
      const vatAccount = await getSystemAccount('vat_output', companyId);

      ({ lines, allocations } = await creditNoteRevenueJournalLines(companyId, {
        id, number: String(cn.credit_note_number), amount: Number(cn.subtotal),
        customerInvoiceId: cn.customer_invoice_id ? String(cn.customer_invoice_id) : null, tags: headerTags!,
        taxAmount: Number(cn.tax_amount ?? 0),
      }, revenueAccount.id));
      if (Number(cn.tax_amount) > 0 && vatAccount) {
        // Coded 'standard' (2026-09-25): an uncoded VAT leg is a pre-filing
        // exception, and 'standard' is what the VAT201 already read it as.
        lines.push({ glAccountId: vatAccount.id, debit: Number(cn.tax_amount), credit: 0,
          description: `VAT reversal: ${cn.credit_note_number}`, vatType: 'standard' });
      }
      lines.push({ glAccountId: arAccount.id, debit: 0, credit: Number(cn.total_amount),
        description: `AR credit: ${cn.credit_note_number}` });
    } else {
      // Supplier CN: DR Accounts Payable, CR VAT Input, CR the bill's own expense legs (892)
      ({ lines, allocations } = await supplierNoteJournalLines(companyId, {
        id, number: String(cn.credit_note_number), amount: Number(cn.subtotal),
        vat: Number(cn.tax_amount ?? 0), total: Number(cn.total_amount),
        supplierInvoiceId: cn.supplier_invoice_id ? String(cn.supplier_invoice_id) : null,
        glAccountId: cn.gl_account_id ? String(cn.gl_account_id) : null, tags: supplierTags!,
      }));
      if (opts?.journalFingerprint && journalFingerprint(lines, !!cn.supplier_invoice_id) !== opts.journalFingerprint) {
        throw new BillChangedError(); // nothing written yet: the person was shown another journal
      }
    }

    // credit_date comes back from pg as a Date object (or a string on some
    // paths); String(Date) yields "Fri Jul 04 2026 ... GMT+0200 (...)" which
    // Postgres rejects as an invalid time zone when inserted into entry_date.
    // fmtDate (not toISODate) is required here: node-postgres constructs DATE
    // columns at LOCAL midnight, so toISODate's UTC-based slicing rolls the
    // date back a day on this server's UTC+2 timezone — fmtDate reads the
    // same local getters pg used to build the Date, and also handles the
    // string shape (already 'YYYY-MM-DD' or an ISO timestamp).
    const entryDate = fmtDate(cn.credit_date);
    if (!entryDate) throw new Error(`Credit note ${id} has an invalid credit_date value`);

    // No sourceDocumentId: gl_journal_entries.source_document_id has an FK to
    // captured_documents(id) only (migration 409); a credit note's own id
    // would violate it. The credit_note <-> journal entry link is instead
    // persisted below via credit_notes.gl_journal_entry_id.
    // Refused here, before the draft journal exists, so the route's 400 commits nothing.
    await assertCreditNoteCanPost(companyId, entryDate, lines);
    const je = await createJournalEntry(companyId, {
      entryDate,
      description: `Credit note ${cn.credit_note_number}`,
      source: 'auto_credit_note',
      lines,
    }, userId, actorMeta(opts), POST_AS_STORED);
    // From here the draft journal is written: a failure is a 5xx (rollback), not the route's 400.
    const noteNumber = String(cn.credit_note_number);
    await afterJournalWritten(noteNumber, () => postJournalEntry(companyId, je.id, userId));
    // What this note took per invoice leg: the next note's capacity is read from it.
    if (allocations.length > 0 && cn.customer_invoice_id) {
      const invoiceId = String(cn.customer_invoice_id);
      await afterJournalWritten(noteNumber, () => recordCreditNoteRevenueAllocations(companyId, id, invoiceId, allocations));
    } else if (allocations.length > 0 && cn.supplier_invoice_id) {
      const billId = String(cn.supplier_invoice_id);
      await afterJournalWritten(noteNumber, () => recordCreditNoteExpenseAllocations(companyId, id, billId, allocations));
    }

    // N6 (P2.1) and L2: approving a note APPLIES it. A linked note settles the
    // document it names first, capped at that document's outstanding balance,
    // and the REMAINDER then walks the same entity's other open documents
    // oldest first. The arithmetic, the allocation rows and the status
    // recompute all live in shared/creditNoteFifo — read its header before
    // changing any of this.
    //
    // Capping rather than refusing when a document is already settled is
    // deliberate: a credit note against a paid invoice is an ordinary event (a
    // return after payment). What CHANGED with the FIFO walk is where the
    // excess goes — it used to be stranded on a note at 'applied' that could
    // never be applied again; it now settles the next open document, and
    // whatever is still left is on-account credit the aged reports net.
    const side = String(cn.type) === 'customer' ? 'customer' as const : 'supplier' as const;
    // auto_apply 'none' applies NOTHING — not even the linked document; the
    // credit stays on account for an explicit apply_credit_note. See creditNoteFifo.
    // A supplier note that names a bill never walks to another one by itself: what the bill cannot take stays on account.
    const requested = opts?.autoApply ?? 'fifo';
    const autoApply = side === 'supplier' && cn.supplier_invoice_id && requested === 'fifo' ? 'linked' as const : requested;
    const application: CreditNoteApplication = !settles || autoApply === 'none'
      ? { appliedAmount: 0, lines: [], remainder: Number(cn.total_amount), paidMoved: 0 }
      : await afterJournalWritten(noteNumber, () => applyCreditNote({
      companyId,
      creditNoteId: id,
      side,
      entityId: side === 'customer'
        ? (cn.client_id ? String(cn.client_id) : null)
        : (cn.supplier_id ? String(cn.supplier_id) : null),
      totalAmount: Number(cn.total_amount),
      linkedInvoiceId: side === 'customer'
        ? (cn.customer_invoice_id ? String(cn.customer_invoice_id) : null)
        : (cn.supplier_invoice_id ? String(cn.supplier_invoice_id) : null),
      autoApply,
      heldKeys: walkKeys ?? undefined,
    }));
    const appliedAmount = application.appliedAmount;

    // DERIVED from what was consumed, never chosen: 'partially_applied' is the
    // state a note spread across some but not all of its face value is in, and
    // it is the state every statement and ledger reader now distinguishes.
    const finalStatus = deriveCreditNoteStatus(appliedAmount, Number(cn.total_amount), side);
    const updatedRows = (await afterJournalWritten(noteNumber, () => sql`
      UPDATE credit_notes SET status = ${finalStatus}, approved_by = ${userId},
        approved_at = NOW(), gl_journal_entry_id = ${je.id}::UUID,
        applied_amount = ${appliedAmount}
      WHERE id = ${id} AND company_id = ${companyId}::UUID AND status = 'draft'
      RETURNING *
    `)) as Record<string, unknown>[];
    // The `status = 'draft'` predicate is a second fence behind the row lock
    // above, not a substitute for it: the lock is what stops two approvals
    // building a journal in parallel, but if a future caller ever reaches this
    // UPDATE without holding it, refusing here beats stamping a second journal
    // onto an already-approved note.
    if (updatedRows.length === 0) {
      throw new ArPostingAfterWriteError(`Credit note ${id} was approved concurrently; this attempt posted nothing new.`);
    }
    const updated = updatedRows[0] as Record<string, unknown>;
    // The application invariants (brief step 7), still inside the posting: what the documents moved equals what the
    // note records, and the note never applies more than its own journal put on the control account.
    await afterJournalWritten(noteNumber, async () => {
      await assertApplicationRecorded(companyId, id, noteNumber, { rowsMoved: appliedAmount, paidMoved: application.paidMoved, appliedAfter: appliedAmount });
      await assertApplicationWithinPostedCredit(companyId, { gl_journal_entry_id: je.id, credit_note_number: noteNumber }, side, 0, appliedAmount);
    });

    // Intercompany P2: a customer note for a connected company's partner leaves a message in this company's own outbox
    // (own savepoint: never fails the approval; no second message on a retry).
    if (String(cn.type) === 'customer') await mirrorApprovedCreditNote(companyId, id);
    else await syncGroupRowFor(companyId, 'credit_note', id); // a supplier note an accepted message created: now APPROVED, so its group row matches

    log.info('Approved credit note', {
      id, journalEntryId: je.id, status: finalStatus,
      appliedAmount, lines: application.lines.length, remainder: application.remainder,
    }, 'accounting');
    return mapRow(updated);
  } catch (err) {
    log.error('Failed to approve credit note', { id, error: err }, 'accounting');
    throw err;
  }
}
