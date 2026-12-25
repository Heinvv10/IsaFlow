/** An edit's new lines against the bill they replace: stored cents are kept, and the total does not move unless meant to. */
import type { DbRow } from '@/lib/neon';
import { formatMoney } from '@/lib/money/formatMoney';
import type { SupplierInvoiceTotals } from './supplierInvoiceTotals';

/**
 * A line whose quantity, price and rate are as stored keeps its stored net and VAT: the stored VAT leads and is not worked
 * back from a rate (a scanned bill's rounding sits on one line, and its one line for an unsplit mix carries an effective
 * rate). A stored line with no VAT class keeps none. The line of the same text is taken first.
 */
export function keepStoredCents(totals: SupplierInvoiceTotals, kept: DbRow[]): SupplierInvoiceTotals {
  const free = new Set(kept);
  const items = totals.items.map((i) => {
    const alike = [...free].filter((l) => Number(l.quantity) === i.quantity && Number(l.unit_price) === i.unitPrice
      && Number(l.tax_rate ?? 0) === i.taxRate);
    const same = alike.find((l) => String(l.description) === i.description) ?? alike[0];
    if (!same) return i;
    free.delete(same);
    return { ...i, lineTotal: Number(same.line_total), taxAmount: Number(same.tax_amount ?? 0), unclassed: same.vat_classification === null };
  });
  const sum = (values: number[]) => values.reduce((t, v) => t + Math.round(v * 100), 0) / 100;
  const subtotal = sum(items.map((i) => i.lineTotal));
  const totalTax = sum(items.map((i) => i.taxAmount));
  return { items, subtotal, totalTax, totalAmount: sum([subtotal, totalTax]) };
}

/** Why these lines may not replace the bill's, when they do not add up to its total and VAT; else null. */
export function linesMissBill(lines: SupplierInvoiceTotals, total: number, tax: number): string | null {
  if (Math.abs(lines.totalAmount - total) <= 0.005 && Math.abs(lines.totalTax - tax) <= 0.005) return null;
  return `These lines add up to ${formatMoney(lines.totalAmount)} (VAT ${formatMoney(lines.totalTax)}), but the bill's total is `
    + `${formatMoney(total)} (VAT ${formatMoney(tax)}). Nothing was changed. To keep the bill's total, send lines whose net adds up to `
    + `${formatMoney((Math.round(total * 100) - Math.round(tax * 100)) / 100)} and whose VAT adds up to ${formatMoney(tax)} (unit_price is net of VAT). `
    + `To change the bill to ${formatMoney(lines.totalAmount)}, send the same call again with change_total: true.`;
}
