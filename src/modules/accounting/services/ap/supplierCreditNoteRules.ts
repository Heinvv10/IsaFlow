/**
 * What a supplier credit note may name. A NEW note names the bill it credits or the account to credit; a bill it names must be one
 * whose VAT and currency the note can follow. Asked when a note is created and again when a draft is posted. Posted notes are
 * not touched.
 */
import { sql } from '@/lib/neon';
import { loadCompanyCurrency } from '../shared/documentCurrency';
import { supplierBillKind } from './supplierOpeningBill';

export const NEEDS_BILL_OR_ACCOUNT = 'A supplier credit note needs a bill or an account: name the bill it credits '
  + '(supplierInvoiceId, MCP supplier_invoice_id) or the account to credit (glAccountId, MCP gl_account_id).';

/** Before any write; each message is for the person raising or posting the note. */
export class SupplierCreditNoteRefusal extends Error {
  readonly code = 'SUPPLIER_CREDIT_NOTE_BILL_REFUSED';
  constructor(message: string) {
    super(message);
    this.name = 'SupplierCreditNoteRefusal';
  }
}

/** Also every bill settled in full before the move to this system: the take-on posts nothing for those. */
const NO_JOURNAL = 'This bill has no posted journal, so a supplier credit note cannot name it. If it was settled in full before you '
  + 'moved to this system, raise the credit note without naming a bill, with your own account and VAT, and when '
  + 'posting choose to keep it on the supplier\'s account (autoApply / MCP auto_apply "none"); otherwise it lowers that supplier\'s open '
  + 'bills, oldest first. If it was not settled before the move, ask your accountant.';

interface BillFacts { is_drc: boolean | null; gl_journal_entry_id: string | null; currency_code: string | null; currency: string | null }

/** Why the bill cannot be credited, or null. A bill that is not this company's is the link check's to answer. */
async function billProblem(companyId: string, billId: string): Promise<string | null> {
  const [bill] = (await sql`
    SELECT is_drc, gl_journal_entry_id, currency_code, currency
    FROM supplier_invoices WHERE id = ${billId}::UUID AND company_id = ${companyId}::UUID
  `) as BillFacts[];
  if (!bill) return null;
  if (bill.is_drc === true) return 'This is a reverse-charge bill, and a supplier credit note cannot be raised against it yet.';
  const { functionalCurrency } = await loadCompanyCurrency(companyId);
  const foreign = [bill.currency_code, bill.currency]
    .map((code) => code?.trim().toUpperCase() ?? '')
    .find((code) => code !== '' && code !== functionalCurrency);
  if (foreign) return `This bill is in ${foreign}, and a supplier credit note cannot be raised in that currency yet.`;
  if (!bill.gl_journal_entry_id) return NO_JOURNAL;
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

async function openingProblem(companyId: string, billId: string, given: CreditNoteGiven): Promise<string | null> {
  const kind = await supplierBillKind(companyId, billId);
  if (kind === 'posted') return null;
  if (kind === 'unclear') return 'This bill\'s take-on journal is not one a supplier credit note can follow.';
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
  return facts.vatGiven ? null : OPENING_NEEDS_VAT;
}

/** The refusal as a sentence, for a caller that answers from a read; null when the bill can be credited. */
export async function billCreditRefusal(companyId: string, billId: string, given?: CreditNoteGiven): Promise<string | null> {
  const problem = await billProblem(companyId, billId) ?? (given ? await openingProblem(companyId, billId, given) : null);
  if (!problem) return null;
  if (problem === OPENING_NEEDS_ACCOUNT || problem === OPENING_NEEDS_VAT || problem === NO_JOURNAL) {
    return given && 'noteId' in given ? `${problem} Cancel this draft and raise it again.` : problem;
  }
  return `${problem} ${given && 'noteId' in given ? 'Cancel this draft and ask your accountant.' : 'Ask your accountant.'}`;
}

export async function assertBillCanBeCredited(companyId: string, billId: string, given: CreditNoteGiven): Promise<void> {
  const refusal = await billCreditRefusal(companyId, billId, given);
  if (refusal) throw new SupplierCreditNoteRefusal(refusal);
}
