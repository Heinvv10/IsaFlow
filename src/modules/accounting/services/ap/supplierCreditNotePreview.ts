/**
 * What posting a supplier credit note will lower, read BEFORE it is saved, and the posting that keeps to it. The preview plans with
 * the same reads and planner the application uses; posting compares what was written with what was shown and undoes it all if
 * they differ, so a note is never applied to something the person did not see.
 */
import { sql, withSavepoint } from '@/lib/neon';
import { ApprovalRequiredError } from '../gl/approvalGate';
import { approveCreditNote, createCreditNote } from '../ar/creditNoteService';
import type { CreditNote, CreditNoteCreateInput } from '../../types/ar.types';
import { invoiceFloor, planGreedyAllocations, round2 } from '../shared/autoAllocateStrategy';
import { UNAPPLICABLE_STATUSES } from '../shared/creditNoteApplicationWrites';
import { listCreditNoteAllocations, type CreditNoteApplicationLine, type CreditNoteAutoApply } from '../shared/creditNoteFifo';
import { fetchOpenSupplierBills } from './supplierAutoAllocate';
import { lockInvoiceCreditNotes } from '../ar/creditNotePostingChecks';
import { NO_TAGS } from '../ar/invoiceRevenueLines';
import { billCreditRefusal, billJournalStands, billLeftToCredit, billNoteVat, overBillProblem } from './supplierCreditNoteRules';
import { BillChangedError, OpenBillsChangedError, supplierNoteJournalLines } from './supplierCreditNoteJournal';
import { billInactiveAccounts, billVatType, postingPreview, type PostingPreviewLine } from './supplierCreditPostingPreview';
import { supplierBillKind } from './supplierOpeningBill';
import { holdOpenSupplierBills } from './supplierCreditNoteWalkLock';

export interface CreditableBill { id: string; invoiceNumber: string; status: string; totalAmount: number; outstanding: number }

export interface SupplierCreditPreview {
  /** The supplier's posted bills, open and paid, newest first. */
  bills: CreditableBill[];
  application: { invoiceId: string; invoiceNumber: string; amount: number }[];
  /** Left on the supplier's account. */
  remainder: number;
  /** Why the chosen bill cannot be credited. */
  billRefusal: string | null;
  /** The journal posting would write, when the note's figures allow one; and what posting compares its own with. */
  posting: PostingPreviewLine[] | null;
  journalFingerprint: string | null;
  /** Accounts the bill was booked to that are inactive now: the note needs an account of its own. */
  inactiveAccount: string | null;
  /** The VAT type the chosen bill's lines carry; '' when they differ, null with no ordinary bill chosen. */
  billVat: string | null;
  /** The VAT the note takes: the bill's last cents where rounding is the only difference. */
  vat: number | null;
  /** Why the figures are more than the bill can still take. */
  overBill: string | null;
  /** What of the chosen bill is still to credit; more than this needs an account of the note's own. */
  billLeft: { net: number; vat: number } | null;
  /** The chosen bill came in as an opening balance: the account and each line's VAT type are for the person to choose. */
  openingBalance: boolean;
}

export async function previewSupplierCredit(
  companyId: string, supplierId: string, billId: string | null, total: number, autoApply: CreditNoteAutoApply = 'fifo',
  note?: { net: number; vat: number; glAccountId: string | null; creditDate: string; lines?: number },
): Promise<SupplierCreditPreview> {
  const rows = (await sql`
    SELECT si.id, si.invoice_number, si.status, si.total_amount, si.total_amount - COALESCE(si.amount_paid, 0) AS outstanding,
           si.gl_journal_entry_id, je.status AS journal_status, je.reversed_at
    FROM supplier_invoices si
    LEFT JOIN gl_journal_entries je ON je.id = si.gl_journal_entry_id AND je.company_id = si.company_id
    WHERE si.company_id = ${companyId}::UUID AND si.supplier_id = ${supplierId}::UUID AND si.deleted_at IS NULL
      AND si.status IN ('approved', 'partially_paid', 'paid')
    ORDER BY si.invoice_date DESC, si.id
  `) as Record<string, unknown>[];
  // A bill whose journal is not in the ledger is not offered. One with no journal stays: choosing it says what to do.
  const live: Record<string, unknown>[] = [];
  for (const r of rows) {
    const journal = r.gl_journal_entry_id ? String(r.gl_journal_entry_id) : null;
    if (journal && (r.journal_status !== 'posted' || r.reversed_at) && !await billJournalStands(companyId, journal)) continue;
    live.push(r);
  }
  const bills = live.map((r) => ({
    id: String(r.id), invoiceNumber: String(r.invoice_number), status: String(r.status),
    totalAmount: Number(r.total_amount), outstanding: Math.max(0, round2(Number(r.outstanding))),
  }));
  const billRefusal = billId ? await billCreditRefusal(companyId, billId) : null;
  const openingBalance = billId ? await supplierBillKind(companyId, billId) === 'opening' : false;
  const billLeft = billId && !billRefusal ? await billLeftToCredit(companyId, billId) : null;
  let figures = note;
  if (note && billLeft) {
    const vat = billNoteVat(billLeft, note, openingBalance, note.lines ?? 1);
    total = round2(total - note.vat + vat);
    figures = { ...note, vat };
  }
  const floor = invoiceFloor('supplier');
  const application: SupplierCreditPreview['application'] = [];
  if (autoApply === 'none' || (autoApply === 'linked' && !billId)) {
    // Kept on the supplier's account: posting lowers no bill.
  } else if (billId) {
    // A named bill takes what it has open and no other bill takes the rest.
    const bill = bills.find((b) => b.id === billId);
    const amount = bill && !UNAPPLICABLE_STATUSES.supplier.includes(bill.status) ? round2(Math.min(total, bill.outstanding)) : 0;
    if (bill && !billRefusal && amount > floor) application.push({ invoiceId: bill.id, invoiceNumber: bill.invoiceNumber, amount });
  } else if (total > floor) {
    const open = await fetchOpenSupplierBills(companyId, supplierId, true, { forUpdate: false });
    for (const p of planGreedyAllocations(total, open.map((d) => ({ invoiceId: d.invoiceId, outstanding: d.outstanding })), floor)) {
      application.push({ invoiceId: p.invoiceId, invoiceNumber: open.find((d) => d.invoiceId === p.invoiceId)!.invoiceNumber, amount: p.amount });
    }
  }
  const applied = application.reduce((sum, a) => round2(sum + a.amount), 0);
  // A supplier note's last cent counts as used (deriveCreditNoteStatus), so it is not shown as credit left.
  const rest = round2(total - applied);
  const remainder = billRefusal || (applied > 0 && rest <= floor) ? 0 : Math.max(0, rest);
  const billVat = billId && !billRefusal && !openingBalance ? await billVatType(companyId, billId) : null;
  const overBill = figures && billLeft ? overBillProblem(billLeft, figures, openingBalance) : null;
  const shown = figures && figures.net > 0 && !billRefusal && !overBill && (billId || figures.glAccountId)
    ? await postingPreview(companyId, billId, figures, supplierNoteJournalLines, NO_TAGS) : null;
  const inactiveAccount = billId && !billRefusal ? await billInactiveAccounts(companyId, billId) : null;
  return { openingBalance, bills, application, remainder, billRefusal, billLeft, billVat, overBill, inactiveAccount, vat: figures?.vat ?? null,
    posting: shown?.lines ?? null, journalFingerprint: shown?.fingerprint ?? null };
}

export { BillChangedError, OpenBillsChangedError };

/** The `expectedApplication` of a request: absent, the list the preview showed, or `invalid`. */
export function parseExpectedApplication(value: unknown): CreditNoteApplicationLine[] | undefined | 'invalid' {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) return 'invalid';
  const ok = value.every((l) => l && typeof l.invoiceId === 'string' && typeof l.amount === 'number' && Number.isFinite(l.amount));
  return ok ? value.map((l) => ({ invoiceId: String(l.invoiceId), amount: Number(l.amount) })) : 'invalid';
}

const keyOf = (lines: readonly CreditNoteApplicationLine[]): string =>
  lines.map((l) => `${l.invoiceId.toLowerCase()}:${Math.round(l.amount * 100)}`).sort().join('|');

type ApproveOpts = Parameters<typeof approveCreditNote>[3];

/** Approve, and keep it only if it applied exactly what was shown. Without `expected` it is a plain approve. */
export async function approveAsPreviewed(
  companyId: string, id: string, userId: string, approveOpts: ApproveOpts, expected: CreditNoteApplicationLine[] | undefined,
  fingerprint?: string,
): Promise<CreditNote> {
  const opts = fingerprint ? { ...approveOpts, journalFingerprint: fingerprint } : approveOpts;
  if (!expected) return approveCreditNote(companyId, id, userId, opts);
  return withSavepoint('cn_as_previewed', async () => {
    const posted = await approveCreditNote(companyId, id, userId, opts);
    if (keyOf(await listCreditNoteAllocations(companyId, id)) !== keyOf(expected)) throw new OpenBillsChangedError();
    return posted;
  });
}

export type CreatedAndPosted = { posted: CreditNote } | { note: CreditNote; approval: ApprovalRequiredError };

/**
 * Create and post in one step: a changed preview leaves no draft behind. An approval requirement keeps the draft, as before
 * (R-035: the client submits it for approval).
 */
export async function createAndPostAsPreviewed(
  companyId: string, userId: string, input: CreditNoteCreateInput, expected: CreditNoteApplicationLine[] | undefined,
  autoApply: CreditNoteAutoApply = 'fifo', fingerprint?: string, vatLines = 1,
): Promise<CreatedAndPosted> {
  return withSavepoint('cn_create_previewed', async (): Promise<CreatedAndPosted> => {
    // A note naming no bill lowers the open ones: held before it takes the number key, as a note naming a bill holds its own.
    if (input.type === 'supplier' && !input.supplierInvoiceId && input.supplierId && autoApply === 'fifo') {
      await holdOpenSupplierBills(companyId, input.supplierId);
    }
    // Its approval asks for the bill's note key while holding the bill; posting a saved draft holds the key first.
    if (input.type === 'supplier' && input.supplierInvoiceId) await lockInvoiceCreditNotes(input.supplierInvoiceId);
    const note = await createCreditNote(companyId, input, userId, undefined, vatLines);
    try {
      return { posted: await approveAsPreviewed(companyId, note.id, userId, { autoApply }, expected, fingerprint) };
    } catch (err) {
      // Refused before approve writes anything, so the draft is all there is to keep.
      if (!(err instanceof ApprovalRequiredError)) throw err;
      return { note, approval: err };
    }
  });
}
