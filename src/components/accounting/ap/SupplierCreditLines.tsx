/** The line items of a new supplier credit note. */
import { Plus, Trash2 } from 'lucide-react';
import { AmountInput } from '@/components/ui/AmountInput';
import { formatCurrency } from '@/utils/formatters';
import { DOCUMENT_LINE_VAT_TYPES, vatTypeLabel } from '@/modules/accounting/services/shared/vatTypes';

/** `vatType` '' is not chosen yet: an opening balance's VAT is never filled in for the person. */
export interface CreditLine { description: string; quantity: number; unitPrice: number; vatType: (typeof DOCUMENT_LINE_VAT_TYPES)[number] | 'no_vat' | '' }

interface Props {
  lines: CreditLine[];
  /** Offered only for an opening balance bill. */
  noVat: boolean;
  vatDate: string;
  amountOf: (line: CreditLine) => number;
  className: string;
  inputClassName: string;
  onAdd: () => void;
  onChange: (index: number, patch: Partial<CreditLine>) => void;
  onRemove: (index: number) => void;
}

export function SupplierCreditLines({ lines, noVat, vatDate, amountOf, className, inputClassName, onAdd, onChange, onRemove }: Props) {
  return (
              <div className={`${className} overflow-hidden`}>
                <div className="px-5 py-4 border-b border-slate-100 dark:border-slate-800 flex items-center justify-between">
                  <h3 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
                    <span className="w-5 h-5 rounded bg-amber-500/10 flex items-center justify-center text-amber-500 text-xs font-bold">2</span>
                    Line Items
                  </h3>
                  <button type="button" onClick={onAdd} className="inline-flex items-center gap-1 text-xs px-2.5 py-1.5 rounded-lg bg-brand-600 hover:bg-brand-700 text-white font-semibold transition-colors">
                    <Plus className="h-3 w-3" /> Add Line
                  </button>
                </div>
                <div className="rounded-xl border border-slate-200 dark:border-slate-800 overflow-hidden max-lg:overflow-x-auto m-3">
                  <table className="w-full text-sm">
                    <thead className="bg-slate-50 dark:bg-slate-800/60">
                      <tr>
                        <th className="px-3 py-2 text-left text-xs font-semibold text-ink-muted">Description</th>
                        <th className="px-3 py-2 text-right text-xs font-semibold text-ink-muted w-20">Qty</th>
                        <th className="px-3 py-2 text-right text-xs font-semibold text-ink-muted w-28">Unit Price</th>
                        <th className="px-3 py-2 text-left text-xs font-semibold text-ink-muted w-36">VAT Type</th>
                        <th className="px-3 py-2 text-right text-xs font-semibold text-ink-muted w-28">Total</th>
                        <th className="w-9" />
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                      {lines.map((li, idx) => (
                        <tr key={idx} className="group hover:bg-slate-50/50 dark:hover:bg-slate-800/20 transition-colors">
                          <td className="px-2 py-2"><input type="text" aria-label={`Line ${idx + 1} description`} value={li.description} onChange={e => onChange(idx, { description: e.target.value })} placeholder="Item description" className={inputClassName} required /></td>
                          <td className="px-2 py-2"><AmountInput aria-label={`Line ${idx + 1} quantity`} min={0.001} decimals={3} value={li.quantity} onValueChange={n => onChange(idx, { quantity: n })} className={`${inputClassName} text-right`} /></td>
                          <td className="px-2 py-2"><AmountInput aria-label={`Line ${idx + 1} unit price`} placeholder="0.00" min={0} decimals={6} value={li.unitPrice} onValueChange={n => onChange(idx, { unitPrice: n })} className={`${inputClassName} text-right`} /></td>
                          <td className="px-2 py-2">
                            <select name="vatType" aria-label={`Line ${idx + 1} VAT type`} value={li.vatType} onChange={e => onChange(idx, { vatType: e.target.value as CreditLine['vatType'] })} className={inputClassName}>
                              {li.vatType === '' && <option value="">Choose VAT</option>}
                              {[...DOCUMENT_LINE_VAT_TYPES, ...(noVat ? ['no_vat' as const] : [])].map(v => <option key={v} value={v}>{vatTypeLabel(v, vatDate)}</option>)}
                            </select>
                          </td>
                          <td className="px-3 py-2 text-right tabular-nums text-xs font-semibold text-slate-700 dark:text-slate-300">
                            {formatCurrency(amountOf(li))}
                          </td>
                          <td className="px-2 py-2">
                            <button type="button" aria-label={`Remove line ${idx + 1}`} onClick={() => onRemove(idx)} disabled={lines.length === 1} className="p-1.5 rounded-lg text-slate-700 dark:text-slate-300 hover:text-red-500 hover:bg-red-50 dark:hover:bg-red-900/20 transition-colors opacity-0 group-hover:opacity-100 disabled:opacity-20">
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
  );
}
