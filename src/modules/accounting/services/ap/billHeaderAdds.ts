/** A bill whose own net and VAT do not make its total is not approved: its journal cannot balance. */
import { sql, type DbRow } from '@/lib/neon';
import { formatMoney } from '@/lib/money/formatMoney';

/** Why these header figures cannot be posted, naming all three; else null. Compared in cents: a journal refuses one cent. */
export function headerMiss(subtotal: number, vat: number, total: number): string | null {
  const made = Math.round(subtotal * 100) + Math.round(vat * 100);
  if (made === Math.round(total * 100)) return null;
  return `the bill's net ${formatMoney(subtotal)} plus VAT ${formatMoney(vat)} is ${formatMoney(made / 100)}, but its total is `
    + `${formatMoney(total)}. Enter the bill's lines so that they agree, then approve.`;
}

/** headerMiss for each of these bills that has one, for a batch to skip by. */
export async function billHeaderRefusals(companyId: string, ids: string[]): Promise<Map<string, string>> {
  const rows = (await sql`
    SELECT id, subtotal, tax_amount, total_amount FROM supplier_invoices
     WHERE company_id = ${companyId}::UUID AND id = ANY(${ids}::UUID[])
  `) as DbRow[];
  const refusals = new Map<string, string>();
  for (const row of rows) {
    const miss = headerMiss(Number(row.subtotal), Number(row.tax_amount ?? 0), Number(row.total_amount));
    if (miss) refusals.set(String(row.id), miss);
  }
  return refusals;
}
