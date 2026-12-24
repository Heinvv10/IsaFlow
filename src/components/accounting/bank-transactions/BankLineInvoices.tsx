/**
 * The drawer's quick view of what a bank line paid (#1657): each bill / invoice with its lines' CC1 / CC2 / BU and an
 * Open link in a new tab. For money in it is the remittance list: the invoices the receipt was matched to, and what of
 * the line is matched to none.
 */
import Link from 'next/link';
import { ExternalLink } from 'lucide-react';
import { useDrawerRead } from '@/components/ui/useDrawerRead';
import { lineDimensionText } from '@/components/invoices/lineDimensionText';
import { formatMoney } from '@/lib/money/formatMoney';
import { formatCurrencyAmount } from '@/modules/accounting/services/core/multiCurrencyService';
import { formatDisplayDate } from '@/utils/dateFormat';
import type { BankLineInvoice, BankLineInvoices as Read } from '@/modules/accounting/services/bank/bankLineInvoiceService';

const MUTED = 'text-sm text-[var(--ff-text-secondary)]';
const SMALL = 'text-xs text-[var(--ff-text-secondary)]';

function InvoiceCard({ invoice }: { invoice: BankLineInvoice }) {
  const money = (n: number) => formatCurrencyAmount(n, invoice.currency);
  const page = invoice.type === 'supplier_invoice' ? 'supplier-invoices' : 'customer-invoices';
  const settled = [
    `Paid ${money(invoice.applied)} of ${money(invoice.total)}`,
    ...(invoice.outstanding > 0.005 ? [`${money(invoice.outstanding)} still open`] : []),
    ...(invoice.paymentNumbers.length ? [`via ${invoice.paymentNumbers.join(', ')}`] : []),
  ].join(' · ');
  return (
    <li className="rounded-lg border border-[var(--ff-border-light)] bg-[var(--ff-bg-primary)] px-3 py-2">
      <div className="flex items-baseline justify-between gap-3">
        <p className="min-w-0 break-words text-sm text-[var(--ff-text-primary)]">
          <span className="font-semibold">{invoice.number}</span>
          {invoice.partyName && <span> · {invoice.partyName}</span>}
          {invoice.invoiceDate && <span className={SMALL}> · {formatDisplayDate(invoice.invoiceDate)}</span>}
        </p>
        <Link href={`/accounting/${page}/${invoice.id}`} target="_blank" rel="noopener noreferrer"
          aria-label={`Open ${invoice.number} in a new tab`}
          className="inline-flex shrink-0 items-center gap-1 text-sm font-medium text-teal-700 hover:underline dark:text-teal-300 max-lg:min-h-11">
          Open <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
        </Link>
      </div>
      <p className={`${SMALL} tabular-nums`}>{settled}</p>
      <ul className="mt-1 divide-y divide-[var(--ff-border-light)]">
        {invoice.lines.map((l) => (
          <li key={l.id} className="py-1">
            <div className="flex items-baseline justify-between gap-3 text-xs text-[var(--ff-text-primary)]">
              <span className="min-w-0 break-words">{l.description}</span>
              <span className="shrink-0 tabular-nums">
                {money(l.amount)}{invoice.linesExclVat && <> <span className={SMALL}>excl. VAT</span></>}
              </span>
            </div>
            <p className={`${SMALL} break-words`}>{lineDimensionText(l.dimensions)}</p>
          </li>
        ))}
      </ul>
    </li>
  );
}

/** "2 invoices, R x applied", and what of the line paid none. Only in rand, and only when every application is listed. */
function Totals({ read, received }: { read: Read; received: boolean }) {
  if (read.truncated) return <p role="status" className={SMALL}>Only the first {read.invoices.length} are listed.</p>;
  if (read.invoices.some((i) => i.currency !== 'ZAR')) return null;
  const applied = read.invoices.reduce((sum, i) => sum + i.applied, 0);
  const left = Math.abs(read.lineAmount) - applied;
  const noun = received ? 'invoice' : 'bill';
  return (
    <div className={`${SMALL} mt-1.5 tabular-nums`}>
      <p>{read.invoices.length} {noun}{read.invoices.length === 1 ? '' : 's'}, {formatMoney(applied)} applied</p>
      {left > 0.005 && <p>{formatMoney(left)} of this line is not matched to an invoice.</p>}
    </div>
  );
}

export function BankLineInvoices({ txId, received }: { txId: string; received: boolean }) {
  const { data, error, loading } = useDrawerRead<Read>(
    `/api/accounting/bank-line-invoices?id=${txId}`, 'Could not load the linked invoices - try again');
  const body = () => {
    if (loading) return <p className={MUTED}>Loading invoices…</p>;
    if (error || !data) return <p role="alert" className="text-sm text-red-600 dark:text-red-400">{error}</p>;
    if (data.invoices.length === 0) return <p className={MUTED}>No invoice is matched to this {received ? 'receipt' : 'payment'}.</p>;
    return (
      <>
        <ul className="space-y-2">{data.invoices.map((i) => <InvoiceCard key={i.id} invoice={i} />)}</ul>
        <Totals read={data} received={received} />
      </>
    );
  };
  return (
    <section aria-label="Linked invoices">
      <h3 className="mb-1 text-sm font-semibold text-[var(--ff-text-primary)]">
        {received ? 'Invoices this receipt paid' : 'Bills this payment paid'}
      </h3>
      {body()}
    </section>
  );
}
