/** For the supplier credit note's preview: the journal posting would write, by account, and the chosen bill's VAT type. */
import { sql } from '@/lib/neon';
import { BillLineAccountRefusal } from './billLineAccountGuard';
import { normaliseVatType } from '../shared/vatTypes';
import type { LegTags } from '../ar/invoiceRevenueLines';
import { journalFingerprint, type supplierNoteJournalLines } from './supplierCreditNoteJournal';
import { SupplierCreditNoteRefusal } from './supplierCreditNoteRules';

export interface PostingPreviewLine { accountCode: string; accountName: string; debit: number; credit: number }

/** A note that does not exist yet: no earlier note is left out of what the bill's lines still carry. */
const NO_NOTE = '00000000-0000-0000-0000-000000000000';

export async function postingPreview(
  companyId: string, billId: string | null, note: { net: number; vat: number; glAccountId: string | null },
  journal: typeof supplierNoteJournalLines, tags: LegTags,
): Promise<{ lines: PostingPreviewLine[]; fingerprint: string } | null> {
  let lines: Awaited<ReturnType<typeof journal>>['lines'];
  try {
    ({ lines } = await journal(companyId, {
      id: NO_NOTE, number: 'preview', amount: note.net, vat: note.vat, total: Math.round((note.net + note.vat) * 100) / 100,
      supplierInvoiceId: billId, glAccountId: note.glAccountId, tags,
    }));
  } catch (err) {
    // An account the note may not name, or one it must name: posting refuses it with its own sentence.
    if (err instanceof BillLineAccountRefusal || err instanceof SupplierCreditNoteRefusal) return null;
    throw err;
  }
  const accounts = (await sql`
    SELECT id, account_code, account_name FROM gl_accounts
    WHERE company_id = ${companyId}::UUID AND id = ANY(${lines.map((l) => l.glAccountId)}::UUID[])
  `) as { id: string; account_code: string; account_name: string }[];
  return { fingerprint: journalFingerprint(lines, !!billId), lines: lines.map((l) => {
    const a = accounts.find((x) => String(x.id) === String(l.glAccountId));
    return { accountCode: a?.account_code ?? '', accountName: a?.account_name ?? '', debit: l.debit, credit: l.credit };
  }) };
}

/** The accounts the bill debited that have been deactivated since, as "code name"; null when none. */
export async function billInactiveAccounts(companyId: string, billId: string): Promise<string | null> {
  const rows = (await sql`
    SELECT DISTINCT a.account_code, a.account_name FROM supplier_invoices si
    JOIN gl_journal_lines jl ON jl.journal_entry_id = si.gl_journal_entry_id AND jl.company_id = si.company_id AND jl.debit > 0
    JOIN gl_accounts a ON a.id = jl.gl_account_id AND a.company_id = jl.company_id AND a.is_active = false
    WHERE si.id = ${billId}::UUID AND si.company_id = ${companyId}::UUID
    ORDER BY a.account_code
  `) as { account_code: string; account_name: string }[];
  return rows.length > 0 ? rows.map((r) => `${r.account_code} ${r.account_name}`).join(', ') : null;
}

/** The VAT type of the bill's lines: a line without VAT is its own type when it has one, else zero-rated. '' when they differ. */
export async function billVatType(companyId: string, billId: string): Promise<string> {
  const rows = (await sql`
    SELECT i.vat_classification, i.tax_rate, i.line_total, si.tax_amount
    FROM supplier_invoices si LEFT JOIN supplier_invoice_items i ON i.supplier_invoice_id = si.id
    WHERE si.id = ${billId}::UUID AND si.company_id = ${companyId}::UUID
  `) as { vat_classification: string | null; tax_rate: number | string | null; line_total: number | string | null; tax_amount: number | string | null }[];
  // A line of no value (a note on the bill, a free item) says nothing about its VAT.
  const valued = rows.filter((r) => r.line_total == null || Number(r.line_total) !== 0);
  const types = new Set((valued.length > 0 ? valued : rows).map((r) => {
    const rate = Number(r.tax_rate ?? r.tax_amount ?? 0);
    if (rate > 0) return 'standard';
    const own = normaliseVatType(r.vat_classification);
    return own && own !== 'standard' ? own : 'zero_rated';
  }));
  return types.size === 1 ? [...types][0]! : '';
}
