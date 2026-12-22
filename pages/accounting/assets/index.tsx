/**
 * Fixed Assets List Page
 * Displays all assets with filters for status and category.
 * Route: /accounting/assets
 */

import { useState, useEffect, useCallback } from 'react';
import { AppLayout } from '@/components/layout/AppLayout';
import { Package, Loader2, Plus, Search, CircleDollarSign, Landmark, TrendingDown } from 'lucide-react';
import Link from 'next/link';
import { KpiStrip } from '@/components/ui';
import { apiErrorMessage, apiFetch, assertOk } from '@/lib/apiFetch';
import { ExportCSVButton } from '@/components/shared/ExportCSVButton';
import { log } from '@/lib/logger';
import { formatMoney } from '@/lib/money/formatMoney';

interface Asset {
  id: string;
  asset_number: string;
  name: string;
  category: string;
  category_name: string;
  purchase_date: string;
  purchase_price: number;
  current_book_value: number;
  accumulated_depreciation: number;
  useful_life_years: number;
  depreciation_method: string;
  status: string;
  location: string;
  serial_number: string | null;
  custodian: string | null;
  production_code: string | null;
  below_threshold: boolean | null;
  sars_rate: number;
}

const fmt = (n: number) => formatMoney(n);

const statusColors: Record<string, string> = {
  available: 'bg-teal-500/10 text-teal-400',
  assigned: 'bg-blue-500/10 text-blue-400',
  in_maintenance: 'bg-amber-500/10 text-amber-400',
  disposed: 'bg-red-500/10 text-red-400',
  written_off: 'bg-gray-500/10 text-gray-400',
};

export default function AssetsListPage() {
  const [assets, setAssets] = useState<Asset[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('');

  const loadAssets = useCallback(async () => {
    setError('');
    try {
      const params = new URLSearchParams();
      if (statusFilter) params.set('status', statusFilter);
      if (categoryFilter) params.set('category', categoryFilter);
      if (search) params.set('search', search);
      const res = await apiFetch(`/api/accounting/assets?${params}`, { credentials: 'include' });
      await assertOk(res, 'Could not load assets - try again');
      const json = await res.json();
      setAssets(json.data || []);
    } catch (err) {
      log.error('Failed to load assets', { error: err }, 'assets-list-page');
      setError(apiErrorMessage(err, 'Could not load assets - try again'));
      setAssets([]);
    }
    setLoading(false);
  }, [statusFilter, categoryFilter, search]);

  useEffect(() => { void loadAssets(); }, [loadAssets]);

  const categories = [...new Set(assets.map(a => a.category_name || a.category || 'Uncategorized'))].sort();

  const summary = {
    totalCost: assets.reduce((s, a) => s + Number(a.purchase_price || 0), 0),
    totalBookValue: assets.reduce((s, a) => s + Number(a.current_book_value || a.purchase_price || 0), 0),
    totalDepreciation: assets.reduce((s, a) => s + Number(a.accumulated_depreciation || 0), 0),
  };

  return (
    <AppLayout>
      <div className="min-h-screen bg-[var(--ff-bg-primary)]">
        <div className="border-b border-[var(--ff-border-light)] bg-[var(--ff-bg-secondary)] px-6 py-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-3">
              <div className="p-2 rounded-lg bg-teal-500/10">
                <Package className="h-6 w-6 text-teal-500" />
              </div>
              <div>
                <h1 className="text-2xl font-bold text-[var(--ff-text-primary)]">Fixed Assets</h1>
                <p className="text-sm text-[var(--ff-text-secondary)]">
                  Asset register with SARS wear-and-tear depreciation
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <ExportCSVButton endpoint="/api/accounting/assets?format=csv" filenamePrefix="assets" label="Export CSV" />
              <Link
                href="/accounting/assets/new"
                className="inline-flex items-center gap-2 px-4 py-2 bg-brand-600 text-white rounded-lg hover:bg-brand-700 text-sm font-medium"
              >
                <Plus className="h-4 w-4" />
                Add Asset
              </Link>
            </div>
          </div>
        </div>

        <div className="p-6 space-y-4">
          <KpiStrip items={[
            { label: 'Total Assets',      value: assets.length,               icon: Package,     tone: 'neutral' },
            { label: 'Total Cost',        value: fmt(summary.totalCost),      icon: CircleDollarSign, tone: 'neutral' },
            { label: 'Total Book Value',  value: fmt(summary.totalBookValue), icon: Landmark,    tone: 'success' },
            { label: 'Total Depreciation',value: fmt(summary.totalDepreciation), icon: TrendingDown, tone: 'warning' },
          ]} />

          {/* Filters */}
          <div className="flex items-center gap-3 flex-wrap">
            <div className="relative">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-[var(--ff-text-tertiary)]" />
              <input
                type="text"
                placeholder="Search assets..."
                value={search}
                onChange={e => setSearch(e.target.value)}
                className="ff-input pl-9 text-sm w-64"
              />
            </div>
            <select aria-label="Status" value={statusFilter} onChange={e => setStatusFilter(e.target.value)} className="ff-select text-sm">
              <option value="">All Status</option>
              <option value="available">Available</option>
              <option value="assigned">Assigned</option>
              <option value="in_maintenance">In Maintenance</option>
              <option value="disposed">Disposed</option>
              <option value="written_off">Written Off</option>
            </select>
            <select aria-label="Category" value={categoryFilter} onChange={e => setCategoryFilter(e.target.value)} className="ff-select text-sm">
              <option value="">All Categories</option>
              {categories.map(c => <option key={c} value={c}>{c}</option>)}
            </select>
            <span className="text-sm text-[var(--ff-text-secondary)]">{assets.length} assets</span>
          </div>

          {error && (
            <div role="alert" className="p-3 bg-red-500/10 border border-red-500/30 rounded-lg text-red-500 text-sm">{error}</div>
          )}

          {/* Table */}
          <div className="bg-[var(--ff-bg-secondary)] rounded-lg border border-[var(--ff-border-light)] overflow-hidden max-lg:overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-[var(--ff-border-light)] text-left text-[var(--ff-text-secondary)]">
                  <th className="px-4 py-3">Asset #</th>
                  <th className="px-4 py-3">Name</th>
                  <th className="px-4 py-3">Category</th>
                  <th className="px-4 py-3">Serial #</th>
                  <th className="px-4 py-3">Custodian</th>
                  <th className="px-4 py-3">Location</th>
                  <th className="px-4 py-3">Prod Code</th>
                  <th className="px-4 py-3 text-right">Cost</th>
                  <th className="px-4 py-3 text-right">Book Value</th>
                  <th className="px-4 py-3">Status</th>
                </tr>
              </thead>
              <tbody>
                {loading && (
                  <tr>
                    <td colSpan={10} className="px-4 py-8 text-center text-[var(--ff-text-tertiary)]">
                      <Loader2 className="h-5 w-5 animate-spin inline mr-2" />Loading…
                    </td>
                  </tr>
                )}
                {!loading && assets.length === 0 && (
                  <tr>
                    <td colSpan={10} className="px-4 py-8 text-center text-[var(--ff-text-tertiary)]">
                      No assets found. <Link href="/accounting/assets/new" className="text-teal-400 hover:underline">Add your first asset</Link>
                    </td>
                  </tr>
                )}
                {assets.map((a, i) => (
                  <tr key={a.id} className={`border-b border-[var(--ff-border-light)] hover:bg-[var(--ff-bg-primary)]/50 ${i % 2 === 0 ? '' : 'bg-[var(--ff-bg-primary)]/10'}`}>
                    <td className="px-4 py-3 font-mono text-xs font-semibold text-[var(--ff-text-primary)]">
                      <Link href={`/accounting/assets/${a.id}`} className="hover:text-teal-400">
                        {a.asset_number}
                      </Link>
                      {a.below_threshold && <span className="ml-1 text-amber-400 text-xs">⚠</span>}
                    </td>
                    <td className="px-4 py-3 text-[var(--ff-text-secondary)] truncate max-w-[160px]">{a.name}</td>
                    <td className="px-4 py-3 text-[var(--ff-text-secondary)] text-xs">{a.category_name || a.category || '—'}</td>
                    <td className="px-4 py-3 text-[var(--ff-text-tertiary)] font-mono text-xs">{a.serial_number || '—'}</td>
                    <td className="px-4 py-3 text-[var(--ff-text-tertiary)] text-xs">{a.custodian || '—'}</td>
                    <td className="px-4 py-3 text-[var(--ff-text-tertiary)] text-xs">{a.location || '—'}</td>
                    <td className="px-4 py-3 text-[var(--ff-text-tertiary)] font-mono text-xs">{a.production_code || '—'}</td>
                    <td className="px-4 py-3 text-right text-[var(--ff-text-primary)] tabular-nums text-xs">{fmt(Number(a.purchase_price))}</td>
                    <td className="px-4 py-3 text-right text-teal-400 tabular-nums text-xs">{fmt(Number(a.current_book_value || a.purchase_price))}</td>
                    <td className="px-4 py-3">
                      <span className={`px-2 py-0.5 rounded-full text-xs font-medium capitalize ${statusColors[a.status] ?? ''}`}>
                        {(a.status || '').replace(/_/g, ' ')}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </AppLayout>
  );
}
