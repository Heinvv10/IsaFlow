/** The bills supplier credit notes may lower, held before a journal is numbered: a bill's cancel takes them in that order. */
import { sql } from '@/lib/neon';
import { lockInvoiceCreditNotes } from '../ar/creditNotePostingChecks';
import { lockInvoicesForUpdate } from '../shared/creditNoteApplicationWrites';
import { lockDocumentJournalAccounts } from '../shared/documentJournalAccountsLock';
import { fetchOpenSupplierBills } from './supplierAutoAllocate';

const openBillIds = async (companyId: string, supplierId: string): Promise<string[]> =>
  (await fetchOpenSupplierBills(companyId, supplierId, true, { forUpdate: false })).map((b) => b.invoiceId);

export async function holdOpenSupplierBills(companyId: string, supplierId: string): Promise<void> {
  const open = await openBillIds(companyId, supplierId);
  if (open.length > 0) await lockInvoicesForUpdate('approveCreditNote', companyId, 'supplier', open);
}

/**
 * A bulk approval numbers one journal after another in one transaction, so it takes every bill of the batch before the first:
 * the draft notes, then their bills' keys, accounts and rows, in the order one approval takes them.
 */
export async function holdBulkSupplierBills(companyId: string, noteIds: readonly string[], fifo: boolean): Promise<void> {
  const notes = (await sql`
    SELECT supplier_id, supplier_invoice_id FROM credit_notes
    WHERE company_id = ${companyId}::UUID AND id = ANY(${[...noteIds]}::UUID[]) AND type = 'supplier' AND status = 'draft'
    ORDER BY id FOR UPDATE
  `) as { supplier_id: string | null; supplier_invoice_id: string | null }[];
  const linked = [...new Set(notes.flatMap((n) => (n.supplier_invoice_id ? [String(n.supplier_invoice_id)] : [])))].sort();
  const walked = [...new Set(notes.flatMap((n) => (fifo && !n.supplier_invoice_id && n.supplier_id ? [String(n.supplier_id)] : [])))].sort();
  for (const billId of linked) await lockInvoiceCreditNotes(billId);
  const bills = [...linked];
  for (const supplierId of walked) bills.push(...await openBillIds(companyId, supplierId));
  const all = [...new Set(bills)].sort();
  for (const billId of all) await lockDocumentJournalAccounts(companyId, 'supplier_invoices', billId);
  if (all.length > 0) await lockInvoicesForUpdate('approveCreditNote', companyId, 'supplier', all);
}
