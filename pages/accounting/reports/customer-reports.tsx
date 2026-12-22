/**
 * Customer Reports Page — Sales by Customer
 * Phase 3: Reporting Parity
 */

import { useState, useCallback } from 'react';
import { EnterDateNotice, FixDateNotice, GatedDateField, useDateGate } from '@/components/forms/GatedDateField';
import { AppLayout } from '@/components/layout/AppLayout';
import Link from 'next/link';
import { ArrowLeft, Users, Loader2, AlertCircle, Download } from 'lucide-react';
import { apiFetch, assertOk, apiErrorMessage } from '@/lib/apiFetch';
import { fmtDate } from '@/lib/fmtDate';
import { formatMoney } from '@/lib/money/formatMoney';
import { useGatedReportLoad, type ReportLoad } from '@/components/reports/useGatedReportLoad';

interface Row {
  clientId: string;
  clientName: string;
  invoiceCount: number;
  totalInvoiced: number;
  totalPaid: number;
  balance: number;
}

const fmt = (n: number) => formatMoney(n);

function getDefaultDates() {
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), 1);
  // fmtDate, not toISOString: the period end is the date Paid/Balance are
  // stated at (R-059), and toISOString names yesterday from 00:00 to 02:00 SAST.
  return { periodStart: fmtDate(start), periodEnd: fmtDate(now) };
}

export default function CustomerReportsPage() {
  const defaults = getDefaultDates();
  const [periodStart, setPeriodStart] = useState(defaults.periodStart);
  const [periodEnd, setPeriodEnd] = useState(defaults.periodEnd);
  const dates = useDateGate();
  const [rows, setRows] = useState<Row[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const query = periodStart && periodEnd ? new URLSearchParams({ period_start: periodStart, period_end: periodEnd }).toString() : '';

  const load = useCallback<ReportLoad>(async (latest) => {
    if (!query) { setRows([]); setError(''); setLoading(false); return true; }
    setLoading(true);
    setError('');
    try {
      const res = await apiFetch(`/api/accounting/reports-customer?${query}`, { credentials: 'include' });
      await assertOk(res, 'Could not load the customer report - try again');
      const json = await res.json();
      if (latest()) setRows(json.data || []);
      return true;
    } catch (err) {
      if (latest()) { setRows([]); setError(apiErrorMessage(err, 'Could not load the customer report - try again')); }
      return false;
    } finally { if (latest()) setLoading(false); }
  }, [query]);

  const stale = useGatedReportLoad(query, dates, load);

  function handleExport() {
    const params = new URLSearchParams();
    params.set('period_start', periodStart ?? '');
    params.set('period_end', periodEnd ?? '');
    window.location.href = `/api/accounting/customer-report-export?${params}`;
  }

  const totals = rows.reduce((t, r) => ({
    invoiced: t.invoiced + r.totalInvoiced,
    paid: t.paid + r.totalPaid,
    balance: t.balance + r.balance,
    count: t.count + r.invoiceCount,
  }), { invoiced: 0, paid: 0, balance: 0, count: 0 });

  return (
    <AppLayout>
      <div className="min-h-screen bg-[var(--ff-bg-primary)]">
        <div className="border-b border-[var(--ff-border-light)] bg-[var(--ff-bg-secondary)] px-6 py-4">
          <Link href="/accounting/reports" className="inline-flex items-center gap-1 text-sm text-[var(--ff-text-secondary)] hover:text-[var(--ff-text-primary)] mb-2">
            <ArrowLeft className="h-4 w-4" /> Back to Reports
          </Link>
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <div className="p-2 rounded-lg bg-blue-500/10"><Users className="h-6 w-6 text-blue-600 dark:text-blue-400" /></div>
              <h1 className="text-2xl font-bold text-[var(--ff-text-primary)]">Customer Report</h1>
            </div>
            <button onClick={handleExport} disabled={rows.length === 0 || dates.blocked}
              className="inline-flex items-center gap-2 px-4 py-2 border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800 text-sm font-medium disabled:opacity-50">
              <Download className="h-4 w-4" /> Export CSV
            </button>
          </div>
        </div>

        <div className="p-6 max-w-5xl space-y-4">
          <div className="flex items-center gap-4">
            <div>
              <GatedDateField gate={dates} gateKey="from" label="From" value={periodStart || null} onValue={setPeriodStart} />
            </div>
            <div>
              <GatedDateField gate={dates} gateKey="to" label="To" value={periodEnd || null} onValue={setPeriodEnd} />
            </div>
          </div>

          <FixDateNotice gate={dates} hidden={stale} />
          {error && !stale && <div className="flex items-center gap-2 p-3 rounded-lg bg-red-500/10 text-red-400 text-sm"><AlertCircle className="h-4 w-4" /> {error}</div>}

          {stale ? null : !query ? <EnterDateNotice /> : loading ? (
            <div className="flex items-center justify-center py-12"><Loader2 className="h-6 w-6 animate-spin text-blue-600 dark:text-blue-400" /></div>
          ) : (
            <div className="bg-[var(--ff-bg-secondary)] rounded-lg border border-[var(--ff-border-light)] overflow-hidden max-lg:overflow-x-auto">
              <table className="w-full text-sm">
                <thead><tr className="border-b border-[var(--ff-border-light)] text-left text-[var(--ff-text-secondary)]">
                  <th className="px-4 py-3">Customer</th>
                  <th className="px-4 py-3 text-right">Invoices</th>
                  <th className="px-4 py-3 text-right">Invoiced</th>
                  <th className="px-4 py-3 text-right">Paid at {periodEnd}</th>
                  <th className="px-4 py-3 text-right">Balance at {periodEnd}</th>
                </tr></thead>
                <tbody>
                  {rows.length === 0 && !error && <tr><td colSpan={5} className="px-4 py-8 text-center text-[var(--ff-text-tertiary)]">No data for period</td></tr>}
                  {rows.map(r => (
                    <tr key={r.clientId} className="border-b border-[var(--ff-border-light)] hover:bg-[var(--ff-bg-primary)]/50">
                      <td className="px-4 py-3 text-[var(--ff-text-primary)] font-medium">{r.clientName}</td>
                      <td className="px-4 py-3 text-right text-[var(--ff-text-secondary)]">{r.invoiceCount}</td>
                      <td className="px-4 py-3 text-right text-[var(--ff-text-primary)] tabular-nums">{fmt(r.totalInvoiced)}</td>
                      <td className="px-4 py-3 text-right text-teal-400 tabular-nums">{fmt(r.totalPaid)}</td>
                      <td className="px-4 py-3 text-right tabular-nums font-medium" style={{ color: r.balance > 0.01 ? 'var(--ff-text-primary)' : 'rgb(52 211 153)' }}>{fmt(r.balance)}</td>
                    </tr>
                  ))}
                  {rows.length > 0 && (
                    <tr className="bg-[var(--ff-bg-primary)] font-medium">
                      <td className="px-4 py-3 text-[var(--ff-text-primary)]">TOTAL</td>
                      <td className="px-4 py-3 text-right text-[var(--ff-text-primary)]">{totals.count}</td>
                      <td className="px-4 py-3 text-right text-[var(--ff-text-primary)] tabular-nums">{fmt(totals.invoiced)}</td>
                      <td className="px-4 py-3 text-right text-teal-400 tabular-nums">{fmt(totals.paid)}</td>
                      <td className="px-4 py-3 text-right text-[var(--ff-text-primary)] tabular-nums">{fmt(totals.balance)}</td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </AppLayout>
  );
}
