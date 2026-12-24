/**
 * New Goods Received Note Page — select a confirmed PO and record receipt
 */

import { useState, useEffect, useRef } from 'react';
import { useRouter } from 'next/router';
import { AppLayout } from '@/components/layout/AppLayout';
import Link from 'next/link';
import { PackageCheck, Loader2, Receipt } from 'lucide-react';
import { ApiRequestError, apiErrorMessage, apiFetch, assertOk } from '@/lib/apiFetch';
import { log } from '@/lib/logger';
import { localISODate } from '@/lib/dateUtils';
import { PageHeader, DateField } from '@/components/ui';
import { useDateGate } from '@/hooks/useDateGate';
import { useIdempotencyKey } from '@/hooks/useIdempotencyKey';
import { KEY_ANSWERS_MS } from '@/lib/idempotency/keyLifetime';
import { GoodsReceivedNotices, type GoodsReceivedNotice } from '@/components/accounting/goods-received/GoodsReceivedNotices';

interface PurchaseOrder {
  id: string;
  po_number: string;
  supplier_name: string;
  total: number;
}

interface POItem {
  id: string;
  description: string;
  quantity: number;
  quantity_received: number;
}

function remainingQuantity(item: POItem): number {
  return Math.max(0, Math.round(Number(item.quantity) * 100) - Math.round(Number(item.quantity_received || 0) * 100)) / 100;
}

/**
 * What to say when a send did not save. No answer, or a 5xx, does not say what became of the receipt: a 500 can be a COMMIT of unknown
 * outcome, and a 503 (nothing saved by this send, try again in a moment) can come while an earlier send of the form is still running.
 */
function sendFailure(err: unknown, unconfirmed?: boolean): GoodsReceivedNotice {
  if (!(err instanceof ApiRequestError)) return { unconfirmed: true };
  if (err.status >= 500) return { unconfirmed: true, error: err.status === 503 ? 'The server could not do this right now. Wait a moment before you try again.' : undefined };
  // 422 is the key's refusal only: this form's receipt is booked, and what is on the screen now differs from it.
  if (err.status === 422) return { error: 'This form was already saved, so the changed version was not. Check the goods received list, and open a new note for anything still to receive.' };
  // A 400 or 404 is the receipt refused on its key, which was free: no earlier send was booked. A 401, 403 or 429 comes before the key.
  return { error: err.message, unconfirmed: unconfirmed && err.status !== 400 && err.status !== 404 };
}

const inp = 'w-full px-3 py-2 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg text-sm text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-amber-500/30 focus:border-amber-500 transition-colors';
const lbl = 'block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1.5';
const card = 'bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-sm';

export default function NewGRNPage() {
  const router = useRouter();
  const [pos, setPos] = useState<PurchaseOrder[]>([]);
  const [selectedPO, setSelectedPO] = useState('');
  const [poItems, setPoItems] = useState<POItem[]>([]);
  const [receivedQtys, setReceivedQtys] = useState<Record<string, number>>({});
  const [receivedDate, setReceivedDate] = useState(localISODate());
  const [deliveryNote, setDeliveryNote] = useState('');
  const [notes, setNotes] = useState('');
  const [loadingPOs, setLoadingPOs] = useState(true);
  const [loadingItems, setLoadingItems] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<GoodsReceivedNotice>({});
  const dates = useDateGate();
  const idempotency = useIdempotencyKey();
  const firstSentAt = useRef<number | null>(null);

  useEffect(() => {
    Promise.all(['approved', 'partially_received'].map(async (status) => {
      const response = await apiFetch(`/api/accounting/purchase-orders?status=${status}`);
      await assertOk(response, 'Could not load the purchase orders - try again');
      const json = await response.json();
      const data = json.data || json;
      return Array.isArray(data) ? data as PurchaseOrder[] : [];
    }))
      .then((orders) => setPos(orders.flat()))
      .catch((err) => { setPos([]); setNotice((n) => ({ ...n, error: apiErrorMessage(err, 'Could not load the purchase orders - try again') })); })
      .finally(() => setLoadingPOs(false));
  }, []);

  useEffect(() => {
    if (!selectedPO) {
      setPoItems([]);
      setReceivedQtys({});
      return;
    }
    setLoadingItems(true);
    setNotice((n) => (n.error ? { ...n, error: undefined } : n));
    apiFetch(`/api/accounting/purchase-orders/${selectedPO}`)
      .then(async (r) => { await assertOk(r, 'Could not load the purchase order - try again'); return r.json(); })
      .then((json) => {
        const d = json.data || json;
        const items: POItem[] = Array.isArray(d.items) ? d.items : [];
        setPoItems(items);
        const qtys: Record<string, number> = {};
        for (const item of items) {
          const remaining = remainingQuantity(item);
          qtys[item.id] = remaining;
        }
        setReceivedQtys(qtys);
      })
      .catch((err) => { setPoItems([]); setNotice((n) => ({ ...n, error: apiErrorMessage(err, 'Could not load the purchase order - try again') })); })
      .finally(() => setLoadingItems(false));
  }, [selectedPO]);

  const totalItems = Object.values(receivedQtys).reduce((s, q) => s + q, 0);

  const handleSubmit = async () => {
    const { unconfirmed } = notice;
    setNotice({ unconfirmed });
    if (dates.blocked) return;
    if (!selectedPO) { setNotice({ unconfirmed, error: 'Please select a purchase order' }); return; }
    const items = poItems
      .filter((item) => (receivedQtys[item.id] ?? 0) > 0)
      .map((item) => ({ poItemId: item.id, quantityReceived: receivedQtys[item.id] ?? 0, quantityRejected: 0 }));
    if (items.length === 0) { setNotice({ unconfirmed, error: 'Enter at least one received quantity' }); return; }
    firstSentAt.current ??= Date.now();
    if (Date.now() - firstSentAt.current >= KEY_ANSWERS_MS) { // the server soon forgets the key, and would book it as a new receipt
      setNotice({ error: 'This form was first sent too long ago to be sent again. Check the goods received list, and if the note is not there, reload this page to open a new note.' });
      return;
    }
    setSaving(true);
    try {
      const res = await apiFetch('/api/accounting/goods-received', {
        method: 'POST',
        // One key for the form, not one per body: a form changed after a lost answer must not book a second receipt.
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idempotency.keyFor('goods-received') },
        body: JSON.stringify({ purchaseOrderId: selectedPO, receivedDate, notes: [deliveryNote && `Delivery note: ${deliveryNote}`, notes].filter(Boolean).join(' — ') || null, items }),
      });
      await assertOk(res, 'Could not create the goods received note - try again');
      if (res.headers.get('Idempotent-Replayed')) { // the answer to an earlier send: what is on the screen may be another delivery
        const json = await res.json().catch(() => null) as { data?: { grn_number?: string } } | null;
        setNotice({ saved: `This form was already saved as ${json?.data?.grn_number ?? 'a goods received note'}, so nothing was added now. Start a new note for anything still to receive.` });
        return;
      }
      setNotice({ saved: 'The goods received note was saved.' });
      try { await router.push('/accounting/goods-received'); } catch (e) { log.warn('navigation failed', { error: e }, 'goods-received-new'); }
    } catch (err) {
      setNotice(sendFailure(err, unconfirmed));
    } finally {
      setSaving(false);
    }
  };

  return (
    <AppLayout>
      <div className="min-h-screen bg-slate-50 dark:bg-[var(--ff-bg-primary)]">
        <PageHeader
          icon={PackageCheck}
          title="New Goods Received Note"
          breadcrumb={[{ label: 'Goods Received', href: '/accounting/goods-received' }, { label: 'New note' }]}
          className="mb-0"
        />

        <div className="p-6 xl:p-8">
          <div className="max-w-6xl mx-auto flex flex-col lg:flex-row gap-6 items-stretch lg:items-start">
            {/* Left column */}
            <div className="flex-1 min-w-0 space-y-5">
              {/* A reload, not a link: a link to this same page keeps the form, and its key. */}
              <GoodsReceivedNotices notice={notice} onNewNote={() => router.reload()} />

              {/* Details card */}
              <div className={`${card} p-5`}>
                <h3 className="text-sm font-semibold text-slate-900 dark:text-white mb-4 flex items-center gap-2">
                  <span className="w-5 h-5 rounded bg-amber-500/10 flex items-center justify-center text-amber-500 text-xs font-bold">1</span>
                  Receipt Details
                </h3>
                <div className="space-y-4">
                  <div>
                    <label htmlFor="goods-received-new-purchase-order" className={lbl}>Purchase order *</label>
                    {loadingPOs ? (
                      <Loader2 className="h-4 w-4 animate-spin text-slate-500 dark:text-slate-400" />
                    ) : (
                      <select id="goods-received-new-purchase-order" name="selectedPO" value={selectedPO} onChange={(e) => setSelectedPO(e.target.value)} className={inp}>
                        <option value="">Select a confirmed purchase order...</option>
                        {pos.map((po) => (
                          <option key={po.id} value={po.id}>{po.po_number} — {po.supplier_name}</option>
                        ))}
                      </select>
                    )}
                  </div>
                  <div className="grid grid-cols-2 gap-4">
                    <div>
                      <DateField label="Receipt Date" required name="receivedDate" value={receivedDate || null}
                        onChange={dates.bind('receivedDate', setReceivedDate, receivedDate)} />
                    </div>
                    <div>
                      <label htmlFor="goods-received-new-delivery-note" className={lbl}>Delivery note #</label>
                      <input id="goods-received-new-delivery-note" name="deliveryNote" value={deliveryNote} onChange={(e) => setDeliveryNote(e.target.value)} placeholder="Supplier delivery note reference" className={inp} />
                    </div>
                  </div>
                  <div>
                    <label htmlFor="goods-received-new-notes" className={lbl}>Notes</label>
                    <input id="goods-received-new-notes" name="notes" value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Optional notes" className={inp} />
                  </div>
                </div>
              </div>

              {/* Line Items */}
              {selectedPO && (
                <div className={`${card} overflow-hidden max-lg:overflow-x-auto`}>
                  <div className="px-5 py-4 border-b border-slate-100 dark:border-slate-800 flex items-center justify-between">
                    <h3 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
                      <span className="w-5 h-5 rounded bg-amber-500/10 flex items-center justify-center text-amber-500 text-xs font-bold">2</span>
                      Line Items
                    </h3>
                  </div>
                  {loadingItems ? (
                    <div className="p-12 flex items-center justify-center">
                      <Loader2 className="h-5 w-5 animate-spin text-slate-500 dark:text-slate-400" />
                    </div>
                  ) : poItems.length === 0 ? (
                    <div className="p-12 text-center text-slate-500 dark:text-slate-400 text-sm">
                      No items found for this purchase order
                    </div>
                  ) : (
                    <table className="w-full text-sm">
                      <thead className="bg-slate-50 dark:bg-slate-800/50 border-b border-slate-100 dark:border-slate-800">
                        <tr>
                          <th className="px-5 py-2.5 text-left text-xs font-semibold text-slate-500 dark:text-slate-400">Description</th>
                          <th className="px-3 py-2.5 text-right text-xs font-semibold text-slate-500 dark:text-slate-400 w-24">Ordered</th>
                          <th className="px-3 py-2.5 text-right text-xs font-semibold text-slate-500 dark:text-slate-400 w-32">Prev. Received</th>
                          <th className="px-4 py-2.5 text-right text-xs font-semibold text-slate-500 dark:text-slate-400 w-32">Receiving Now</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                        {poItems.map((item) => (
                          <tr key={item.id} className="hover:bg-slate-50/50 dark:hover:bg-slate-800/20 transition-colors">
                            <td className="px-5 py-3.5 text-slate-900 dark:text-slate-100">{item.description}</td>
                            <td className="px-3 py-3.5 text-right tabular-nums text-slate-500 dark:text-slate-400">{item.quantity}</td>
                            <td className="px-3 py-3.5 text-right tabular-nums text-slate-500 dark:text-slate-400">{item.quantity_received || 0}</td>
                            <td className="px-4 py-3 text-right">
                              <input
                                type="number"
                                min={0}
                                step={0.01}
                                max={remainingQuantity(item)}
                                value={receivedQtys[item.id] ?? 0}
                                onChange={(e) => setReceivedQtys((prev) => ({ ...prev, [item.id]: Number(e.target.value) }))}
                                className={`${inp} text-right w-24`}
                              />
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              )}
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
                      <span className="text-slate-500 dark:text-slate-400">PO Selected</span>
                      <span className="font-medium text-slate-900 dark:text-slate-100">{selectedPO ? 'Yes' : '—'}</span>
                    </div>
                    <div className="flex justify-between text-sm">
                      <span className="text-slate-500 dark:text-slate-400">Total Items</span>
                      <span className="tabular-nums font-semibold text-slate-900 dark:text-slate-100">{totalItems}</span>
                    </div>
                    <div className="flex justify-between text-sm">
                      <span className="text-slate-500 dark:text-slate-400">Date</span>
                      <span className="tabular-nums text-xs text-slate-700 dark:text-slate-300">{receivedDate || '—'}</span>
                    </div>
                  </div>
                  <button
                    onClick={handleSubmit}
                    disabled={saving || !selectedPO}
                    className="w-full mt-6 py-3 bg-brand-600 hover:bg-brand-700 text-white font-semibold rounded-xl transition-colors shadow-lg shadow-amber-500/20 disabled:opacity-50 flex items-center justify-center gap-2 text-sm"
                  >
                    {saving ? <><Loader2 className="h-4 w-4 animate-spin" />Saving…</> : <><PackageCheck className="h-4 w-4" />Create GRN</>}
                  </button>
                  <Link href="/accounting/goods-received" className="block mt-3 text-center text-xs text-slate-500 dark:text-slate-400 hover:text-slate-600 dark:hover:text-slate-300 transition-colors">
                    Cancel
                  </Link>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </AppLayout>
  );
}
