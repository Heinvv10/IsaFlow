/**
 * CustomerInvoiceSummary — Summary cards and line items table for the customer invoice detail page.
 */

import type { CustomerInvoiceItem } from '@/modules/accounting/types/customerInvoice.types';
import { formatCurrencyAmount } from '@/modules/accounting/services/core/multiCurrencyService';
import { formatDisplayDate } from '@/utils/dateFormat';


interface Props {
  invoiceDate: string;
  dueDate: string;
  billingPeriodStart: string;
  billingPeriodEnd: string;
  taxRate: number;
  subtotal: number;
  taxAmount: number;
  totalAmount: number;
  balance: number;
  notes: string;
  items: CustomerInvoiceItem[];
  /** The invoice's own currency: every amount shows in it ("R" for ZAR, "$" for USD…). */
  currencyCode?: string;
  /** customer_invoices.amounts_are: 'inclusive' heads the unit price incl. VAT and the amount (its net) excl. VAT. */
  amountsAre?: string | null;
}

/**
 * What the line posts to, for whoever approves it (migration 874). A posted
 * invoice whose journal did NOT credit the line's account (posted before line
 * accounts existed) says so instead of naming an account it never touched; a
 * line account, job, CC1, CC2 or BU this company cannot resolve is
 * "unknown", never the default or nothing. The job (Project Profitability) and
 * the CC2 project are labelled apart: two models until Hein rules.
 */
export function lineCoding(item: CustomerInvoiceItem): string {
  const named = (code?: string | null, name?: string | null) => [code, name].filter(Boolean).join(' ');
  const account = !item.gl_account_id ? 'default sales account'
    : item.account_posted === false ? 'as posted — see the journal'
      : named(item.gl_account_code, item.gl_account_name) || 'unknown account';
  const parts = [`Revenue: ${account}`];
  // A tag set on the line that this company cannot resolve is shown as "unknown", never dropped.
  const tag = (label: string, id?: string | null, code?: string | null, name?: string | null) => {
    const shown = named(code, name) || (id ? 'unknown' : '');
    if (shown) parts.push(`${label}: ${shown}`);
  };
  tag('Job', item.project_id, item.project_number, item.line_project_name);
  tag('CC1', item.cc1_id, item.cc1_code, item.cc1_name);
  tag('CC2 project', item.cc2_id, item.cc2_code, item.cc2_name);
  tag('BU', item.bu_id, item.bu_code, item.bu_name);
  return parts.join(' · ');
}
export function CustomerInvoiceSummary({
  invoiceDate, dueDate, billingPeriodStart, billingPeriodEnd,
  taxRate, subtotal, taxAmount, totalAmount, balance, notes, items, currencyCode = 'ZAR', amountsAre = null,
}: Props) {
  const fmt = (n: number) => formatCurrencyAmount(n, currencyCode);
  const cards = [
    { label: 'Invoice Date', value: formatDisplayDate(invoiceDate) },
    { label: 'Due Date', value: formatDisplayDate(dueDate) },
    {
      label: 'Billing Period',
      value: billingPeriodStart && billingPeriodEnd
        ? `${formatDisplayDate(billingPeriodStart)} → ${formatDisplayDate(billingPeriodEnd)}`
        : '—',
    },
    { label: 'VAT Rate', value: `${taxRate}%` },
    { label: 'Subtotal', value: fmt(Number(subtotal)) },
    { label: 'VAT', value: fmt(Number(taxAmount)) },
    { label: 'Total', value: fmt(Number(totalAmount)), hl: true },
    { label: 'Balance Due', value: fmt(balance), hl: balance > 0 },
  ];

  return (
    <>
      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        {cards.map((c, i) => (
          <div key={i} className="bg-[var(--ff-bg-secondary)] rounded-lg border border-[var(--ff-border-light)] p-4">
            <p className="text-xs text-[var(--ff-text-tertiary)] uppercase">{c.label}</p>
            <p className={`text-lg font-semibold mt-1 ${c.hl ? 'text-blue-400' : 'text-[var(--ff-text-primary)]'}`}>{c.value}</p>
          </div>
        ))}
      </div>

      <div className="bg-[var(--ff-bg-secondary)] rounded-lg border border-[var(--ff-border-light)] overflow-hidden max-lg:overflow-x-auto">
        <div className="px-6 py-4 border-b border-[var(--ff-border-light)]">
          <h2 className="text-lg font-semibold text-[var(--ff-text-primary)]">Line Items</h2>
        </div>
        <table className="w-full">
          <thead>
            <tr className="border-b border-[var(--ff-border-light)] bg-[var(--ff-bg-tertiary)]">
              {['Description', 'Qty', amountsAre === 'inclusive' ? 'Unit Price (incl. VAT)' : 'Unit Price', 'Tax Rate', amountsAre === 'inclusive' ? 'Amount (excl. VAT)' : 'Amount'].map(h => (
                <th key={h} className={`px-4 py-3 text-xs font-medium text-[var(--ff-text-secondary)] uppercase ${h === 'Description' ? 'text-left' : 'text-right'}`}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--ff-border-light)]">
            {(items || []).map(item => (
              <tr key={item.id} className="hover:bg-[var(--ff-bg-tertiary)]">
                <td className="px-4 py-3 text-sm text-[var(--ff-text-primary)]">
                  {item.description || '—'}
                  <span className="block text-xs text-[var(--ff-text-secondary)]">{lineCoding(item)}</span>
                </td>
                <td className="px-4 py-3 text-sm text-right tabular-nums">{item.quantity}</td>
                <td className="px-4 py-3 text-sm text-right tabular-nums">{fmt(Number(item.unit_price))}</td>
                <td className="px-4 py-3 text-sm text-right tabular-nums text-[var(--ff-text-secondary)]">{Number(item.tax_rate)}%</td>
                <td className="px-4 py-3 text-sm text-right tabular-nums font-medium">{fmt(Number(item.amount))}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="border-t-2 border-[var(--ff-border-medium)] bg-[var(--ff-bg-tertiary)]">
              <td colSpan={3}></td>
              <td className="px-4 py-3 text-sm text-right font-medium text-[var(--ff-text-secondary)]">Total:</td>
              <td className="px-4 py-3 text-sm text-right tabular-nums font-bold text-blue-400">{fmt(Number(totalAmount))}</td>
            </tr>
          </tfoot>
        </table>
      </div>

      {notes && (
        <div className="bg-[var(--ff-bg-secondary)] rounded-lg border border-[var(--ff-border-light)] p-4">
          <p className="text-xs text-[var(--ff-text-tertiary)] uppercase mb-1">Notes</p>
          <p className="text-sm text-[var(--ff-text-secondary)]">{notes}</p>
        </div>
      )}
    </>
  );
}
