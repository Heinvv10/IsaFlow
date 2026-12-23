/**
 * Edit form for one recurring invoice template (the page supplies AppLayout). The page renders it with
 * key={id}, so every piece of per-template state (form, lines, date-gate refusals, error, submitting) is
 * fresh for each template. Lines carry VAT per line (migration 1068): the shared grid, priced at the next
 * run date, the body from recurringFormVat (a legacy template left unchanged keeps its stored figures).
 */

import { useState, useEffect, useRef } from 'react';
import { useRouter } from 'next/router';
import Link from 'next/link';
import {
  ArrowLeft, Repeat, Loader2, AlertCircle, Save,
} from 'lucide-react';
import { apiFetch, assertOk, apiErrorMessage } from '@/lib/apiFetch';
import { log } from '@/lib/logger';
import { LineItemsSection } from './LineItemsSection';
import { DateField } from '@/components/ui';
import { useDateGate } from '@/hooks/useDateGate';
import { datePayload, endBeforeNextRefused } from './recurringEditDates';
import { templateVersion, useRecurringTemplateLoad } from './useRecurringTemplateLoad';
import { useRecurringVatLines } from './useRecurringVatLines';
import { keptFigures, subCentNote, templateLinesBody } from './recurringFormVat';

interface Customer { id: string; name?: string; company_name?: string }

const FREQ_OPTIONS = [
  { value: 'weekly', label: 'Weekly' },
  { value: 'monthly', label: 'Monthly' },
  { value: 'quarterly', label: 'Quarterly' },
  { value: 'annually', label: 'Annually' },
];

export function RecurringInvoiceEditor({ id }: { id: string }) {
  const router = useRouter();

  const [customers, setCustomers] = useState<Customer[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [customersError, setCustomersError] = useState('');
  const dates = useDateGate();
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const { form, setForm, lines, setLines, taxMode, setTaxMode, original, version, loading, loaded, loadError, loadedDates, apply } = useRecurringTemplateLoad(id);
  // Saved, but the answer could not be read: the page no longer knows the version its next save would be based on.
  const [savedUnknown, setSavedUnknown] = useState(false);
  const vat = useRecurringVatLines({ clientId: form.clientId, date: form.nextRunDate, lines, setLines, taxMode, setTaxMode });
  const built = templateLinesBody(lines, vat.mode, vat.types, form.nextRunDate, { loaded: original.current, defaultUnknown: vat.defaultUnknown });
  const kept = keptFigures({ loaded: original.current, lines, mode: vat.mode, types: vat.types, date: form.nextRunDate });
  // A changed legacy template whose untouched line holds more than 2 decimals: said at that line; Save shows it too.
  const note = subCentNote(lines, vat.mode, original.current, vat.types);

  useEffect(() => {
    apiFetch('/api/accounting/customers')
      .then(async r => { await assertOk(r, 'Could not load customers - try again'); return r.json(); })
      .then((json: { data?: unknown }) => {
        const d = json.data;
        const list = Array.isArray(d) ? d : (d as { clients?: Customer[] })?.clients ?? [];
        setCustomers(list as Customer[]);
      })
      .catch(err => {
        log.error('Failed to load customers', { error: err }, 'recurring-edit');
        setCustomersError(apiErrorMessage(err, 'Could not load customers - try again'));
      });
  }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!loaded || savedUnknown) return;
    if (dates.blocked) { setError('Fix the date marked in red before saving.'); return; }
    setError(''); if (!form.nextRunDate) { setError('Enter the next run date.'); return; }
    if (endBeforeNextRefused(form, loadedDates.current)) { setError('The end date cannot be before the next run date.'); return; }
    if (vat.pending) return;
    if ('problem' in built) { setError(built.problem); return; }
    setSubmitting(true);
    try {
      // description is always sent: '' clears it (the server keeps a description only when the key is left out).
      const payload = {
        id,
        templateName: form.templateName,
        frequency: form.frequency,
        ...datePayload(form, loadedDates.current),
        description: form.description,
        // The version loaded: a save from an older one (someone else saved since) is refused with a 409 shown below.
        ...(version.current !== undefined ? { version: version.current } : {}),
        ...built.body,
      };
      const res = await apiFetch('/api/accounting/recurring-invoices', {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      await assertOk(res, 'Could not save the recurring invoice - try again');
      const saved = await res.json().catch(() => null) as { data?: { version?: unknown; template?: unknown } } | null;
      if (!mounted.current) return;
      // The save answers with the template as stored: the baseline (lines, mode, figures, version) for a next save from
      // this page. Without it the page has no baseline: it says so and holds Save; the version the save answered is kept
      // (when it is a whole number).
      const stored = saved?.data?.template;
      if (stored && typeof stored === 'object') apply(stored as Record<string, unknown>);
      else {
        version.current = templateVersion(saved?.data?.version);
        setSavedUnknown(true);
      }
      try { await router.push('/accounting/recurring-invoices'); } catch (navErr) { log.warn('navigation failed', { error: navErr }, 'recurring-invoices-id'); }
    } catch (err) {
      log.error('Failed to update recurring invoice', { id, error: err }, 'recurring-edit');
      if (!mounted.current) return;
      setError(apiErrorMessage(err, 'Could not save the recurring invoice - try again'));
    } finally {
      if (mounted.current) setSubmitting(false);
    }
  };

  const inputCls = 'w-full px-3 py-2 bg-[var(--ff-bg-primary)] border border-[var(--ff-border-light)] rounded-lg text-sm text-[var(--ff-text-primary)] focus:outline-none focus:ring-1 focus:ring-violet-500';
  const labelCls = 'block text-xs font-medium text-[var(--ff-text-secondary)] mb-1';

  if (loading) {
    return (
      <div className="min-h-screen bg-[var(--ff-bg-primary)] flex items-center justify-center">
        <Loader2 className="h-8 w-8 animate-spin text-violet-500" />
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[var(--ff-bg-primary)]">
      {/* Header */}
      <div className="border-b border-[var(--ff-border-light)] bg-[var(--ff-bg-secondary)]">
        <div className="px-6 py-4 flex items-center gap-4">
          <Link
            href="/accounting/recurring-invoices"
            className="p-2 rounded-lg hover:bg-[var(--ff-bg-primary)] text-[var(--ff-text-secondary)] transition-colors"
          >
            <ArrowLeft className="h-5 w-5" />
          </Link>
          <div className="flex items-center gap-3">
            <div className="p-2 rounded-lg bg-violet-500/10">
              <Repeat className="h-6 w-6 text-violet-500" />
            </div>
            <div>
              <h1 className="text-2xl font-bold text-[var(--ff-text-primary)]">Edit Recurring Invoice</h1>
              <p className="text-sm text-[var(--ff-text-secondary)]">{form.templateName}</p>
            </div>
          </div>
        </div>
      </div>

      <form onSubmit={e => void handleSubmit(e)} data-version={version.current ?? ''} className="px-6 py-6 max-w-4xl space-y-6">
        {savedUnknown && (
          <div role="status" className="p-3 bg-amber-500/10 border border-amber-500/30 rounded-lg text-amber-400 text-sm">
            Saved. Reload the page before editing again.
          </div>
        )}
        {(error || loadError || customersError) && (
          <div role="alert" className="flex items-center gap-2 p-3 bg-red-500/10 border border-red-500/30 rounded-lg text-red-400 text-sm">
            <AlertCircle className="h-4 w-4 flex-shrink-0" /> {error || loadError || customersError}
          </div>
        )}

        {/* Template Details */}
        <div className="bg-[var(--ff-bg-secondary)] border border-[var(--ff-border-light)] rounded-lg p-5 space-y-4">
          <h2 className="text-sm font-semibold text-[var(--ff-text-primary)] uppercase tracking-wide">Template Details</h2>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label htmlFor="recurring-template-name" className={labelCls}>Template Name</label>
              <input
                id="recurring-template-name"
                name="templateName"
                className={inputCls}
                value={form.templateName}
                onChange={e => setForm(f => ({ ...f, templateName: e.target.value }))}
                placeholder="e.g. Monthly Retainer"
              />
            </div>
            <div>
              <label htmlFor="recurring-template-customer" className={labelCls}>Customer</label>
              <select
                id="recurring-template-customer"
                name="clientId"
                className={inputCls}
                value={form.clientId}
                onChange={e => setForm(f => ({ ...f, clientId: e.target.value }))}
                disabled
              >
                <option value="">Select customer…</option>
                {customers.map(c => (
                  <option key={c.id} value={c.id}>{c.company_name ?? c.name}</option>
                ))}
              </select>
              <p className="text-xs text-[var(--ff-text-secondary)] mt-1">Customer cannot be changed after creation</p>
            </div>
            <div>
              <label htmlFor="recurring-template-description" className={labelCls}>Description</label>
              <input
                id="recurring-template-description"
                name="description"
                className={inputCls}
                value={form.description}
                onChange={e => setForm(f => ({ ...f, description: e.target.value }))}
                placeholder="Optional description"
              />
            </div>
            <p className="text-xs text-[var(--ff-text-tertiary)] self-end pb-2">
              Each invoice is due by the customer&apos;s payment terms, else the company default, counted from the day it is created.
            </p>
          </div>
        </div>

        {/* Schedule */}
        <div className="bg-[var(--ff-bg-secondary)] border border-[var(--ff-border-light)] rounded-lg p-5 space-y-4">
          <h2 className="text-sm font-semibold text-[var(--ff-text-primary)] uppercase tracking-wide">Schedule</h2>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div>
              <label htmlFor="recurring-template-frequency" className={labelCls}>Frequency *</label>
              <select
                id="recurring-template-frequency"
                name="frequency"
                className={inputCls}
                value={form.frequency}
                onChange={e => setForm(f => ({ ...f, frequency: e.target.value }))}
                required
              >
                {FREQ_OPTIONS.map(o => (
                  <option key={o.value} value={o.value}>{o.label}</option>
                ))}
              </select>
            </div>
            <div>
              <DateField label="Next Run Date" required name="nextRunDate" value={form.nextRunDate || null}
                onChange={dates.bind('nextRunDate', iso => setForm(f => ({ ...f, nextRunDate: iso })), form.nextRunDate)} />
            </div>
            <div>
              <DateField label="End Date (optional)" name="endDate" value={form.endDate || null} minDate={form.nextRunDate || undefined}
                onChange={dates.bind('endDate', iso => setForm(f => ({ ...f, endDate: iso })), form.endDate)} />
            </div>
          </div>
        </div>

        {/* Line Items */}
        <LineItemsSection lines={lines} setLines={setLines} types={vat.types} mode={vat.mode} modeSwitch={vat.modeSwitch}
          date={form.nextRunDate} customerVat={vat.customerVat} defaultUnknown={vat.defaultUnknown} kept={kept} note={note} />

        {/* Actions */}
        <div className="flex justify-end gap-3 pb-8">
          <Link
            href="/accounting/recurring-invoices"
            className="px-5 py-2 text-sm text-[var(--ff-text-secondary)] hover:text-[var(--ff-text-primary)] transition-colors"
          >
            Cancel
          </Link>
          <button
            type="submit"
            disabled={submitting || !loaded || vat.pending || savedUnknown}
            className="inline-flex items-center gap-2 px-6 py-2 bg-violet-600 text-white rounded-lg hover:bg-violet-700 transition-colors text-sm font-medium disabled:opacity-50"
          >
            {submitting && <Loader2 className="h-4 w-4 animate-spin" />}
            <Save className="h-4 w-4" />
            Save Changes
          </button>
        </div>
      </form>
    </div>
  );
}
