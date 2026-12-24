/** What a new supplier credit note is for: a bill, or else an account; and what posting it will lower. */
import { AccountPicker } from '@/components/ui';
import { formatCurrency } from '@/utils/formatters';
import type { CreditableBill, SupplierCreditPreview } from '@/modules/accounting/services/ap/supplierCreditNotePreview';
import { SupplierCreditApplication } from './SupplierCreditApplication';
import { SupplierCreditPosting } from './SupplierCreditPosting';
import { SupplierCreditKeepChoice } from './SupplierCreditKeepChoice';

interface Props {
  bills: CreditableBill[];
  preview: SupplierCreditPreview | null;
  error: string;
  billId: string;
  accountId: string;
  openingBalance: boolean;
  /** The note is for more than is left of the chosen bill, so the rest needs an account. */
  overBill: boolean;
  /** The note's amount excluding VAT. */
  net: number;
  /** The VAT the note's lines come to. */
  vat?: number;
  onBillId: (id: string) => void;
  onAccountId: (id: string) => void;
  keep: boolean;
  onKeep: (keep: boolean) => void;
}

const field = 'w-full px-3 py-2 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg text-sm text-slate-900 dark:text-slate-100';

export function SupplierCreditTarget({ bills, preview, error, billId, accountId, openingBalance, overBill, net, vat, onBillId, onAccountId, keep, onKeep }: Props) {
  return (
    <div className="space-y-3">
      <div>
        <label htmlFor="supplier-credit-bill" className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1.5">Bill being credited</label>
        <select id="supplier-credit-bill" value={billId} onChange={(e) => onBillId(e.target.value)} className={field}>
          <option value="">No particular bill</option>
          {bills.map((b) => (
            <option key={b.id} value={b.id}>
              {b.invoiceNumber} - {formatCurrency(b.totalAmount)} ({b.status === 'paid' ? 'paid' : `${formatCurrency(b.outstanding)} open`})
            </option>
          ))}
        </select>
      </div>
      {openingBalance && (
        <p className="text-sm text-amber-700 dark:text-amber-400">
          This bill came in as an opening balance. Take the VAT from the supplier&apos;s credit note, and choose No VAT if the VAT
          on this bill was never claimed.
        </p>
      )}
      {preview?.overBill && <p className="text-sm text-amber-700 dark:text-amber-400">{preview.overBill}</p>}
      {preview && preview.vat !== null && vat !== undefined && preview.vat !== vat && (
        <p className="text-sm text-ink-muted">VAT on this credit note is {formatCurrency(preview.vat)}, what is left of the bill&apos;s VAT.</p>
      )}
      {billId && preview?.inactiveAccount && (
        <p className="text-sm text-amber-700 dark:text-amber-400">
          {preview.inactiveAccount}, which this bill was booked to, is inactive now. Choose the account to credit, or reactivate it.
        </p>
      )}
      {billId && !openingBalance && !overBill && !preview?.inactiveAccount
        ? <p className="text-xs text-ink-muted">The account and cost centre come from the bill&apos;s lines.</p>
        : <AccountPicker label="Account to credit" value={accountId || null} onChange={(v) => onAccountId(v ?? '')} />}
      {!billId && <SupplierCreditKeepChoice keep={keep} onKeep={onKeep} />}
      {!billId && keep && (
        <p className="text-xs text-ink-muted">A draft cannot hold this choice, so it can only be posted now.</p>
      )}
      <SupplierCreditPosting posting={preview?.posting} fromBill={!!billId && !openingBalance}
        rest={overBill ? Math.max(0, net - (preview?.billLeft?.net ?? net)) : 0} />
      <SupplierCreditApplication preview={preview} error={error} />
    </div>
  );
}
