/** The journal posting this supplier credit note will write, and how it falls between the bill's accounts and the chosen one. */
import { formatCurrency } from '@/utils/formatters';
import type { PostingPreviewLine } from '@/modules/accounting/services/ap/supplierCreditPostingPreview';

interface Props {
  posting: PostingPreviewLine[] | null | undefined;
  /** The note names an ordinary bill: its expense accounts take the credit. */
  fromBill: boolean;
}

export function SupplierCreditPosting({ posting, fromBill }: Props) {
  if (!posting?.length) return null;
  return (
    <div className="space-y-1 text-xs text-ink-muted">
      {fromBill && <p>A part of the bill is divided over the bill&apos;s accounts in proportion.</p>}
      <table className="w-full">
        <caption className="text-left font-semibold">Posting will write</caption>
        <tbody>
          {posting.map((l, i) => (
            <tr key={i}>
              <td>{l.accountCode} {l.accountName}</td>
              <td className="text-right tabular-nums">{l.debit ? `Dr ${formatCurrency(l.debit)}` : `Cr ${formatCurrency(l.credit)}`}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
