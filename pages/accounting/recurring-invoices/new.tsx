/**
 * New Recurring Invoice — redesigned with IsaFlow design system. Lines carry VAT per line (migration 1068): the shared
 * grid (Excluding / Including / No VAT), priced at the first run date; the summary is the grid's totals, which is what
 * the first run mints at that date's rate (recurringFormVat builds the body).
 */
import { useState, useEffect } from 'react';
import { useRouter } from 'next/router';
import { AppLayout } from '@/components/layout/AppLayout';
import { RefreshCw, Loader2, AlertCircle, Receipt } from 'lucide-react';
import { apiFetch, assertOk, apiErrorMessage } from '@/lib/apiFetch';
import { log } from '@/lib/logger';
import { LineItemsSection } from '@/components/accounting/recurringInvoices/LineItemsSection';
import { blankTemplateLine, templateLineNotes, templateLinesBody, type TemplateFormLine } from '@/components/accounting/recurringInvoices/recurringFormVat';
import { useRecurringVatLines } from '@/components/accounting/recurringInvoices/useRecurringVatLines';
import { formTotals } from '@/components/accounting/customer-invoices/formVat';
import type { TaxMode } from '@/components/accounting/customer-invoices/taxMode';
import { localISODate } from '@/lib/dateUtils';
import { formatMoney } from '@/lib/money/formatMoney';
import { PageHeader, DateField } from '@/components/ui';
import { useDateGate } from '@/hooks/useDateGate';

interface Customer { id: string; name?: string; company_name?: string }

const FREQ_OPTIONS = [
  { value: 'weekly', label: 'Weekly' },
  { value: 'monthly', label: 'Monthly' },
  { value: 'quarterly', label: 'Quarterly' },
  { value: 'annually', label: 'Annually' },
];

const inp = 'w-full px-3 py-2 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg text-sm text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-amber-500/30 focus:border-amber-500 transition-colors';
const lbl = 'block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1.5';
const card = 'bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-sm';

export default function NewRecurringInvoicePage() {
  const router = useRouter();
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const dates = useDateGate();

  const today = localISODate();
  const [form, setForm] = useState({
    templateName: '',
    clientId: '',
    frequency: 'monthly',
    nextRunDate: today,
    endDate: '',
    description: '',
    autoSendEmail: false,
  });
  const [lines, setLines] = useState<TemplateFormLine[]>(() => [blankTemplateLine()]);
  const [taxMode, setTaxMode] = useState<TaxMode>('exclusive');
  const vat = useRecurringVatLines({ clientId: form.clientId, date: form.nextRunDate, lines, setLines, taxMode, setTaxMode });
  const built = templateLinesBody(lines, vat.mode, vat.types, form.nextRunDate, { defaultUnknown: vat.defaultUnknown });

  useEffect(() => {
    apiFetch('/api/accounting/customers')
      .then(async r => { await assertOk(r, 'Could not load customers - try again'); return r.json(); })
      .then((json: { data?: unknown }) => {
        const d = json.data;
        const list = Array.isArray(d) ? d : (d as { clients?: Customer[] })?.clients ?? [];
        setCustomers(list as Customer[]);
      })
      .catch(err => { log.error('Failed to load customers', { error: err }, 'recurring-new'); setError(apiErrorMessage(err, 'Could not load customers - try again')); });
  }, []);

  const { subtotal, tax, total } = formTotals(lines, vat.types, vat.mode, form.nextRunDate);
  const fmtR = (n: number) => formatMoney(n);

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (dates.blocked) return;
    setError('');
    if (form.endDate && form.endDate < form.nextRunDate) { setError('The end date cannot be before the first run date.'); return; }
    if (!form.clientId) { setError('Please select a customer'); return; }
    if (vat.pending) return; // the customer's VAT default is still being read (Save is disabled meanwhile)
    if ('problem' in built) { setError(built.problem); return; }
    setSubmitting(true);
    try {
      const selectedCustomer = customers.find(c => c.id === form.clientId);
      const payload = {
        templateName: form.templateName || `Recurring - ${selectedCustomer?.company_name ?? selectedCustomer?.name ?? 'Invoice'}`,
        clientId: form.clientId,
        frequency: form.frequency,
        nextRunDate: form.nextRunDate,
        endDate: form.endDate || undefined,
        description: form.description || undefined,
        ...built.body,
      };
      const res = await apiFetch('/api/accounting/recurring-invoices', {
        method: 'POST', body: JSON.stringify(payload),
      });
      await assertOk(res, 'Could not create the recurring invoice - try again');
      try { await router.push('/accounting/recurring-invoices'); } catch (e) { log.warn('navigation failed', { error: e }, 'recurring-invoices-new'); }
    } catch (err) {
      log.error('Failed to create recurring invoice', { error: err }, 'recurring-new');
      setError(apiErrorMessage(err, 'Could not create the recurring invoice - try again'));
    } finally { setSubmitting(false); }
  };

  return (
    <AppLayout>
      <div className="min-h-screen bg-slate-50 dark:bg-[var(--ff-bg-primary)]">
        <PageHeader
          icon={RefreshCw}
          title="Recurring Invoice"
          breadcrumb={[{ label: 'Recurring Invoices', href: '/accounting/recurring-invoices' }, { label: 'New template' }]}
          className="mb-0"
        />

        <div className="p-6 xl:p-8">
          <form onSubmit={e => void handleSubmit(e)}>
            <div className="max-w-6xl mx-auto flex flex-col lg:flex-row gap-6 items-stretch lg:items-start">
              <div className="flex-1 min-w-0 space-y-5">
                {error && (
                  <div className="p-3 bg-red-50 dark:bg-red-900/20 rounded-xl border border-red-200 dark:border-red-800 text-red-700 dark:text-red-400 text-sm flex items-center gap-2">
                    <AlertCircle className="h-4 w-4 flex-shrink-0" />{error}
                  </div>
                )}

                <div className={`${card} p-5`}>
                  <h3 className="text-sm font-semibold text-slate-900 dark:text-white mb-4 flex items-center gap-2">
                    <span className="w-5 h-5 rounded bg-amber-500/10 flex items-center justify-center text-amber-500 text-xs font-bold">1</span>
                    Template Details
                  </h3>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div>
                      <label htmlFor="recurring-invoices-new-template-name" className={lbl}>Template name</label>
                      <input id="recurring-invoices-new-template-name" name="templateName" className={inp} value={form.templateName} onChange={e => setForm(f => ({ ...f, templateName: e.target.value }))} placeholder="e.g. Monthly Retainer — Acme Corp" />
                    </div>
                    <div>
                      <label htmlFor="recurring-invoices-new-client-id" className={lbl}>Customer *</label>
                      <select id="recurring-invoices-new-client-id" name="clientId" className={inp} value={form.clientId} onChange={e => setForm(f => ({ ...f, clientId: e.target.value }))} required>
                        <option value="">Select customer…</option>
                        {customers.map(c => <option key={c.id} value={c.id}>{c.company_name ?? c.name}</option>)}
                      </select>
                    </div>
                    <div>
                      <label htmlFor="recurring-invoices-new-description" className={lbl}>Description</label>
                      <input id="recurring-invoices-new-description" name="description" className={inp} value={form.description} onChange={e => setForm(f => ({ ...f, description: e.target.value }))} placeholder="Shown on generated invoices" />
                    </div>
                    <p className="text-xs text-[var(--ff-text-tertiary)] self-end pb-2">
                      Each invoice is due by the customer&apos;s payment terms, else the company default, counted from the day it is created.
                    </p>
                  </div>
                </div>

                <div className={`${card} p-5`}>
                  <h3 className="text-sm font-semibold text-slate-900 dark:text-white mb-4 flex items-center gap-2">
                    <span className="w-5 h-5 rounded bg-amber-500/10 flex items-center justify-center text-amber-500 text-xs font-bold">2</span>
                    Schedule
                  </h3>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                    <div>
                      <label htmlFor="recurring-invoices-new-frequency" className={lbl}>Frequency *</label>
                      <select id="recurring-invoices-new-frequency" name="frequency" className={inp} value={form.frequency} onChange={e => setForm(f => ({ ...f, frequency: e.target.value }))} required>
                        {FREQ_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
                      </select>
                    </div>
                    <div>
                      <DateField label="First Run Date" required name="nextRunDate" value={form.nextRunDate || null}
                        onChange={dates.bind('nextRunDate', iso => setForm(f => ({ ...f, nextRunDate: iso })), form.nextRunDate)} />
                    </div>
                    <div>
                      <DateField label="End Date (optional)" name="endDate" value={form.endDate || null} minDate={form.nextRunDate || undefined}
                        onChange={dates.bind('endDate', iso => setForm(f => ({ ...f, endDate: iso })), form.endDate)} />
                    </div>
                  </div>
                  <div className="mt-4 pt-4 border-t border-slate-100 dark:border-slate-800">
                    <label className="flex items-center gap-2.5 cursor-pointer">
                      <input type="checkbox" name="autoSendEmail" checked={form.autoSendEmail} onChange={e => setForm(f => ({ ...f, autoSendEmail: e.target.checked }))} className="w-4 h-4 rounded border-slate-300 dark:border-slate-600 text-amber-500 focus:ring-amber-500/30" />
                      <span className="text-sm text-slate-600 dark:text-slate-400">Auto-send email to customer on each invoice generation</span>
                    </label>
                  </div>
                </div>

                <div className={`${card} overflow-hidden`}>
                  <div className="px-5 py-4 border-b border-slate-100 dark:border-slate-800">
                    <h3 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
                      <span className="w-5 h-5 rounded bg-amber-500/10 flex items-center justify-center text-amber-500 text-xs font-bold">3</span>
                      Line Items
                    </h3>
                  </div>
                  <div className="p-5">
                    <LineItemsSection lines={lines} setLines={setLines} types={vat.types} mode={vat.mode} modeSwitch={vat.modeSwitch} notes={templateLineNotes(lines, vat.mode, vat.types)}
                      date={form.nextRunDate} customerVat={vat.customerVat} defaultUnknown={vat.defaultUnknown} />
                  </div>
                </div>
              </div>

              <div className="w-full lg:w-72 shrink-0">
                <div className="sticky top-6">
                  <div className={`${card} p-5`}>
                    <div className="flex items-center gap-2 mb-5">
                      <Receipt className="w-4 h-4 text-amber-500" />
                      <h3 className="text-sm font-semibold text-slate-900 dark:text-white">Template Summary</h3>
                    </div>
                    <div className="space-y-3">
                      <div className="flex justify-between text-sm">
                        <span className="text-slate-500 dark:text-slate-400">Subtotal</span>
                        <span className="tabular-nums text-slate-900 dark:text-slate-100">{fmtR(subtotal)}</span>
                      </div>
                      <div className="flex justify-between text-sm">
                        <span className="text-slate-500 dark:text-slate-400">VAT</span>
                        <span className="tabular-nums text-slate-900 dark:text-slate-100">{fmtR(tax)}</span>
                      </div>
                      <div className="h-px bg-slate-100 dark:bg-slate-800" />
                      <div className="flex justify-between">
                        <span className="text-sm font-semibold text-slate-900 dark:text-white">Total per Run</span>
                        <span className="tabular-nums font-bold text-lg text-amber-500">{fmtR(total)}</span>
                      </div>
                      {form.frequency && (
                        <p className="text-xs text-slate-500 dark:text-slate-400 capitalize">{form.frequency} billing starting {form.nextRunDate || '—'}</p>
                      )}
                    </div>
                    <button type="submit" disabled={submitting || vat.pending} className="w-full mt-6 py-3 bg-brand-600 hover:bg-brand-700 text-white font-semibold rounded-xl transition-colors shadow-lg shadow-amber-500/20 disabled:opacity-50 flex items-center justify-center gap-2 text-sm">
                      {submitting ? <><Loader2 className="h-4 w-4 animate-spin" />Creating…</> : <><RefreshCw className="h-4 w-4" />Create Recurring Invoice</>}
                    </button>
                  </div>
                  <p className="text-xs text-slate-500 dark:text-slate-400 text-center px-2 mt-3">Template will be active immediately and generate invoices on each run date.</p>
                </div>
              </div>
            </div>
          </form>
        </div>
      </div>
    </AppLayout>
  );
}
