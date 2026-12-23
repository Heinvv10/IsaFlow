/**
 * New Supplier Credit Note Page
 */
import { useEffect, useState } from 'react';
import { useRouter } from 'next/router';
import { AppLayout } from '@/components/layout/AppLayout';
import { Plus, Trash2, Loader2, Receipt, FileText } from 'lucide-react';
import { formatCurrency } from '@/utils/formatters';
import { apiFetch, assertOk, apiErrorMessage } from '@/lib/apiFetch';
import { log } from '@/lib/logger';
import { SupplierSelect } from '@/components/accounting/supplier-invoices/SupplierSelect';
import { SupplierCreditTarget } from '@/components/accounting/ap/SupplierCreditTarget';
import { useSupplierCreditPreview } from '@/components/accounting/ap/useSupplierCreditPreview';
import { localISODate } from '@/lib/dateUtils';
import { PageHeader, DateField } from '@/components/ui';
import { useDateGate } from '@/hooks/useDateGate';
import { AmountInput } from '@/components/ui/AmountInput';
import { isRatedDate } from '@/lib/vat/standardRate';
import { DOCUMENT_LINE_VAT_TYPES, vatTypeLabel } from '@/modules/accounting/services/shared/vatTypes';
import { lineAmount, vatDocumentTotals, vatLineAmounts } from '@/modules/accounting/services/shared/vatLineAmounts';

interface LineItem { description: string; quantity: number; unitPrice: number; vatType: (typeof DOCUMENT_LINE_VAT_TYPES)[number] }

const inp = 'w-full px-3 py-2 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg text-sm text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-amber-500/30 focus:border-amber-500 transition-colors';
const lbl = 'block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1.5';
const card = 'bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-sm';

/** The line's amount as the server prices it; 0 while a field is mid-edit (empty, NaN, absurd). */
const pricedAmount = (li: LineItem): number =>
  (Number.isFinite(li.quantity) && Number.isFinite(li.unitPrice) && Math.abs(li.quantity * li.unitPrice) < 1e13
    ? lineAmount(li.quantity, li.unitPrice) : 0);

const emptyLine = (): LineItem => ({ description: '', quantity: 1, unitPrice: 0, vatType: 'standard' });

export default function NewSupplierCreditNotePage() {
  const router = useRouter();
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitAction, setSubmitAction] = useState<'draft' | 'post'>('draft');
  const [error, setError] = useState('');
  const dates = useDateGate();
  // R-035: the draft a refused create-and-post kept. Posting again opens it —
  // a second POST would create a second draft.
  const [keptDraftId, setKeptDraftId] = useState<string | null>(null);
  const [form, setForm] = useState({
    supplierId: '',
    creditDate: localISODate(),
    reference: '',
    description: '',
    notes: '',
  });
  const [lineItems, setLineItems] = useState<LineItem[]>([emptyLine()]);

  // As the server prices it (shared/vatLineAmounts): VAT per line, by its type, at the rate of the credit date.
  // A date mid-edit has no rate to read and must not throw in render: preview at today's until it is whole.
  const vatDate = isRatedDate(form.creditDate) ? form.creditDate : localISODate();
  const { subtotal, vat: vatAmount, total } = vatDocumentTotals(lineItems.map((li) => {
    return vatLineAmounts(pricedAmount(li), li.vatType, vatDate);
  }));

  const [billId, setBillId] = useState('');
  const [accountId, setAccountId] = useState('');
  const target = useSupplierCreditPreview(form.supplierId, billId, total);
  // "Credit this bill" on a bill page arrives with both.
  const { supplierId: fromSupplier, billId: fromBill } = router.query;
  useEffect(() => {
    if (typeof fromSupplier !== 'string' || typeof fromBill !== 'string') return;
    setForm(f => ({ ...f, supplierId: fromSupplier }));
    setBillId(fromBill);
  }, [fromSupplier, fromBill]);

  const updateLine = (idx: number, patch: Partial<LineItem>) =>
    setLineItems(prev => prev.map((li, i) => i === idx ? { ...li, ...patch } : li));
  const removeLine = (idx: number) => {
    if (lineItems.length === 1) return;
    setLineItems(prev => prev.filter((_, i) => i !== idx));
  };

  const openDraft = async (id: string) => {
    try { await router.push(`/accounting/supplier-credit-notes/${id}`); } catch (e) { log.warn('navigation failed', { error: e }, 'supplier-credit-notes-new'); }
  };

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (dates.blocked) return;
    if (keptDraftId) { await openDraft(keptDraftId); return; }
    if (!form.supplierId) { setError('Please select a supplier'); return; }
    if (!billId && !accountId) { setError('Choose the bill being credited, or the account to credit'); return; }
    if (submitAction === 'post' && !target.preview) { setError('Wait for the list of bills this will lower, then post'); return; }
    if (lineItems.some(li => !li.description.trim())) { setError('All line items need a description'); return; }
    if (lineItems.some(li => li.quantity <= 0 || li.unitPrice <= 0)) {
      setError('All line items need a positive quantity and unit price');
      return;
    }
    setError('');
    setIsSubmitting(true);
    try {
      const res = await apiFetch('/api/accounting/supplier-credit-notes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          supplierId: form.supplierId,
          ...(billId ? { supplierInvoiceId: billId } : { glAccountId: accountId }),
          ...(submitAction === 'post' ? { expectedApplication: target.preview!.application } : {}),
          creditDate: form.creditDate,
          reference: form.reference || undefined,
          description: form.description || undefined,
          lineItems,
          notes: form.notes || undefined,
          submitAction,
        }),
      });
      // R-035: approval refused the post AFTER the draft was created, and the
      // server kept it (409 naming it). Go to it — its page offers Submit for approval.
      if (res.status === 409) {
        const body = await res.clone().json() as { error?: { message?: string; details?: { creditNoteId?: string; reason?: string } } };
        // Nothing was saved: show the bills as they are now.
        if (body.error?.details?.reason === 'OPEN_BILLS_CHANGED') target.reload();
        const keptId = body.error?.details?.creditNoteId;
        if (keptId) {
          setKeptDraftId(keptId);
          setError(`${body.error?.message ?? 'The credit note needs approval before it can be posted.'} `
            + 'It was saved as a draft: submit it for approval from its page.');
          await openDraft(keptId);
          return;
        }
      }
      await assertOk(res, 'Could not create the credit note - try again');
      try { await router.push('/accounting/supplier-credit-notes'); } catch (e) { log.warn('navigation failed', { error: e }, 'supplier-credit-notes-new'); }
    } catch (err) {
      setError(apiErrorMessage(err, 'Could not create the credit note - try again'));
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <AppLayout>
      <div className="min-h-screen bg-slate-50 dark:bg-[var(--ff-bg-primary)]">
        <PageHeader
          icon={FileText}
          title="Supplier Credit Note"
          breadcrumb={[{ label: 'Supplier Credit Notes', href: '/accounting/supplier-credit-notes' }, { label: 'New credit note' }]}
          className="mb-0"
        />

        <form onSubmit={e => { void handleSubmit(e); }} className="p-6 xl:p-8">
          <div className="max-w-6xl mx-auto flex flex-col lg:flex-row gap-6 items-stretch lg:items-start">
            {/* Left column */}
            <div className="flex-1 min-w-0 space-y-5">
              {error && (
                <div className="p-3 bg-red-50 dark:bg-red-900/20 rounded-xl border border-red-200 dark:border-red-800 text-red-700 dark:text-red-400 text-sm">{error}</div>
              )}

              {/* Section 1 — Details */}
              <div className={`${card} p-5`}>
                <h3 className="text-sm font-semibold text-slate-900 dark:text-white mb-4 flex items-center gap-2">
                  <span className="w-5 h-5 rounded bg-amber-500/10 flex items-center justify-center text-amber-500 text-xs font-bold">1</span>
                  Credit Note Details
                </h3>
                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <label className={lbl}>Supplier *</label>
                    <SupplierSelect companyFirst required value={form.supplierId} inputClassName={inp} onChange={id => { setForm(f => ({ ...f, supplierId: id })); setBillId(''); }} />
                  </div>
                  <div>
                    <DateField label="Credit Note Date" required postingDate="draft" name="creditDate" value={form.creditDate || null}
                      onChange={dates.bind('creditDate', iso => setForm(f => ({ ...f, creditDate: iso })), form.creditDate)} />
                  </div>
                  <div>
                    <label htmlFor="supplier-credit-notes-new-reference" className={lbl}>Reference number</label>
                    <input id="supplier-credit-notes-new-reference" type="text" name="reference" value={form.reference} onChange={e => setForm(f => ({ ...f, reference: e.target.value }))} className={inp} placeholder="Auto-generated if blank" />
                  </div>
                  <div>
                    <label htmlFor="supplier-credit-notes-new-description" className={lbl}>Description</label>
                    <input id="supplier-credit-notes-new-description" type="text" name="description" value={form.description} onChange={e => setForm(f => ({ ...f, description: e.target.value }))} className={inp} placeholder="Reason for credit note" />
                  </div>
                </div>
              </div>

              <div className={`${card} p-5`}>
                <SupplierCreditTarget bills={target.bills} preview={target.preview} error={target.error}
                  billId={billId} accountId={accountId} onBillId={setBillId} onAccountId={setAccountId} />
              </div>

              {/* Section 2 — Line Items */}
              <div className={`${card} overflow-hidden`}>
                <div className="px-5 py-4 border-b border-slate-100 dark:border-slate-800 flex items-center justify-between">
                  <h3 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
                    <span className="w-5 h-5 rounded bg-amber-500/10 flex items-center justify-center text-amber-500 text-xs font-bold">2</span>
                    Line Items
                  </h3>
                  <button type="button" onClick={() => setLineItems(prev => [...prev, emptyLine()])} className="inline-flex items-center gap-1 text-xs px-2.5 py-1.5 rounded-lg bg-brand-600 hover:bg-brand-700 text-white font-semibold transition-colors">
                    <Plus className="h-3 w-3" /> Add Line
                  </button>
                </div>
                <div className="rounded-xl border border-slate-200 dark:border-slate-800 overflow-hidden max-lg:overflow-x-auto m-3">
                  <table className="w-full text-sm">
                    <thead className="bg-slate-50 dark:bg-slate-800/60">
                      <tr>
                        <th className="px-3 py-2 text-left text-xs font-semibold text-slate-500 dark:text-slate-400">Description</th>
                        <th className="px-3 py-2 text-right text-xs font-semibold text-slate-500 dark:text-slate-400 w-20">Qty</th>
                        <th className="px-3 py-2 text-right text-xs font-semibold text-slate-500 dark:text-slate-400 w-28">Unit Price</th>
                        <th className="px-3 py-2 text-left text-xs font-semibold text-slate-500 dark:text-slate-400 w-36">VAT Type</th>
                        <th className="px-3 py-2 text-right text-xs font-semibold text-slate-500 dark:text-slate-400 w-28">Total</th>
                        <th className="w-9" />
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                      {lineItems.map((li, idx) => (
                        <tr key={idx} className="group hover:bg-slate-50/50 dark:hover:bg-slate-800/20 transition-colors">
                          <td className="px-2 py-2"><input type="text" value={li.description} onChange={e => updateLine(idx, { description: e.target.value })} placeholder="Item description" className={inp} required /></td>
                          <td className="px-2 py-2"><AmountInput aria-label={`Line ${idx + 1} quantity`} min={0.001} decimals={3} value={li.quantity} onValueChange={n => updateLine(idx, { quantity: n })} className={`${inp} text-right`} /></td>
                          <td className="px-2 py-2"><AmountInput aria-label={`Line ${idx + 1} unit price`} placeholder="0.00" min={0} decimals={6} value={li.unitPrice} onValueChange={n => updateLine(idx, { unitPrice: n })} className={`${inp} text-right`} /></td>
                          <td className="px-2 py-2">
                            <select name="vatType" aria-label={`Line ${idx + 1} VAT type`} value={li.vatType} onChange={e => updateLine(idx, { vatType: e.target.value as LineItem['vatType'] })} className={inp}>
                              {DOCUMENT_LINE_VAT_TYPES.map(v => <option key={v} value={v}>{vatTypeLabel(v, vatDate)}</option>)}
                            </select>
                          </td>
                          <td className="px-3 py-2 text-right tabular-nums text-xs font-semibold text-slate-700 dark:text-slate-300">
                            {formatCurrency(pricedAmount(li))}
                          </td>
                          <td className="px-2 py-2">
                            <button type="button" aria-label={`Remove line ${idx + 1}`} onClick={() => removeLine(idx)} disabled={lineItems.length === 1} className="p-1.5 rounded-lg text-slate-700 dark:text-slate-300 hover:text-red-500 hover:bg-red-50 dark:hover:bg-red-900/20 transition-colors opacity-0 group-hover:opacity-100 disabled:opacity-20">
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Section 3 — Notes */}
              <div className={`${card} p-5`}>
                <h3 className="text-sm font-semibold text-slate-900 dark:text-white mb-4 flex items-center gap-2">
                  <span className="w-5 h-5 rounded bg-amber-500/10 flex items-center justify-center text-amber-500 text-xs font-bold">3</span>
                  Notes
                </h3>
                <textarea name="notes" value={form.notes} onChange={e => setForm(f => ({ ...f, notes: e.target.value }))} rows={3} placeholder="Internal notes (optional)" className={`${inp} resize-none`} />
              </div>
            </div>

            {/* Right column — sticky summary */}
            <div className="w-full lg:w-72 shrink-0">
              <div className="sticky top-6">
                <div className={`${card} p-5`}>
                  <div className="flex items-center gap-2 mb-5">
                    <Receipt className="w-4 h-4 text-amber-500" />
                    <h3 className="text-sm font-semibold text-slate-900 dark:text-white">Summary</h3>
                  </div>
                  <div className="space-y-3">
                    <div className="flex justify-between text-sm">
                      <span className="text-slate-500 dark:text-slate-400">Subtotal</span>
                      <span className="tabular-nums text-slate-900 dark:text-slate-100">{formatCurrency(subtotal)}</span>
                    </div>
                    <div className="flex justify-between text-sm">
                      <span className="text-slate-500 dark:text-slate-400">VAT</span>
                      <span className="tabular-nums text-slate-900 dark:text-slate-100">{formatCurrency(vatAmount)}</span>
                    </div>
                    <div className="h-px bg-slate-100 dark:bg-slate-800" />
                    <div className="flex justify-between">
                      <span className="text-sm font-semibold text-slate-900 dark:text-white">Total</span>
                      <span className="tabular-nums font-bold text-lg text-amber-500">{formatCurrency(total)}</span>
                    </div>
                  </div>

                  <div className="flex flex-col gap-2 mt-6">
                    <button type="submit" onClick={() => setSubmitAction('post')} disabled={isSubmitting} className="w-full py-3 bg-brand-600 hover:bg-brand-700 text-white font-semibold rounded-xl transition-colors shadow-lg shadow-amber-500/20 disabled:opacity-50 flex items-center justify-center gap-2 text-sm">
                      {isSubmitting && submitAction === 'post' ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
                      Post Credit Note
                    </button>
                    <button type="submit" onClick={() => setSubmitAction('draft')} disabled={isSubmitting} className="w-full py-2.5 border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-400 hover:bg-slate-50 dark:hover:bg-slate-800 font-medium rounded-xl transition-colors disabled:opacity-50 flex items-center justify-center gap-2 text-sm">
                      {isSubmitting && submitAction === 'draft' ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
                      Save as Draft
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </form>
      </div>
    </AppLayout>
  );
}
