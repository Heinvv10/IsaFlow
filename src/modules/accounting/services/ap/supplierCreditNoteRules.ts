/**
 * What a supplier credit note may name. A NEW note names the bill it credits or the account to credit; a bill it names must be one
 * whose VAT and currency the note can follow. Asked when a note is created and again when a draft is posted. Posted notes are
 * not touched.
 */
import { sql } from '@/lib/neon';
import { loadCompanyCurrency } from '../shared/documentCurrency';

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
  if (!bill.gl_journal_entry_id) return 'This bill has no posted journal, so there is nothing for a supplier credit note to reverse.';
  return null;
}

/** The refusal as a sentence, for a caller that answers from a read; null when the bill can be credited. */
export async function billCreditRefusal(companyId: string, billId: string, when: 'create' | 'post'): Promise<string | null> {
  const problem = await billProblem(companyId, billId);
  if (!problem) return null;
  return `${problem} ${when === 'post' ? 'Cancel this draft and ask your accountant.' : 'Ask your accountant.'}`;
}

export async function assertBillCanBeCredited(companyId: string, billId: string, when: 'create' | 'post'): Promise<void> {
  const refusal = await billCreditRefusal(companyId, billId, when);
  if (refusal) throw new SupplierCreditNoteRefusal(refusal);
}
