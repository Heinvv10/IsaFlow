/**
 * Customer Sales Orders List Page
 */
import { useState, useEffect, useCallback } from 'react';
import { useRouter } from 'next/router';
import { AppLayout } from '@/components/layout/AppLayout';
import { ClipboardList, Plus, Search, Loader2, Trash2, Edit } from 'lucide-react';
import { StatusPill, PageHeader } from '@/components/ui';
import { apiErrorMessage, apiFetch, assertOk } from '@/lib/apiFetch';
import { formatDate } from '@/utils/formatters';
import { formatMoney } from '@/lib/money/formatMoney';
import { SalesOrderModal } from '@/components/accounting/customer-sales-orders/SalesOrderModal';

interface SalesOrder {
  id: string; orderNumber: string; customerName: string;
  orderDate: string; deliveryDate: string | null;
  status: string; totalAmount: number;
}

const fmt = (n: number) => formatMoney(n);

const STATUS: Record<string, { label: string; cls: string }> = {
  draft:             { label: 'Draft',              cls: 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300' },
  confirmed:         { label: 'Confirmed',          cls: 'bg-blue-50 dark:bg-blue-900/30 text-blue-600 dark:text-blue-400' },
  partially_invoiced:{ label: 'Part. Invoiced',     cls: 'bg-amber-50 dark:bg-amber-900/30 text-amber-600 dark:text-amber-400' },
  invoiced:          { label: 'Invoiced',           cls: 'bg-purple-50 dark:bg-purple-900/30 text-purple-600 dark:text-purple-400' },
  cancelled:         { label: 'Cancelled',          cls: 'bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400' },
};
const TABS = ['all', 'draft', 'confirmed', 'invoiced'] as const;

export default function CustomerSalesOrdersPage() {
  const router = useRouter();
  const [orders, setOrders] = useState<SalesOrder[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [tab, setTab] = useState<string>('all');
  const [search, setSearch] = useState('');
  const [showNew, setShowNew] = useState(false);
  const [deleting, setDeleting] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true); setError('');
    try {
      const params = new URLSearchParams();
      if (tab !== 'all') params.set('status', tab);
      if (search) params.set('search', search);
      const res = await apiFetch(`/api/accounting/customer-sales-orders?${params}`);
      await assertOk(res, 'Could not load sales orders - try again');
      const json = await res.json();
      const d = json.data || json;
      setOrders(d.orders || []); setTotal(d.total || 0);
    } catch (err: unknown) {
      setOrders([]); setTotal(0);
      setError(apiErrorMessage(err, 'Could not load sales orders - try again'));
    } finally { setLoading(false); }
  }, [tab, search]);

  useEffect(() => { void load(); }, [load]);

  const handleDelete = async (id: string) => {
    if (!window.confirm('Delete this draft sales order?')) return;
    setDeleting(id); setError('');
    try {
      const res = await apiFetch('/api/accounting/customer-sales-orders', {
        method: 'DELETE', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id }),
      });
      await assertOk(res, 'Could not delete the sales order - try again');
      void load();
    } catch (err) { setError(apiErrorMessage(err, 'Could not delete the sales order - try again')); }
    finally { setDeleting(null); }
  };

  return (
    <AppLayout>
      <div className="min-h-screen bg-slate-50 dark:bg-[var(--ff-bg-primary)]">
        <PageHeader
          icon={ClipboardList}
          title="Customer Sales Orders"
          subtitle={`${total} ${total === 1 ? 'order' : 'orders'}`}
          actions={
            <button onClick={() => setShowNew(true)} className="inline-flex items-center gap-2 px-4 py-2 max-lg:min-h-11 bg-brand-600 hover:bg-brand-700 text-white rounded-lg text-sm font-medium transition-colors">
              <Plus className="w-4 h-4" /> New Sales Order
            </button>
          }
        />

        <div className="p-6 space-y-4">
          {error && <div className="bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded-xl text-sm">{error}</div>}
          <div className="flex items-center justify-between gap-4 flex-wrap">
            <div className="flex gap-1 p-1 max-lg:flex-wrap bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800">
              {TABS.map(t => (
                <button key={t} onClick={() => setTab(t)} className={`px-3 py-1.5 max-lg:min-h-11 max-lg:min-w-11 text-xs font-medium rounded-lg capitalize transition-colors ${tab === t ? 'bg-amber-500 text-white shadow-sm' : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'}`}>
                  {t === 'all' ? 'All' : STATUS[t]?.label ?? t}
                </button>
              ))}
            </div>
            <div className="relative max-lg:w-full">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-500 dark:text-slate-400" />
              <input value={search} onChange={e => setSearch(e.target.value)} placeholder="Search sales orders…" className="pl-9 pr-4 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl text-sm max-lg:min-h-11 max-lg:w-full focus:outline-none focus:ring-2 focus:ring-amber-500/30 focus:border-amber-500 text-slate-900 dark:text-slate-100 transition-colors w-56" />
            </div>
          </div>

          <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 overflow-hidden shadow-sm">
            {loading ? (
              <div className="p-16 flex items-center justify-center"><Loader2 className="h-6 w-6 animate-spin text-slate-500 dark:text-slate-400" /></div>
            ) : orders.length === 0 ? (
              <div className="p-16 text-center">
                <div className="w-14 h-14 rounded-2xl bg-slate-100 dark:bg-slate-800 flex items-center justify-center mx-auto mb-4"><ClipboardList className="w-7 h-7 text-slate-500 dark:text-slate-400" /></div>
                <h3 className="text-base font-semibold text-slate-900 dark:text-white">No sales orders found</h3>
                <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">Create your first sales order to get started</p>
                <button onClick={() => setShowNew(true)} className="mt-5 px-4 py-2 max-lg:min-h-11 bg-brand-600 hover:bg-brand-700 text-white text-sm font-semibold rounded-lg transition-colors">New Sales Order</button>
              </div>
            ) : (
              <table className="table-cards w-full text-sm">
                <thead className="bg-slate-50 dark:bg-slate-800/50 border-b border-slate-200 dark:border-slate-800">
                  <tr>
                    {['Order #', 'Customer', 'Date', 'Delivery Date', 'Total', 'Status', ''].map((h, i) => (
                      <th key={i} className={`px-5 py-3 text-xs font-semibold text-slate-500 dark:text-slate-400 uppercase tracking-wider ${i === 4 ? 'text-right' : i === 6 ? 'text-right' : 'text-left'}`}>{h || <span className="sr-only">Actions</span>}</th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {orders.map(o => (
                    <tr key={o.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/30 transition-colors">
                      <td data-label="Order #" className="px-5 py-3.5 font-mono text-amber-500 font-semibold">{o.orderNumber}</td>
                      <td data-label="Customer" className="px-5 py-3.5 text-slate-900 dark:text-slate-100 font-medium">{o.customerName}</td>
                      <td data-label="Date" className="px-5 py-3.5 text-slate-500 dark:text-slate-400 text-xs">{formatDate(o.orderDate)}</td>
                      <td data-label="Delivery Date" className="px-5 py-3.5 text-slate-500 dark:text-slate-400 text-xs">{formatDate(o.deliveryDate) || '—'}</td>
                      <td data-label="Total" className="px-5 py-3.5 text-right tabular-nums font-semibold text-slate-900 dark:text-white">{fmt(o.totalAmount)}</td>
                      <td data-label="Status" className="px-5 py-3.5"><StatusPill status={o.status} /></td>
                      <td className={`px-4 py-3.5 ${o.status === 'draft' ? '' : 'max-lg:!hidden'}`}>
                        <div className="flex justify-end gap-1.5">
                          {o.status === 'draft' && (<>
                            <button onClick={() => router.push(`/accounting/customer-sales-orders/${o.id}`)} title="Edit" aria-label={`Edit sales order ${o.orderNumber}`} className="p-1.5 max-lg:inline-flex max-lg:h-11 max-lg:w-11 max-lg:items-center max-lg:justify-center rounded-lg hover:bg-blue-50 dark:hover:bg-blue-900/20 text-slate-500 dark:text-slate-400 hover:text-blue-500 transition-colors"><Edit className="h-3.5 w-3.5" /></button>
                            <button onClick={() => void handleDelete(o.id)} disabled={deleting === o.id} title="Delete" aria-label={`Delete sales order ${o.orderNumber}`} className="p-1.5 max-lg:inline-flex max-lg:h-11 max-lg:w-11 max-lg:items-center max-lg:justify-center rounded-lg hover:bg-red-50 dark:hover:bg-red-900/20 text-slate-500 dark:text-slate-400 hover:text-red-500 transition-colors disabled:opacity-50">
                              {deleting === o.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
                            </button>
                          </>)}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      </div>
      {showNew && <SalesOrderModal onClose={() => setShowNew(false)} onSaved={() => { void load(); }} />}
    </AppLayout>
  );
}
