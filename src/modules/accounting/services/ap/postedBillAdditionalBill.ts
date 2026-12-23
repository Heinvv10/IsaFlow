/**
 * Whether the posted-bill wording may offer an additional bill (#1659). Not for a reverse-charge bill (`is_drc`), nor for a
 * foreign-currency bill, whatever the currency switch: the page that enters a bill has no currency field, so the difference
 * would be entered in the company's own currency. Those readers are sent to their accountant.
 */
import { sql } from '@/lib/neon';
import { loadCompanyCurrency } from '../shared/documentCurrency';

export async function additionalBillNotOffered(companyId: string, billId: string): Promise<boolean> {
  const [bill] = (await sql`
    SELECT is_drc, currency_code, currency FROM supplier_invoices WHERE id = ${billId}::UUID AND company_id = ${companyId}::UUID
  `) as { is_drc: boolean | null; currency_code: string | null; currency: string | null }[];
  if (!bill) return false;
  if (bill.is_drc === true) return true;
  const { functionalCurrency } = await loadCompanyCurrency(companyId);
  return [bill.currency_code, bill.currency]
    .some((code) => !!code?.trim() && code.trim().toUpperCase() !== functionalCurrency);
}
