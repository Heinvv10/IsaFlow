/**
 * The New / Edit Sales Order modal (pages/accounting/customer-sales-orders, list and detail): the customer, dates,
 * reference and notes, and the line grid the quote modal uses (vat-lines/VatLineGrid: a VAT type per line, "Amounts
 * are" above, totals under). The body is salesOrderFormVat's (see there for each mode and for what an edit keeps), so
 * what the modal shows is what the server stores. Edit = a draft order: PUT with its id and its lines' ids.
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
import { normaliseVatType, type TaxMode } from '@/components/accounting/customer-invoices/taxMode';
import { VatLineGrid } from '@/components/accounting/vat-lines/VatLineGrid';
import { blankOrderLine, orderBody, orderFormLines, type OrderFormHeader, type OrderFormLine, type StoredOrderItem } from './salesOrderFormVat';
import { useCustomerOptions } from './useCustomerOptions';

/** The draft order an edit starts from (getSalesOrder's shape). */
export interface EditableOrder {
  id: string; customerId: string | null; orderDate: string; deliveryDate: string | null; reference: string | null; notes: string | null;
  amountsAre: 'exclusive' | 'inclusive' | null; items?: StoredOrderItem[];
}
interface Props { order?: EditableOrder; onClose: () => void; onSaved: () => void }

const inp = 'w-full px-3 py-2 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg text-sm text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-amber-500/30 focus:border-amber-500 transition-colors';
const lbl = 'block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1.5';

export function SalesOrderModal({ order, onClose, onSaved }: Props) {
  const { customers, error: customersError } = useCustomerOptions();
  const [form, setForm] = useState<OrderFormHeader>(() => ({
    customer_id: order?.customerId ?? '', order_date: order?.orderDate || localISODate(), delivery_date: order?.deliveryDate ?? '',
    reference: order?.reference ?? '', notes: order?.notes ?? '',
  }));
  const [lines, setLines] = useState<OrderFormLine[]>(() => (order ? orderFormLines(order.items ?? []) : [blankOrderLine()]));
  const [taxMode, setTaxMode] = useState<TaxMode>(order?.amountsAre === 'inclusive' ? 'inclusive' : 'exclusive');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  // Set once Save is pressed on a held form: from then on its problem is shown live (the quote modal's rule).
  const [held, setHeld] = useState(false);
  const dates = useDateGate();
  const customerVat = normaliseVatType(customers.find((c) => c.id === form.customer_id)?.default_vat_type) || null;
  const types = lineVatTypes(lines, customerVat);
  const modeSwitch = useTaxModeSwitch({ lines, setLines, taxMode, setTaxMode, types, date: form.order_date });
  const mode = modeSwitch.vatMode; // 'none' for a company not registered for VAT
  const built = orderBody(form, lines, mode, types);
  const busy = saving || dates.blocked;
  const verb = order ? 'save' : 'create';

  const handleSave = async () => {
    if (busy) return;
    if ('problem' in built) { setHeld(true); return; }
    setSaving(true);
    setError('');
    try {
      const res = await apiFetch('/api/accounting/customer-sales-orders', {
        method: order ? 'PUT' : 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(order ? { id: order.id, ...built.body } : built.body),
      });
      await assertOk(res, `Could not ${verb} the sales order - try again`);
      onSaved();
      onClose();
    } catch (e) {
      setError(apiErrorMessage(e, `Could not ${verb} the sales order - try again`));
    } finally {
      setSaving(false);
    }
  };

  const shown = held && 'problem' in built ? built.problem : error;
  return (
    <Modal open onClose={onClose} title={order ? 'Edit Sales Order' : 'New Sales Order'} size="xl">
      <Modal.Body className="space-y-5">
        <p className="text-xs text-ink-muted">{order ? 'Change the order details below' : 'Fill in the order details below'}</p>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div className="sm:col-span-2">
            <label htmlFor="order-customer" className={lbl}>Customer *</label>
            <select id="order-customer" value={form.customer_id} onChange={e => setForm(p => ({ ...p, customer_id: e.target.value }))} className={inp}>
              <option value="">Select a customer…</option>
              {customers.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
            {customersError && <p className="text-xs text-red-500 mt-1">{customersError}</p>}
          </div>
          <DateField label="Order Date" name="orderDate" required value={form.order_date || null} onChange={dates.bind('order_date', iso => setForm(p => ({ ...p, order_date: iso })), form.order_date)} />
          <DateField label="Delivery Date" name="deliveryDate" value={form.delivery_date || null} onChange={dates.bind('delivery_date', iso => setForm(p => ({ ...p, delivery_date: iso })), form.delivery_date)} />
          <div><label htmlFor="order-reference" className={lbl}>Reference</label><input id="order-reference" value={form.reference} onChange={e => setForm(p => ({ ...p, reference: e.target.value }))} placeholder="Optional" className={inp} /></div>
          <div><label htmlFor="order-notes" className={lbl}>Notes</label><input id="order-notes" value={form.notes} onChange={e => setForm(p => ({ ...p, notes: e.target.value }))} placeholder="Optional" className={inp} /></div>
        </div>
        <VatLineGrid lines={lines} setLines={setLines} blank={blankOrderLine} types={types} mode={mode} modeSwitch={modeSwitch} date={form.order_date}
          customerVat={customerVat} label="Sales order line items" />
        {shown && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{shown}</p>}
      </Modal.Body>
      <Modal.Footer>
        <button type="button" onClick={onClose} className="px-4 py-2 min-h-11 sm:min-h-0 text-sm text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg transition-colors">Cancel</button>
        <button type="button" onClick={() => { void handleSave(); }} disabled={busy || !form.customer_id} className="px-5 py-2 text-sm font-semibold bg-brand-600 hover:bg-brand-700 text-white rounded-lg transition-colors disabled:opacity-40 flex items-center gap-2">
          {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <FileText className="w-4 h-4" />}
          {saving ? 'Saving…' : order ? 'Save Sales Order' : 'Create Sales Order'}
        </button>
      </Modal.Footer>
    </Modal>
  );
}
