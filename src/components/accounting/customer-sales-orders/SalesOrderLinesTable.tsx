/**
 * A sales order's lines and totals on its detail page (migration 1064): each line's VAT type as stored ("Exempt",
 * "Zero-rated (0%)", "Standard (15%)"; a legacy untyped line its own rate), the VAT it charges and its NET amount, and
 * the order's "Amounts are". On an inclusive order the unit price is the gross as entered and is labelled so, the
 * amount column the net: the nets sum to the subtotal and the VAT column to the VAT, so the figures foot.
 * Below lg the table is labelled cards (`table-cards`, every cell but the description has a `data-label`: the #1968
 * statement-table convention), not a six-column horizontal scroll; from lg up the table scrolls in its wrapper.
 */
import { formatMoney as fmt } from '@/lib/money/formatMoney';

export interface OrderLineView {
  id: string; description: string; quantity: number; unitPrice: number; taxRate: number; lineTotal: number;
  vatType: string | null; taxAmount: number | null;
}
interface Props {
  items: readonly OrderLineView[];
  amountsAre: 'exclusive' | 'inclusive' | null;
  subtotal: number; taxAmount: number; totalAmount: number;
}

/** The type as stored: the rate it was priced at, not today's. */
export function storedVatLabel(l: Pick<OrderLineView, 'vatType' | 'taxRate'>): string {
  switch (l.vatType) {
    case null: return `${l.taxRate}%`;
    case 'standard': return `Standard (${l.taxRate}%)`;
    case 'zero_rated': return 'Zero-rated (0%)';
    case 'exempt': return 'Exempt';
    default: return l.vatType;
  }
}

const th = 'px-4 py-3 text-xs font-medium text-[var(--ff-text-secondary)] uppercase';
const td = 'px-4 py-3 text-sm';

export function SalesOrderLinesTable({ items, amountsAre, subtotal, taxAmount, totalAmount }: Props) {
  const inclusive = amountsAre === 'inclusive';
  return (
    <div className="bg-[var(--ff-bg-secondary)] rounded-lg border border-[var(--ff-border-light)] overflow-hidden">
      <p className="px-4 pt-3 text-xs text-[var(--ff-text-tertiary)]">
        Amounts are: <span className="font-medium text-[var(--ff-text-primary)]">{inclusive ? 'Including VAT' : 'Excluding VAT'}</span>
      </p>
      {/* lg:overflow-x-auto only: from 1024px the six columns scroll in here; below it globals.css's table-cards makes cards. */}
      <div className="lg:overflow-x-auto">
      <table className="table-cards w-full" aria-label="Sales order lines">
        <thead>
          <tr className="border-b border-[var(--ff-border-light)] bg-[var(--ff-bg-tertiary)]">
            <th className={`${th} text-left`}>Description</th>
            <th className={`${th} text-right`}>Qty</th>
            <th className={`${th} text-right`}>Unit Price ({inclusive ? 'incl.' : 'excl.'} VAT)</th>
            <th className={`${th} text-left`}>VAT Type</th>
            <th className={`${th} text-right`}>VAT</th>
            <th className={`${th} text-right`}>Amount (excl. VAT)</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-[var(--ff-border-light)]">
          {items.length === 0 ? (
            <tr><td colSpan={6} className="px-4 py-6 text-center text-[var(--ff-text-secondary)] text-sm">No line items</td></tr>
          ) : items.map((item) => (
            <tr key={item.id} className="hover:bg-[var(--ff-bg-tertiary)]">
              <td className={`${td} text-[var(--ff-text-primary)]`}>{item.description}</td>
              <td data-label="Qty" className={`${td} text-right text-[var(--ff-text-secondary)] tabular-nums`}>{item.quantity}</td>
              <td data-label={`Unit price (${inclusive ? 'incl.' : 'excl.'} VAT)`} className={`${td} text-right tabular-nums text-[var(--ff-text-primary)]`}>{fmt(item.unitPrice)}</td>
              <td data-label="VAT type" className={`${td} text-[var(--ff-text-secondary)]`}>{storedVatLabel(item)}</td>
              <td data-label="VAT" className={`${td} text-right tabular-nums text-[var(--ff-text-secondary)]`}>{item.taxAmount == null ? '—' : fmt(item.taxAmount)}</td>
              <td data-label="Amount (excl. VAT)" className={`${td} text-right tabular-nums text-[var(--ff-text-primary)]`}>{fmt(item.lineTotal)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      </div>
      <div className="border-t border-[var(--ff-border-light)] p-4">
        <div role="region" aria-label="Order totals" className="flex flex-col items-end gap-1 text-sm">
          <div className="flex justify-between w-56"><span className="text-[var(--ff-text-secondary)]">Subtotal (excl. VAT)</span><span className="tabular-nums text-[var(--ff-text-primary)]">{fmt(subtotal)}</span></div>
          <div className="flex justify-between w-56"><span className="text-[var(--ff-text-secondary)]">VAT</span><span className="tabular-nums text-[var(--ff-text-primary)]">{fmt(taxAmount)}</span></div>
          <div className="flex justify-between w-56 pt-1 border-t border-[var(--ff-border-light)] font-semibold"><span className="text-[var(--ff-text-primary)]">Total</span><span className="tabular-nums text-[var(--ff-text-primary)]">{fmt(totalAmount)}</span></div>
        </div>
      </div>
    </div>
  );
}
