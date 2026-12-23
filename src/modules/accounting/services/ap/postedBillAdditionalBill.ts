/**
 * Whether the posted-bill wording may offer an additional bill (#1659). Not for a reverse-charge bill (`is_drc`), nor for one
 * in a currency the company cannot write now: those readers are sent to their accountant.
 */
import { sql } from '@/lib/neon';
import { storedDocumentPostable } from '../shared/documentCurrency';

export async function additionalBillNotOffered(companyId: string, billId: string): Promise<boolean> {
  if (!(await storedDocumentPostable(companyId, 'supplier_invoice', billId))) return true;
  const rows = (await sql`
    SELECT is_drc FROM supplier_invoices WHERE id = ${billId}::UUID AND company_id = ${companyId}::UUID
  `) as { is_drc: boolean | null }[];
  return rows[0]?.is_drc === true;
}
