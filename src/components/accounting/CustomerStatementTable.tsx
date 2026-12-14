/**
 * CustomerStatementTable — reusable table for statement run page.
 * Shows customer balances with selectable checkboxes and email indicator.
 */

import { CheckSquare, Square, Mail } from 'lucide-react';
import { formatCurrency } from '@/utils/formatters';

export interface CustomerBalance {
  client_id: string;
  client_name: string;
  email?: string;
  phone?: string;
  total_invoiced: number;
  total_paid: number;
  total_credits: number;
  balance: number;
  invoice_count: number;
}

interface Props {
  customers: CustomerBalance[];
  selected: Set<string>;
  onToggle: (id: string) => void;
  onToggleAll: () => void;
}

export function CustomerStatementTable({
  customers,
  selected,
  onToggle,
  onToggleAll,
}: Props) {
  const allSelected = customers.length > 0 && selected.size === customers.length;

  return (
    <div className="bg-[var(--ff-bg-secondary)] rounded-lg border border-[var(--ff-border-light)] overflow-hidden">
      <div className="lg:hidden px-4 py-2 border-b border-[var(--ff-border-light)]">
        <button
          type="button"
          aria-pressed={allSelected}
          onClick={onToggleAll}
          className="max-lg:min-h-11 inline-flex items-center gap-2 text-sm text-[var(--ff-text-primary)]"
        >
          {allSelected
            ? <CheckSquare className="h-4 w-4 text-purple-400" />
            : <Square className="h-4 w-4" />}
          Select all
        </button>
      </div>
      <table className="table-cards w-full text-sm">
        <thead>
          <tr className="border-b border-[var(--ff-border-light)]">
            <th className="text-center px-4 py-3 w-10">
              <button
                onClick={onToggleAll}
                className="text-[var(--ff-text-tertiary)] hover:text-[var(--ff-text-primary)]"
              >
                {allSelected ? (
                  <CheckSquare className="h-4 w-4" />
                ) : (
                  <Square className="h-4 w-4" />
                )}
              </button>
            </th>
            <th className="text-left px-4 py-3 text-xs tracking-[0.12em] font-semibold text-[var(--ff-text-secondary)] uppercase">
              Customer
            </th>
            <th className="text-right px-4 py-3 text-xs tracking-[0.12em] font-semibold text-[var(--ff-text-secondary)] uppercase">
              Invoiced
            </th>
            <th className="text-right px-4 py-3 text-xs tracking-[0.12em] font-semibold text-[var(--ff-text-secondary)] uppercase">
              Paid
            </th>
            <th className="text-right px-4 py-3 text-xs tracking-[0.12em] font-semibold text-[var(--ff-text-secondary)] uppercase">
              Credits
            </th>
            <th className="text-right px-4 py-3 text-xs tracking-[0.12em] font-semibold text-[var(--ff-text-secondary)] uppercase">
              Balance
            </th>
            <th className="text-center px-4 py-3 text-xs tracking-[0.12em] font-semibold text-[var(--ff-text-secondary)] uppercase">
              # Inv
            </th>
            <th className="text-center px-4 py-3 text-xs tracking-[0.12em] font-semibold text-[var(--ff-text-secondary)] uppercase">
              Email
            </th>
          </tr>
        </thead>
        <tbody>
          {customers.map(c => (
            <tr
              key={c.client_id}
              className="border-b border-[var(--ff-border-light)] hover:bg-teal-500/[0.04]"
            >
              <td data-label="Select" className="text-center px-4 py-3">
                <button
                  onClick={() => onToggle(c.client_id)}
                  aria-pressed={selected.has(c.client_id)}
                  aria-label={`Select ${c.client_name}`}
                  className="text-[var(--ff-text-tertiary)] hover:text-[var(--ff-text-primary)] max-lg:min-h-11 max-lg:min-w-11 max-lg:justify-center max-lg:inline-flex max-lg:items-center"
                >
                  {selected.has(c.client_id) ? (
                    <CheckSquare className="h-4 w-4 text-purple-400" />
                  ) : (
                    <Square className="h-4 w-4" />
                  )}
                </button>
              </td>
              <td className="px-4 py-3 text-[var(--ff-text-primary)] font-medium">
                {c.client_name}
              </td>
              <td data-label="Invoiced" className="px-4 py-3 text-right tabular-nums text-[var(--ff-text-primary)]">
                {formatCurrency(c.total_invoiced)}
              </td>
              <td data-label="Paid" className="px-4 py-3 text-right tabular-nums text-teal-400">
                {formatCurrency(c.total_paid)}
              </td>
              <td data-label="Credits" className="px-4 py-3 text-right tabular-nums text-amber-400">
                {formatCurrency(c.total_credits)}
              </td>
              <td data-label="Balance" className="px-4 py-3 text-right tabular-nums font-medium text-[var(--ff-text-primary)]">
                {formatCurrency(c.balance)}
              </td>
              <td data-label="Invoices" className="px-4 py-3 text-center text-[var(--ff-text-secondary)]">
                {c.invoice_count}
              </td>
              <td data-label="Email" className="px-4 py-3 text-center">
                {c.email ? (
                  <Mail className="h-4 w-4 text-teal-400 mx-auto max-lg:mx-0" />
                ) : (
                  <span className="text-[var(--ff-text-tertiary)]">—</span>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
