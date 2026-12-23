/**
 * The journal a supplier credit note posts: DR accounts payable, CR VAT input, CR the expense accounts (892). ONE function for
 * the posting and for the preview of it, so what is shown is what is written.
 */
import type { JournalLineInput } from '../../types/gl.types';
import { getSystemAccount } from '../gl/systemAccountResolver';
import type { CreditNoteAllocation } from '../ar/invoiceRevenueLines';
import { creditNoteExpenseJournalLines, type SupplierCreditNotePosting } from './supplierCreditNoteExpenseLines';

export async function supplierNoteJournalLines(
  companyId: string, note: SupplierCreditNotePosting & { vat: number; total: number },
): Promise<{ lines: JournalLineInput[]; allocations: CreditNoteAllocation[] }> {
  const apAccount = await getSystemAccount('payable', companyId);
  const expenseAccount = await getSystemAccount('default_expense', companyId);
  const vatAccount = await getSystemAccount('vat_input', companyId);

  const lines: JournalLineInput[] = [
    { glAccountId: apAccount.id, debit: note.total, credit: 0, description: `AP credit: ${note.number}` },
  ];
  if (note.vat > 0 && vatAccount) {
    lines.push({ glAccountId: vatAccount.id, debit: 0, credit: note.vat,
      description: `VAT reversal: ${note.number}`, vatType: 'standard' });
  }
  const { vat: _vat, total: _total, ...posting } = note;
  const expense = await creditNoteExpenseJournalLines(companyId, posting,
    { defaultExpenseAccountId: expenseAccount.id, payableAccountId: apAccount.id, vatInputAccountId: vatAccount?.id ?? null });
  lines.push(...expense.lines);
  return { lines, allocations: expense.allocations };
}
