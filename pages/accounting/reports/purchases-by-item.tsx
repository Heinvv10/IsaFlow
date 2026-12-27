/**
 * Purchases by Item Report
 * Sage Parity: Items > Reports > Purchases by Item
 */

import { useState, useCallback } from 'react';
import { FixDateNotice, GatedDateField, useDateGate } from '@/components/forms/GatedDateField';
import { AppLayout } from '@/components/layout/AppLayout';
import { ShoppingCart, Loader2, Download } from 'lucide-react';
import { apiFetch, assertOk, apiErrorMessage } from '@/lib/apiFetch';
import { localISODate } from '@/lib/dateUtils';
import { formatMoney } from '@/lib/money/formatMoney';
import { useGatedReportLoad, type ReportLoad } from '@/components/reports/useGatedReportLoad';

const fmt = (n: number) => formatMoney(n);

interface Row { id: string; kind: 'product' | 'item' | 'unlinked'; itemCode: string; name: string; category: string; poCount: number; qtyOrdered: number; totalCost: number; avgCost: number; }

// A product and a catalogue item can share a code and a name.
const KIND_LABEL: Partial<Record<Row['kind'], string>> = { product: 'Product', item: 'Catalogue item' };

export default function PurchasesByItemReport() {
  const [rows, setRows] = useState<Row[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const today = new Date();
  const [from, setFrom] = useState(localISODate(new Date(today.getFullYear(), today.getMonth(), 1)));
  const [to, setTo] = useState(localISODate(today));
  const dates = useDateGate();

  const query = `from=${from}&to=${to}`;

  const load = useCallback<ReportLoad>(async (latest) => {
    setLoading(true);
    setError('');
    try {
      const res = await apiFetch(`/api/accounting/reports/purchases-by-item?${query}`, { credentials: 'include' });
      await assertOk(res, 'Could not load the purchases report - try again');
      const json = await res.json();
      if (latest()) setRows(json.data || []);
      return true;
    } catch (err: unknown) {
      if (latest()) {
        setRows([]);
        setError(apiErrorMessage(err, 'Could not load the purchases report - try again'));
      }
      return false;
    } finally {
      if (latest()) setLoading(false);
    }
  }, [query]);

  const stale = useGatedReportLoad(query, dates, load);

  const totals = rows.reduce((a, r) => ({
    qtyOrdered: a.qtyOrdered + r.qtyOrdered, totalCost: a.totalCost + r.totalCost,
  }), { qtyOrdered: 0, totalCost: 0 });

  return (
    <AppLayout>
      <div className="min-h-screen bg-[var(--ff-bg-primary)]">
        <div className="border-b border-[var(--ff-border-light)] bg-[var(--ff-bg-secondary)] px-6 py-4">
          <div className="flex items-center justify-between max-lg:flex-wrap max-lg:gap-3">
            <div className="flex items-center gap-3">
              <div className="p-2 rounded-lg bg-orange-500/10"><ShoppingCart className="h-6 w-6 text-orange-500" /></div>
              <div>
                <h1 className="text-2xl font-bold text-[var(--ff-text-primary)]">Purchases by Item</h1>
                <p className="text-sm text-[var(--ff-text-secondary)]">Ordered per product or item, excl. VAT. Draft, unapproved and cancelled orders are not counted. Closed orders count at their full ordered quantity, even if not everything was delivered. Purchase orders only: bills without an order, supplier credit notes and returns are not included.</p>
              </div>
            </div>
            <div className="flex items-center gap-3 max-lg:flex-wrap">
              <GatedDateField gate={dates} gateKey="from" label="From" value={from || null} onValue={setFrom} />
              <GatedDateField gate={dates} gateKey="to" label="To" value={to || null} onValue={setTo} />
              <button onClick={() => window.open(`/api/accounting/reports/purchases-by-item?from=${from}&to=${to}&format=csv`, '_blank')} disabled={dates.blocked}
                className="flex items-center gap-1.5 px-3 py-1.5 text-sm bg-brand-600 hover:bg-brand-700 disabled:opacity-50 text-white rounded-lg max-lg:min-h-11">
                <Download className="h-4 w-4" /> CSV
              </button>
            </div>
          </div>
        </div>
        <div className="p-6">
          <FixDateNotice gate={dates} hidden={stale} className="mb-4" />
          {error && <div className="bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded mb-4">{error}</div>}
          {!stale && (
            <div className="bg-[var(--ff-bg-secondary)] rounded-lg border border-[var(--ff-border-light)] overflow-hidden">
              {loading ? (
                <div className="p-8 text-center"><Loader2 className="h-6 w-6 animate-spin text-[var(--ff-text-tertiary)] mx-auto" /></div>
              ) : rows.length === 0 ? (
                <div className="p-8 text-center text-[var(--ff-text-tertiary)]">No purchase data for this period</div>
              ) : (
                <table className="w-full text-sm table-cards">
                  <thead><tr className="border-b border-[var(--ff-border-light)] bg-[var(--ff-bg-tertiary)]">
                    <th className="px-4 py-3 text-left text-xs tracking-[0.12em] font-semibold text-[var(--ff-text-secondary)] uppercase">Code</th>
                    <th className="px-4 py-3 text-left text-xs tracking-[0.12em] font-semibold text-[var(--ff-text-secondary)] uppercase">Item</th>
                    <th className="px-4 py-3 text-left text-xs tracking-[0.12em] font-semibold text-[var(--ff-text-secondary)] uppercase">Category</th>
                    <th className="px-4 py-3 text-right text-xs tracking-[0.12em] font-semibold text-[var(--ff-text-secondary)] uppercase">POs</th>
                    <th className="px-4 py-3 text-right text-xs tracking-[0.12em] font-semibold text-[var(--ff-text-secondary)] uppercase">Qty Ordered</th>
                    <th className="px-4 py-3 text-right text-xs tracking-[0.12em] font-semibold text-[var(--ff-text-secondary)] uppercase">Total Cost</th>
                    <th className="px-4 py-3 text-right text-xs tracking-[0.12em] font-semibold text-[var(--ff-text-secondary)] uppercase">Avg Cost</th>
                  </tr></thead>
                  <tbody className="divide-y divide-[var(--ff-border-light)]">
                    {rows.map(r => (
                      <tr key={`${r.kind}-${r.id}`} className="hover:bg-teal-500/[0.04]">
                        <td className="px-4 py-3 font-mono text-xs text-[var(--ff-text-tertiary)]">{r.kind === 'unlinked' ? <span className="lg:hidden">Unlinked lines</span> : r.itemCode}</td>
                        <td data-label="Item" className="px-4 py-3 text-[var(--ff-text-primary)] font-medium"><span>{r.name}{KIND_LABEL[r.kind] && <span className="text-xs font-normal text-[var(--ff-text-tertiary)]"> {KIND_LABEL[r.kind]}</span>}</span></td>
                        <td data-label="Category" className={`px-4 py-3 text-[var(--ff-text-secondary)]${r.category ? '' : ' max-lg:!hidden'}`}>{r.category}</td>
                        <td data-label="POs" className="px-4 py-3 text-right tabular-nums text-[var(--ff-text-secondary)]">{r.poCount}</td>
                        <td data-label="Qty Ordered" className="px-4 py-3 text-right tabular-nums text-[var(--ff-text-primary)]">{r.qtyOrdered}</td>
                        <td data-label="Total Cost" className="px-4 py-3 text-right tabular-nums text-orange-400">{fmt(r.totalCost)}</td>
                        <td data-label="Avg Cost" className={`px-4 py-3 text-right tabular-nums text-[var(--ff-text-secondary)]${r.kind === 'unlinked' ? ' max-lg:!hidden' : ''}`}>{r.kind === 'unlinked' ? '' : fmt(r.avgCost)}</td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot><tr className="border-t-2 border-[var(--ff-border-medium)] bg-[var(--ff-bg-tertiary)] font-bold">
                    <td className="px-4 py-3" colSpan={4}>TOTAL</td>
                    <td data-label="Qty Ordered" className="px-4 py-3 text-right text-[var(--ff-text-primary)]">{Math.round(totals.qtyOrdered * 100) / 100}</td>
                    <td data-label="Total Cost" className="px-4 py-3 text-right tabular-nums text-orange-400">{fmt(totals.totalCost)}</td>
                    <td className="px-4 py-3 max-lg:!hidden"></td>
                  </tr></tfoot>
                </table>
              )}
            </div>
          )}
        </div>
      </div>
    </AppLayout>
  );
}
