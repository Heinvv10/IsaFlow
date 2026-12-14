/**
 * Sales Order Detail Page — view, edit (draft), confirm, convert to invoice
 */

import { useState, useEffect, useCallback } from 'react';
import { useRouter } from 'next/router';
import { AppLayout } from '@/components/layout/AppLayout';
import { ClipboardList, ArrowLeft, CheckCircle, FileText, Loader2, AlertCircle, Edit } from 'lucide-react';
import { apiFetch, assertOk, apiErrorMessage } from '@/lib/apiFetch';
import { log } from '@/lib/logger';
import { formatDate } from '@/utils/formatters';
import { SalesOrderModal, type EditableOrder } from '@/components/accounting/customer-sales-orders/SalesOrderModal';
import { SalesOrderLinesTable, type OrderLineView } from '@/components/accounting/customer-sales-orders/SalesOrderLinesTable';

interface SalesOrder extends EditableOrder {
  orderNumber: string;
  customerName: string;
  status: string;
  subtotal: number;
  taxAmount: number;
  totalAmount: number;
  items?: OrderLineView[];
}

/** The convert response's warnings (SALES_ORDER_TOTAL_CHANGED: the VAT rate moved since the order's date). */
interface InvoiceResult { invoiceId?: string; warnings?: { message: string }[] }


const STATUS_BADGE: Record<string, string> = {
  draft: 'bg-gray-500/10 text-gray-400',
  confirmed: 'bg-blue-500/10 text-blue-400',
  invoiced: 'bg-teal-500/10 text-teal-400',
  partially_invoiced: 'bg-amber-500/10 text-amber-400',
  cancelled: 'bg-red-500/10 text-red-400',
};

const STATUS_LABEL: Record<string, string> = {
  draft: 'Draft',
  confirmed: 'Confirmed',
  invoiced: 'Invoiced',
  partially_invoiced: 'Partially Invoiced',
  cancelled: 'Cancelled',
};

export default function SalesOrderDetailPage() {
  const router = useRouter();
  const { id } = router.query;
  const [order, setOrder] = useState<SalesOrder | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [actionBusy, setActionBusy] = useState(false);
  const [successMsg, setSuccessMsg] = useState('');
  const [editing, setEditing] = useState(false);
  /** An invoice whose conversion warned: opened from the message, not navigated to past it. */
  const [warnedInvoice, setWarnedInvoice] = useState<{ id: string; text: string } | null>(null);

  const loadOrder = useCallback(() => {
    if (!id || typeof id !== 'string') return;
    setLoading(true);
    setError('');
    apiFetch(`/api/accounting/customer-sales-orders?id=${id}`)
      .then(async (r) => { await assertOk(r, 'Could not load the order - try again'); return r.json(); })
      .then((json) => {
        const d = json.data || json;
        setOrder(d);
      })
      .catch((err: unknown) =>
        setError(apiErrorMessage(err, 'Could not load the order - try again'))
      )
      .finally(() => setLoading(false));
  }, [id]);
  useEffect(() => { loadOrder(); }, [loadOrder]);

  const handleAction = async (action: 'confirm' | 'invoice') => {
    if (!order) return;
    setActionBusy(true);
    setSuccessMsg('');
    setError('');
    try {
      const res = await apiFetch('/api/accounting/customer-sales-orders-action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: order.id, action }),
      });
      await assertOk(res, `Could not ${action} the sales order - try again`);
      const json = await res.json() as { data?: InvoiceResult } & InvoiceResult;
      if (action === 'invoice') {
        const invoiceId = json.data?.invoiceId || json.invoiceId || '';
        // A total that moved (the VAT rate changed since the order's date) is said before the invoice opens, not only logged.
        const warned = (json.data?.warnings ?? json.warnings ?? []).map((w) => w.message).join(' ');
        if (warned) { setWarnedInvoice({ id: invoiceId, text: `${order.orderNumber} invoiced. ${warned}` }); setOrder((o) => (o ? { ...o, status: 'invoiced' } : o)); return; }
        try { await router.push(`/accounting/customer-invoices/${invoiceId}`); } catch (e) { log.warn('navigation failed', { error: e }, 'customer-sales-orders-id'); }
        return;
      }
      setSuccessMsg(action === 'confirm' ? 'Order confirmed successfully.' : 'Done.');
      try { // the action is done: a failed reload must not read as a failed action
        const refreshRes = await apiFetch(`/api/accounting/customer-sales-orders?id=${order.id}`);
        await assertOk(refreshRes, 'The order was confirmed but could not be reloaded - refresh the page');
        const refreshJson = await refreshRes.json(); setOrder(refreshJson.data || refreshJson);
      } catch (reloadErr) { log.warn('order reload failed', { error: reloadErr }, 'customer-sales-orders-id'); setOrder((o) => (o ? { ...o, status: 'confirmed' } : o)); setError('The order was confirmed but could not be reloaded - refresh the page'); }
    } catch (err) {
      setError(apiErrorMessage(err, `Could not ${action} the sales order - try again`));
    } finally {
      setActionBusy(false);
    }
  };

  if (loading) {
    return (
      <AppLayout>
        <div className="min-h-screen bg-[var(--ff-bg-primary)] flex items-center justify-center">
          <Loader2 className="h-8 w-8 animate-spin text-[var(--ff-text-tertiary)]" />
        </div>
      </AppLayout>
    );
  }

  if (!order) {
    return (
      <AppLayout>
        <div className="min-h-screen bg-[var(--ff-bg-primary)] flex items-center justify-center">
          <div className="text-center text-[var(--ff-text-secondary)]">
            <AlertCircle className="h-8 w-8 mx-auto mb-2 text-red-400" />
            {error || 'Sales order not found'}
          </div>
        </div>
      </AppLayout>
    );
  }

  return (
    <AppLayout>
      <div className="min-h-screen bg-[var(--ff-bg-primary)]">
        {/* Header */}
        <div className="border-b border-[var(--ff-border-light)] bg-[var(--ff-bg-secondary)] px-6 py-4">
          {/* Wraps at phone width: the actions drop under the title instead of pushing past the screen. */}
          <div data-testid="order-header" className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-3 min-w-0">
              <button
                onClick={() => router.push('/accounting/customer-sales-orders')}
                className="p-1.5 rounded hover:bg-[var(--ff-bg-tertiary)] text-[var(--ff-text-secondary)]"
                title="Back to Orders"
              >
                <ArrowLeft className="h-5 w-5" />
              </button>
              <div className="p-2 rounded-lg bg-blue-500/10">
                <ClipboardList className="h-6 w-6 text-blue-600 dark:text-blue-400" />
              </div>
              <div>
                <h1 className="text-2xl font-bold text-[var(--ff-text-primary)]">
                  {order.orderNumber}
                </h1>
                <p className="text-sm text-[var(--ff-text-secondary)]">
                  {order.customerName || 'No customer'} &middot; {formatDate(order.orderDate)}
                </p>
              </div>
              <span
                className={`ml-2 px-2.5 py-0.5 rounded-full text-xs font-medium ${
                  STATUS_BADGE[order.status] || ''
                }`}
              >
                {STATUS_LABEL[order.status] || order.status}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {order.status === 'draft' && (
                <button onClick={() => setEditing(true)} disabled={actionBusy}
                  className="flex items-center gap-1.5 px-4 py-2 border border-[var(--ff-border-light)] text-[var(--ff-text-primary)] rounded-lg text-sm disabled:opacity-50">
                  <Edit className="h-4 w-4" /> Edit
                </button>
              )}
              {order.status === 'draft' && (
                <button
                  onClick={() => handleAction('confirm')}
                  disabled={actionBusy}
                  className="flex items-center gap-1.5 px-4 py-2 bg-brand-600 hover:bg-brand-700 text-white rounded-lg text-sm disabled:opacity-50"
                >
                  {actionBusy ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <CheckCircle className="h-4 w-4" />
                  )}
                  Confirm Order
                </button>
              )}
              {order.status === 'confirmed' && (
                <button
                  onClick={() => handleAction('invoice')}
                  disabled={actionBusy}
                  className="flex items-center gap-1.5 px-4 py-2 bg-brand-600 hover:bg-brand-700 text-white rounded-lg text-sm disabled:opacity-50"
                >
                  {actionBusy ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <FileText className="h-4 w-4" />
                  )}
                  Create Invoice
                </button>
              )}
            </div>
          </div>
        </div>

        <div className="p-6 space-y-4 max-w-5xl">
          {error && (
            <div className="bg-red-500/10 border border-red-500/20 text-red-400 rounded-lg px-4 py-3 text-sm">
              {error}
            </div>
          )}
          {warnedInvoice && (
            <div role="alert" className="bg-amber-500/10 border border-amber-500/20 text-amber-700 dark:text-amber-300 rounded-lg px-4 py-3 text-sm">
              {warnedInvoice.text}{' '}
              <button type="button" onClick={() => { void router.push(`/accounting/customer-invoices/${warnedInvoice.id}`); }} className="font-semibold underline">Open the invoice</button>
            </div>
          )}
          {successMsg && (
            <div className="bg-teal-500/10 border border-teal-500/20 text-teal-400 rounded-lg px-4 py-3 text-sm">
              {successMsg}
            </div>
          )}

          {/* Order Details */}
          <div className="bg-[var(--ff-bg-secondary)] rounded-lg border border-[var(--ff-border-light)] p-4">
            <div className="grid grid-cols-2 md:grid-cols-4 gap-4 text-sm">
              <div>
                <p className="text-[var(--ff-text-tertiary)] text-xs uppercase mb-1">Customer</p>
                <p className="text-[var(--ff-text-primary)] font-medium">
                  {order.customerName || '—'}
                </p>
              </div>
              <div>
                <p className="text-[var(--ff-text-tertiary)] text-xs uppercase mb-1">Order Date</p>
                <p className="text-[var(--ff-text-primary)]">{formatDate(order.orderDate)}</p>
              </div>
              <div>
                <p className="text-[var(--ff-text-tertiary)] text-xs uppercase mb-1">Delivery Date</p>
                <p className="text-[var(--ff-text-primary)]">
                  {order.deliveryDate ? formatDate(order.deliveryDate) : '—'}
                </p>
              </div>
              <div>
                <p className="text-[var(--ff-text-tertiary)] text-xs uppercase mb-1">Reference</p>
                <p className="text-[var(--ff-text-primary)]">{order.reference || '—'}</p>
              </div>
            </div>
            {order.notes && (
              <div className="mt-3 pt-3 border-t border-[var(--ff-border-light)]">
                <p className="text-[var(--ff-text-tertiary)] text-xs uppercase mb-1">Notes</p>
                <p className="text-[var(--ff-text-secondary)] text-sm">{order.notes}</p>
              </div>
            )}
          </div>

          <SalesOrderLinesTable items={order.items ?? []} amountsAre={order.amountsAre} subtotal={order.subtotal} taxAmount={order.taxAmount} totalAmount={order.totalAmount} />
        </div>
      </div>
      {editing && <SalesOrderModal order={order} onClose={() => setEditing(false)} onSaved={loadOrder} />}
    </AppLayout>
  );
}
