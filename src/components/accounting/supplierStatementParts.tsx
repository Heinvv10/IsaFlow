import { formatMoney } from '@/lib/money/formatMoney';
export function getTransactionUrl(txn: { type: string; id: string | number }): string | null {
  switch (txn.type) {
    case 'invoice': return `/accounting/supplier-invoices/${txn.id}`;
    case 'payment': return `/accounting/supplier-payments/${txn.id}`;
    default: return null;
  }
}

export function TypeBadge({ type }: { type: string }) {
  const styles: Record<string, string> = {
    invoice: 'bg-blue-500/10 text-blue-400',
    payment: 'bg-teal-500/10 text-teal-400',
    debit_note: 'bg-amber-500/10 text-amber-400',
    reversal: 'bg-slate-500/10 text-[var(--ff-text-secondary)]',
  };
  const labels: Record<string, string> = {
    invoice: 'Invoice',
    payment: 'Payment',
    debit_note: 'Debit Note',
    reversal: 'Reversal',
  };
  return (
    <span className={`px-2 py-0.5 rounded-full text-xs font-medium ${styles[type] || ''}`}>
      {labels[type] || type}
    </span>
  );
}


export interface SupplierInfo {
  id: string;
  name: string;
  email: string | null;
  phone: string | null;
}

export interface Summary {
  totalInvoiced: number;
  totalPaid: number;
  totalReturns: number;
  balance: number;
  approvedNotPaid?: number;
}

/** Approved payments not yet processed: said beside the balance, never taken off it. */
export function ApprovedNotPaid({ amount }: { amount: number }) {
  return (
    <p className="text-sm text-[var(--ff-text-secondary)]">
      Approved, not yet paid: <span className="font-semibold tabular-nums text-[var(--ff-text-primary)]">{formatMoney(amount)}</span>.
      {' '}Not taken off the balance until processed.
    </p>
  );
}

