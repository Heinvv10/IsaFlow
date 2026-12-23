/** Says, before saving, which bills posting a supplier credit note will lower and what stays on the supplier's account. */
import type { SupplierCreditPreview } from '@/modules/accounting/services/ap/supplierCreditNotePreview';
import { formatCurrency } from '@/utils/formatters';

export function SupplierCreditApplication({ preview, error }: { preview: SupplierCreditPreview | null; error: string }) {
  if (error) return <p role="alert" className="text-sm text-red-600 dark:text-red-400">{error}</p>;
  if (!preview) return null;
  if (preview.billRefusal) return <p role="alert" className="text-sm text-red-600 dark:text-red-400">{preview.billRefusal}</p>;
  return (
    <div className="text-sm text-slate-600 dark:text-slate-300" data-testid="credit-application">
      {preview.application.length > 0 ? (
        <>
          <p className="font-medium">Posting will lower:</p>
          <ul className="list-disc pl-5">
            {preview.application.map((a) => <li key={a.invoiceId}>{a.invoiceNumber} by {formatCurrency(a.amount)}</li>)}
          </ul>
        </>
      ) : <p>Posting will lower no bill.</p>}
      {preview.remainder > 0 && <p>{formatCurrency(preview.remainder)} will stay as a credit on the supplier&apos;s account.</p>}
    </div>
  );
}
