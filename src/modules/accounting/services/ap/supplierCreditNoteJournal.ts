/**
 * The journal a supplier credit note posts: DR accounts payable, CR VAT input, CR the expense accounts (892). ONE function for
 * the posting and for the preview of it, so what is shown is what is written.
 */
import { createHash } from 'node:crypto';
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

export class OpenBillsChangedError extends Error {
  constructor(message = 'The open bills have changed, look again. Nothing was posted.') {
    super(message);
    this.name = 'OpenBillsChangedError';
  }
}

/** The journal that would be written is not the one that was shown. Answered as a changed preview. */
export class BillChangedError extends OpenBillsChangedError {
  constructor() {
    super('The bill changed, look again. Nothing was posted.');
    this.name = 'BillChangedError';
  }
}

/**
 * What a journal books, whatever the order of its lines: account and amounts, and on a note linked to a bill the job and
 * centres too (they come from the bill; an unlinked note's come from its own header, which a preview does not know).
 */
export function journalFingerprint(lines: readonly JournalLineInput[], linked: boolean): string {
  const rows = lines.map((l) => [
    l.glAccountId, ...(linked ? [l.projectId ?? '', l.cc1Id ?? '', l.cc2Id ?? '', l.buId ?? ''] : []),
    Math.round(l.debit * 100), Math.round(l.credit * 100),
  ].join(':')).sort();
  return createHash('sha256').update(rows.join('|')).digest('hex');
}
