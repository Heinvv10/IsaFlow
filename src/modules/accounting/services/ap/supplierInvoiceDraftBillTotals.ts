/** An edit's new lines against the bill they replace: stored cents are kept, and the total does not move unless meant to. */
import type { DbRow } from '@/lib/neon';
import { formatMoney } from '@/lib/money/formatMoney';
import type { SupplierInvoiceTotals } from './supplierInvoiceTotals';

/**
 * A line sent as it is stored (text, quantity, price, rate) keeps its stored net and VAT. A scanned bill's rounding sits on
 * one line, which quantity x price does not give back.
 */
export function keepStoredCents(totals: SupplierInvoiceTotals, kept: DbRow[]): SupplierInvoiceTotals {
  const free = new Set(kept);
  const items = totals.items.map((i) => {
    const same = [...free].find((l) => String(l.description) === i.description && Number(l.quantity) === i.quantity
      && Number(l.unit_price) === i.unitPrice && Number(l.tax_rate ?? 0) === i.taxRate);
    if (!same) return i;
    free.delete(same);
    return { ...i, lineTotal: Number(same.line_total), taxAmount: Number(same.tax_amount ?? 0) };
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
    + `${formatMoney(total)} (VAT ${formatMoney(tax)}). Send lines that add up to the bill, or send change_total: true `
    + 'if the bill\'s total should change.';
}
