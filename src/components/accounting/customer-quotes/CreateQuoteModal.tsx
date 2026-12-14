/**
 * The New Quote modal (pages/accounting/customer-quotes): the customer, dates and notes, and the line grid shared with
 * the sales-order modal (vat-lines/VatLineGrid: a VAT type per line, "Amounts are" above, totals under). Per-line VAT is
 * the invoice form's (formVat, useTaxModeSwitch), and the body is quoteFormVat's, so what the modal shows is what the
 * server stores (VAT rounded per line).
 */
import { useState } from 'react';
import { FileText, Loader2 } from 'lucide-react';
import { Modal } from '@/components/ui/Modal';
import { DateField } from '@/components/ui';
import { apiFetch, assertOk, apiErrorMessage } from '@/lib/apiFetch';
import { localISODate } from '@/lib/dateUtils';
import { useDateGate } from '@/hooks/useDateGate';
import { lineVatTypes } from '@/components/accounting/customer-invoices/formVat';
import { useTaxModeSwitch } from '@/components/accounting/customer-invoices/useTaxModeSwitch';
import { VatLineGrid } from '@/components/accounting/vat-lines/VatLineGrid';
import { normaliseVatType, type TaxMode } from '@/components/accounting/customer-invoices/taxMode';
import { quoteBody, type QuoteFormHeader, type QuoteFormLine } from './quoteFormVat';

/** A row of the customers list (contactDirectoryService.listCustomers): `default_vat_type` is its lines' VAT default. */
export interface CustomerOption { id: string; name: string; default_vat_type?: string | null }
interface Props { customers: CustomerOption[]; onClose: () => void; onCreated: () => void }

const inp = 'w-full px-3 py-2 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg text-sm text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-amber-500/30 focus:border-amber-500 transition-colors';
const lbl = 'block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1.5';
let seq = 0;
const blank = (): QuoteFormLine => ({ key: `q${++seq}`, description: '', quantity: 1, unitPrice: 0 });

export function CreateQuoteModal({ customers, onClose, onCreated }: Props) {
  const [form, setForm] = useState<QuoteFormHeader>({ clientId: '', customerName: '', quoteDate: localISODate(), expiryDate: '', notes: '' });
  const [lines, setLines] = useState<QuoteFormLine[]>(() => [blank()]);
  const [taxMode, setTaxMode] = useState<TaxMode>('exclusive');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  // Set once Create is pressed on a form quoteBody holds: from then on its problem is shown LIVE, so fixing the line
  // clears the message at once (and a new problem shows) instead of waiting for the next press.
  const [held, setHeld] = useState(false);
  const dates = useDateGate();
  // The picked customer's default VAT type, from the list already loaded: no lookup to wait for.
  const customerVat = normaliseVatType(customers.find((c) => c.id === form.clientId)?.default_vat_type) || null;
  // Each line's type: its own, else the customer's default chain, read at render so it follows the customer (formVat).
  const types = lineVatTypes(lines, customerVat);
  const modeSwitch = useTaxModeSwitch({ lines, setLines, taxMode, setTaxMode, types, date: form.quoteDate });
  const mode = modeSwitch.vatMode; // 'none' for a company not registered for VAT
  const built = quoteBody(form, lines, mode, types);
  const busy = saving || dates.blocked;

  const handleCreate = async () => {
    if (busy) return;
    if ('problem' in built) { setHeld(true); return; }
    setSaving(true);
    setError('');
    try {
      const res = await apiFetch('/api/accounting/customer-quotes', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(built.body),
      });
      await assertOk(res, 'Could not create the quote - try again');
      onCreated();
      onClose();
    } catch (e) {
      setError(apiErrorMessage(e, 'Could not create the quote - try again'));
    } finally {
      setSaving(false);
    }
  };

  const shown = held && 'problem' in built ? built.problem : error;
  return (
    <Modal open onClose={onClose} title="New Quote" size="xl">
      <Modal.Body className="space-y-5">
        <p className="text-xs text-ink-muted">Fill in the quote details below</p>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div className="sm:col-span-3">
            <label htmlFor="quote-customer" className={lbl}>Customer *</label>
            <select id="quote-customer" value={form.clientId} onChange={e => { const s = customers.find(c => c.id === e.target.value); setForm(p => ({ ...p, clientId: e.target.value, customerName: s?.name ?? '' })); }} className={inp}>
              <option value="">Select a customer…</option>
              {customers.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </div>
          <DateField label="Quote Date" name="quoteDate" required value={form.quoteDate || null} onChange={dates.bind('quoteDate', iso => setForm(p => ({ ...p, quoteDate: iso })), form.quoteDate)} />
          <DateField label="Expiry Date" name="expiryDate" value={form.expiryDate || null} onChange={dates.bind('expiryDate', iso => setForm(p => ({ ...p, expiryDate: iso })), form.expiryDate)} />
          <div><label htmlFor="quote-notes" className={lbl}>Notes</label><input id="quote-notes" value={form.notes} onChange={e => setForm(p => ({ ...p, notes: e.target.value }))} placeholder="Optional" className={inp} /></div>
        </div>

        <VatLineGrid lines={lines} setLines={setLines} blank={blank} types={types} mode={mode} modeSwitch={modeSwitch} date={form.quoteDate}
          customerVat={customerVat} label="Quote line items" />

        {shown && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{shown}</p>}
      </Modal.Body>
      <Modal.Footer>
        <button type="button" onClick={onClose} className="px-4 py-2 min-h-11 sm:min-h-0 text-sm text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg transition-colors">Cancel</button>
        <button type="button" onClick={() => { void handleCreate(); }} disabled={busy || !form.clientId} className="px-5 py-2 text-sm font-semibold bg-brand-600 hover:bg-brand-700 text-white rounded-lg transition-colors disabled:opacity-40 flex items-center gap-2">
          {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <FileText className="w-4 h-4" />}
          {saving ? 'Creating…' : 'Create Quote'}
        </button>
      </Modal.Footer>
    </Modal>
  );
}
