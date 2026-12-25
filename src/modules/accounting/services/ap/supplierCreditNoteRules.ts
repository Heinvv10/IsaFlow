/**
 * What a supplier credit note may name. A NEW note names the bill it credits or the account to credit; a bill it names must be one
 * whose VAT and currency the note can follow. Asked when a note is created and again when a draft is posted. Posted notes are
 * not touched.
 */
import { sql } from '@/lib/neon';
import { withRowLockBudget } from '../core/rowLockBudget';
import { billVatType } from './supplierCreditPostingPreview';
import { lockDocumentJournalAccounts } from '../shared/documentJournalAccountsLock';
import { findJournalChainHead } from '../shared/journalChainHead';
import { lockSupplierInvoiceForUpdate, SupplierInvoiceLockTimeoutError } from './supplierInvoiceLock';
import { loadCompanyCurrency } from '../shared/documentCurrency';
import { supplierBillKind } from './supplierOpeningBill';
import { assertWithinBill, storeSettledVat, type NoteFigures } from './supplierCreditNoteCapacity';
import { SupplierCreditNoteRefusal } from './supplierCreditNoteRefusal';

export { SupplierCreditNoteRefusal };
export {
  approvedNoteVatMoved, assertWithinBill, billCapacityRefusals, billLeftToCredit, billNoteVat, overBillProblem, settledNoteVat,
  type BillLeft, type NoteFigures,
} from './supplierCreditNoteCapacity';

export const NEEDS_BILL_OR_ACCOUNT = 'A supplier credit note needs a bill or an account: name the bill it credits '
  + '(supplierInvoiceId, MCP supplier_invoice_id) or the account to credit (glAccountId, MCP gl_account_id).';

/** Also every bill settled in full before the move to this system: the take-on posts nothing for those. */
const NO_JOURNAL = 'This bill has no posted journal, so a supplier credit note cannot name it. If it was settled in full before you '
  + 'moved to this system, raise the credit note without naming a bill, with your own account and VAT, and when '
  + 'posting choose to keep it on the supplier\'s account (autoApply / MCP auto_apply "none"); otherwise it lowers that supplier\'s open '
  + 'bills, oldest first. If it was not settled before the move, ask your accountant.';

interface BillFacts {
  is_drc: boolean | null; gl_journal_entry_id: string | null; currency_code: string | null; currency: string | null;
  status: string; deleted_at: unknown;
}

const MIXED_VAT = 'This bill has items with different VAT types, so a credit note cannot be linked to it yet. Make one credit note '
  + 'per VAT type without choosing a bill, and pick the expense account yourself.';

/** The statuses of a bill that is in the books and may be credited. */
export const CREDITABLE_BILL_STATUSES = ['approved', 'partially_paid', 'paid'];

/** Whether the bill's journal is in the ledger: posted, and not reversed (or reversed and put back). */
export async function billJournalStands(companyId: string, journalId: string): Promise<boolean> {
  const head = await findJournalChainHead(companyId, journalId);
  return head?.kind === 'head' && head.standing;
}

/** Why the bill cannot be credited, or null. A bill that is not this company's is the link check's to answer. */
async function billProblem(companyId: string, billId: string): Promise<string | null> {
  const [bill] = (await sql`
    SELECT is_drc, gl_journal_entry_id, currency_code, currency, status, deleted_at
    FROM supplier_invoices WHERE id = ${billId}::UUID AND company_id = ${companyId}::UUID
  `) as BillFacts[];
  if (!bill) return null;
  if (bill.deleted_at) return 'This bill was deleted, so it cannot be credited.';
  if (!CREDITABLE_BILL_STATUSES.includes(bill.status)) {
    return `This bill is ${bill.status.replace(/_/g, ' ')}, and only an approved, part-paid or paid bill can be credited.`;
  }
  if (await billVatType(companyId, billId) === '') return MIXED_VAT;
  if (bill.is_drc === true) return 'This is a reverse-charge bill, and a supplier credit note cannot be raised against it yet.';
  const { functionalCurrency } = await loadCompanyCurrency(companyId);
  const foreign = [bill.currency_code, bill.currency]
    .map((code) => code?.trim().toUpperCase() ?? '')
    .find((code) => code !== '' && code !== functionalCurrency);
  if (foreign) return `This bill is in ${foreign}, and a supplier credit note cannot be raised in that currency yet.`;
  if (!bill.gl_journal_entry_id) return NO_JOURNAL;
  if (!await billJournalStands(companyId, bill.gl_journal_entry_id)) return 'This bill\'s journal is reversed or not posted, so it cannot be credited.';
  if (await supplierBillKind(companyId, billId) === 'unclear') return 'A credit on this bill\'s own lines would land on an equity account.';
  return null;
}

/** What a note being created gives, or the draft being posted (read here). */
export type CreditNoteGiven =
  | { glAccountId: string | null; vatGiven: boolean; mirror: boolean }
  | { noteId: string };

export const OPENING_NEEDS_ACCOUNT = 'This bill came in as an opening balance, so it has no lines to take an account from: '
  + 'name the account to credit (glAccountId, MCP gl_account_id).';
export const OPENING_NEEDS_VAT = 'This bill came in as an opening balance, so its VAT is not known: give the VAT on the '
  + 'supplier\'s credit note (MCP tax_amount or tax_rate; 0 if the VAT on this bill was never claimed).';

const OPENING_NOT_EQUITY = 'This bill came in as an opening balance: the credit cannot go to an equity account. Name another account.';

async function openingProblem(companyId: string, billId: string, given: CreditNoteGiven): Promise<string | null> {
  const kind = await supplierBillKind(companyId, billId);
  if (kind !== 'opening') return null;
  let facts: { glAccountId: string | null; vatGiven: boolean; mirror: boolean };
  if ('noteId' in given) {
    const [note] = (await sql`
      SELECT gl_account_id, vat_basis FROM credit_notes WHERE id = ${given.noteId}::UUID AND company_id = ${companyId}::UUID
    `) as { gl_account_id: string | null; vat_basis: string | null }[];
    // A draft's VAT is the figure it was saved and reviewed with.
    facts = { glAccountId: note?.gl_account_id ?? null, vatGiven: true, mirror: (note?.vat_basis ?? 'rate') !== 'rate' };
  } else facts = given;
  if (facts.mirror) return 'This bill came in as an opening balance, so there is no posted VAT for mirror_bill to follow.';
  if (!facts.glAccountId) return OPENING_NEEDS_ACCOUNT;
  const [account] = (await sql`
    SELECT account_type FROM gl_accounts WHERE id = ${facts.glAccountId}::UUID AND company_id = ${companyId}::UUID
  `) as { account_type: string }[];
  if (account?.account_type === 'equity') return OPENING_NOT_EQUITY;
  return facts.vatGiven ? null : OPENING_NEEDS_VAT;
}

/** The refusal as a sentence, for a caller that answers from a read; null when the bill can be credited. */
export async function billCreditRefusal(companyId: string, billId: string, given?: CreditNoteGiven): Promise<string | null> {
  const problem = await billProblem(companyId, billId) ?? (given ? await openingProblem(companyId, billId, given) : null);
  if (!problem) return null;
  if ([OPENING_NEEDS_ACCOUNT, OPENING_NEEDS_VAT, OPENING_NOT_EQUITY, NO_JOURNAL, MIXED_VAT].includes(problem)) {
    return given && 'noteId' in given ? `${problem} Cancel this draft and raise it again.` : problem;
  }
  return `${problem} ${given && 'noteId' in given ? 'Cancel this draft and ask your accountant.' : 'Ask your accountant.'}`;
}

export async function assertBillCanBeCredited(companyId: string, billId: string, given: CreditNoteGiven): Promise<void> {
  const refusal = await billCreditRefusal(companyId, billId, given);
  if (refusal) throw new SupplierCreditNoteRefusal(refusal);
}

/**
 * The bill's journal and the reversals on it, held as a reversal would hold the one it reverses: a direct GL reversal that is
 * under way finishes first and is then seen, and a later one waits for this posting.
 */
async function lockBillJournalChain(companyId: string, billId: string): Promise<void> {
  await withRowLockBudget(async () => {
    const [bill] = (await sql`
      SELECT gl_journal_entry_id AS id FROM supplier_invoices WHERE id = ${billId}::UUID AND company_id = ${companyId}::UUID
    `) as { id: string | null }[];
    let head = bill?.id ? String(bill.id) : null;
    while (head) {
      await sql`SELECT id FROM gl_journal_entries WHERE id = ${head}::UUID AND company_id = ${companyId}::UUID FOR NO KEY UPDATE`;
      const [next] = (await sql`
        SELECT id FROM gl_journal_entries WHERE reversal_of_id = ${head}::UUID AND company_id = ${companyId}::UUID AND status = 'posted'
      `) as { id: string }[];
      head = next ? String(next.id) : null;
    }
  }, () => new SupplierInvoiceLockTimeoutError(billId));
}

/**
 * The bill journal's accounts, then the bill. Raising a note takes them too, before the note takes the company's number key:
 * posting holds the bill when it numbers its journal, so a draft that held the key and then asked for the bill deadlocked it.
 */
export async function holdSupplierBill(companyId: string, billId: string): Promise<void> {
  await lockDocumentJournalAccounts(companyId, 'supplier_invoices', billId);
  await lockSupplierInvoiceForUpdate(companyId, billId);
}

/**
 * Posting: hold the bill to the end of the transaction, then judge it. The lock order is the bill cancellation's (its journal's
 * accounts, then the bill row), so a cancel or a payment either finishes first and is seen here, or waits for this posting.
 */
export async function holdBillForSupplierNote(
  companyId: string, billId: string, note: NoteFigures & { id: string; lines: number },
): Promise<{ tax_amount?: number; total_amount?: number }> {
  await holdSupplierBill(companyId, billId);
  await lockBillJournalChain(companyId, billId);
  await assertBillCanBeCredited(companyId, billId, { noteId: note.id });
  const vat = await assertWithinBill(companyId, billId, note, note.id, note.lines);
  // A cent of rounding: the draft takes what the bill has left, stored before anything reads its total.
  return vat === note.vat ? {} : storeSettledVat(companyId, note.id, note.net, vat);
}

