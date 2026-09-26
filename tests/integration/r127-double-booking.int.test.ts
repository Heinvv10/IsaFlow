// R-127 reproduction — NOT a fix. Register claim: attachEvidenceToProvisional
// flips a matching bank-first provisional journal (DR expense / VAT, CR bank)
// to evidenced by the same captured slip that also backs a supplier invoice,
// and nothing reverses either side when that invoice is later approved (DR
// expense / VAT, CR AP) — so the expense and input VAT post twice, and the AP
// the invoice raises is never settled by the bank line that already paid it.
//
// This drives the two REAL production functions the claim names:
// attachEvidenceToProvisional (capture/[id]/post's and ai-invoice-pipeline's
// follow-up) and approveSupplierInvoice (the only thing that ever posts a
// supplier invoice's own Expense/VAT/AP journal). capturePostFollowUps itself
// is a thin try/catch wrapper around attachEvidenceToProvisional with no
// additional guard (read at src/modules/accounting/services/capture/
// capturePostFollowUps.ts) — calling the wrapped function directly exercises
// the same guarded/unguarded path.
import { describe, expect, it } from 'vitest';
import { attachEvidenceToProvisional } from '@/modules/accounting/services/capture/evidenceAttachmentService';
import { approveSupplierInvoice } from '@/modules/accounting/services/ap/supplierInvoiceWorkflowService';
import {
  accountLineTotals, bankGl, btState, company, expenseGl, inTx, invoiceState, jeState,
  payableGl, seedDoc, seedDraftInvoice, seedProvisional, supplier, today, useR127Fixture,
  user, vatGl,
} from './r127-double-booking.helpers';

useR127Fixture();

describe('R-127: evidence attach vs. invoice approval on the same bank-first slip', () => {
  it('CONFIRMED — expense and input VAT post twice; the AP raised is never settled by the bank line', async () => {
    const TOTAL = 115.00; // R100 net + R15 VAT, matches a R115 bank outflow exactly (±R0.01 match window)

    // (1) Bank-first: a provisional JE already posted DR expense 100 / DR VAT 15 / CR bank 115,
    // exactly as postProvisional leaves it, needing evidence.
    const { je: provisionalJe, bt } = await seedProvisional({ totalAmount: TOTAL, supplierId: supplier });

    // (2) The same slip lands as a captured supplier invoice for the SAME supplier/amount/date
    // (as ai-invoice-pipeline creates it): status 'draft', with a real line item.
    const doc = await seedDoc();
    const invoiceId = await seedDraftInvoice({ documentId: doc, totalAmount: TOTAL });

    // Sanity: before either follow-up runs, the provisional JE and its bank line are as posted.
    expect((await jeState(provisionalJe)).needs_evidence).toBe(true);
    expect((await btState(bt)).status).toBe('provisional');

    // (3) The REAL follow-up capturePostFollowUps calls after creating the invoice.
    const attachResult = await inTx(() =>
      attachEvidenceToProvisional(company, doc, supplier, TOTAL, today));

    expect(attachResult).toEqual({ attachedJeId: provisionalJe, bankTxId: bt });
    const provisionalAfterAttach = await jeState(provisionalJe);
    expect(provisionalAfterAttach.needs_evidence).toBe(false);
    expect(provisionalAfterAttach.source_document_id).toBe(doc);
    expect((await btState(bt)).status).toBe('matched');
    // The flip claims the document via gl_journal_entries.source_document_id — but the
    // invoice's OWN future journal (approveSupplierInvoice, below) never sets that column,
    // so assertDocumentNotAlreadyPosted cannot see the invoice side of this at all.

    // (4) The invoice is later approved — the ONLY thing that posts a supplier invoice's
    // own Expense/VAT/AP journal. Nothing about step (3) touched supplier_invoices or
    // blocked this call.
    const approved = await inTx(() => approveSupplierInvoice(company, invoiceId, user));
    expect(approved.status).toBe('approved');
    const invoiceRow = await invoiceState(invoiceId);
    expect(invoiceRow.gl_journal_entry_id).not.toBeNull();
    const invoiceJe = invoiceRow.gl_journal_entry_id as string;

    // The invoice's own journal is posted and unreversed, and — confirming the claim —
    // carries NO source_document_id, so it is invisible to the one-document-one-claim guard.
    const invoiceJeState = await jeState(invoiceJe);
    expect(invoiceJeState.status).toBe('posted');
    expect(invoiceJeState.reversed_at).toBeNull();
    expect(invoiceJeState.source_document_id).toBeNull();

    // --- The ledger outcome ---
    const expenseTotals = await accountLineTotals(expenseGl);
    const vatTotals = await accountLineTotals(vatGl);
    const bankTotals = await accountLineTotals(bankGl);
    const apTotals = await accountLineTotals(payableGl);

    // CONFIRMED: R100 expense and R15 input VAT are each posted twice — once by the
    // provisional bank-first journal, once by the invoice's approval journal — for what
    // was always a single R115 bill.
    expect(expenseTotals.debit).toBeCloseTo(200.00, 2);
    expect(vatTotals.debit).toBeCloseTo(30.00, 2);

    // The bank was only ever credited once, for the real R115 that left the account.
    expect(bankTotals.credit).toBeCloseTo(115.00, 2);
    expect(bankTotals.debit).toBeCloseTo(0, 2);

    // CONFIRMED: the AP the invoice raised (R115 credit) sits unsettled — nothing debited
    // it, and the bank line that funded this exact bill was never linked to it: evidence
    // attach only flips bank_transactions.status to 'matched', it never sets
    // matched_journal_line_id (the column bank reconciliation actually uses to record a
    // settlement), so there is no path left connecting this AP balance to the R115 that
    // already left the bank.
    expect(apTotals.credit).toBeCloseTo(115.00, 2);
    expect(apTotals.debit).toBeCloseTo(0, 2);
    expect((await btState(bt)).matched_journal_line_id).toBeNull();
  }, 30_000);
});
