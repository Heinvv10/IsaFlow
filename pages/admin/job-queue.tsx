/**
 * Admin — Background Job Queue
 * Monitor and manage all background jobs across the platform.
 * Route: /admin/job-queue
 */

import { useState, useEffect, useCallback, useRef } from 'react';
import { AdminLayout } from '@/components/admin/AdminLayout';
import { JobBulkActionsBar } from '@/components/admin/job-queue/JobBulkActionsBar';
import { JobTable } from '@/components/admin/job-queue/JobTable';
import { ConfirmModal } from '@/components/admin/ConfirmModal';
import { assertOk, apiErrorMessage } from '@/lib/apiFetch';
import { log } from '@/lib/logger';
import { Loader2, RefreshCw, Zap, Trash2 } from 'lucide-react';
import type { BackgroundJob } from '@/modules/accounting/services/core/jobQueueService';
import { formatDisplayTimeSeconds } from '@/utils/dateFormat';
import { useTimeoutOnce } from '@/hooks/useTimeoutOnce';
import { adminFetch } from '@/lib/admin/adminFetch';

// ─── Constants ────────────────────────────────────────────────────────────────

const STATUS_TABS = ['all', 'pending', 'running', 'completed', 'failed'] as const;
interface BulkResult { processed: number; errors: string[] }

// ─── Main Page ────────────────────────────────────────────────────────────────

export default function JobQueuePage() {
  const [jobs, setJobs]           = useState<BackgroundJob[]>([]);
  const afterDelay = useTimeoutOnce();
  const [total, setTotal]         = useState(0);
  const [loading, setLoading]     = useState(true);
  const [activeTab, setActiveTab] = useState<typeof STATUS_TABS[number]>('all');
  const [retrying, setRetrying]   = useState<string | null>(null);
  const [lastRefresh, setLastRefresh] = useState<Date | null>(null);
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bulkLoading, setBulkLoading] = useState(false);
  const [deletingOld, setDeletingOld] = useState(false);
  const [confirmDeleteOld, setConfirmDeleteOld] = useState(false);
  const [toastMsg, setToastMsg]       = useState<string | null>(null);
  const [loadError, setLoadError]     = useState('');

  const showToast = (msg: string) => {
    setToastMsg(msg);
    afterDelay(() => setToastMsg(null), 3500);
  };

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams({ limit: '100' });
      if (activeTab !== 'all') params.set('status', activeTab);
      const res = await adminFetch(`/api/admin/job-queue?${params}`, { credentials: 'include' });
      await assertOk(res, 'Could not load the job queue - try again');
      const json = await res.json() as { data: { jobs: BackgroundJob[]; total: number } };
      const list = json.data?.jobs ?? [];
      setJobs(list);
      setTotal(json.data?.total ?? 0);
      setLastRefresh(new Date());
      // The 10 s poll keeps what is ticked (audit 4.17: it cleared the selection under the admin); only jobs
      // no longer listed drop out.
      setSelectedIds(prev => {
        const listed = new Set(list.map(j => j.id));
        const kept = new Set([...prev].filter(id => listed.has(id)));
        return kept.size === prev.size ? prev : kept;
      });
      setLoadError('');
    } catch (err) {
      log.error('Failed to load job queue', { error: err }, 'admin-ui');
      setLoadError(apiErrorMessage(err, 'Could not load the job queue - try again'));
      setJobs([]);
      setTotal(0);
    } finally {
      setLoading(false);
    }
  }, [activeTab]);

  useEffect(() => {
    void load();
    intervalRef.current = setInterval(load, 10_000);
    return () => { if (intervalRef.current) clearInterval(intervalRef.current); };
  }, [load]);

  // ── Individual retry ──────────────────────────────────────────────────────
  const handleRetry = async (jobId: string) => {
    setRetrying(jobId);
    try {
      const res = await adminFetch('/api/admin/job-queue', {
        method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'retry', jobId }),
      });
      await assertOk(res, 'Could not retry the job - try again');
      // A single Retry drops only that job from the selection; bulk actions clear it all; the poll keeps it.
      setSelectedIds(prev => { const next = new Set(prev); next.delete(jobId); return next; });
      await load();
    } catch (err) { showToast(apiErrorMessage(err, 'Could not retry the job - try again'));
    } finally { setRetrying(null); }
  };

  // ── Checkbox helpers ──────────────────────────────────────────────────────
  const toggleRow = (id: string) => setSelectedIds(prev => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  const toggleAll = () => {
    setSelectedIds(selectedIds.size === jobs.length ? new Set() : new Set(jobs.map(j => j.id)));
  };

  // ── Bulk actions ──────────────────────────────────────────────────────────
  const callBulk = async (action: 'retry' | 'cancel') => {
    const res = await adminFetch('/api/admin/job-queue/bulk-action', {
      method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, ids: [...selectedIds] }),
    });
    await assertOk(res, action === 'retry' ? 'Could not retry the jobs - try again' : 'Could not cancel the jobs - try again');
    return ((await res.json()) as { data: BulkResult }).data;
  };

  const handleBulkRetry = async () => {
    setBulkLoading(true);
    try {
      const r = await callBulk('retry');
      setSelectedIds(new Set());
      showToast(`Retried ${r.processed} job(s)${r.errors.length ? ` (${r.errors.length} skipped)` : ''}`);
      await load();
    } catch (err) { showToast(apiErrorMessage(err, 'Could not retry the jobs - try again'));
    } finally { setBulkLoading(false); }
  };

  const handleBulkCancel = async () => {
    setBulkLoading(true);
    try {
      const r = await callBulk('cancel');
      setSelectedIds(new Set());
      showToast(`Cancelled ${r.processed} job(s)${r.errors.length ? ` (${r.errors.length} skipped)` : ''}`);
      await load();
    } catch (err) { showToast(apiErrorMessage(err, 'Could not cancel the jobs - try again'));
    } finally { setBulkLoading(false); }
  };

  const handleDeleteOld = async () => {
    setConfirmDeleteOld(false);
    setDeletingOld(true);
    try {
      const res = await adminFetch('/api/admin/job-queue/bulk-action', {
        method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'delete_old', olderThanDays: 30 }),
      });
      await assertOk(res, 'Could not delete the old jobs - try again');
      const json = await res.json() as { data: { processed: number } };
      showToast(`Deleted ${json.data?.processed ?? 0} old job(s) (30d+)`);
      await load();
    } catch (err) { showToast(apiErrorMessage(err, 'Could not delete the old jobs - try again'));
    } finally { setDeletingOld(false); }
  };

  // ── Tab counts ────────────────────────────────────────────────────────────
  const counts = jobs.reduce<Record<string, number>>((acc, j) => {
    acc[j.status] = (acc[j.status] ?? 0) + 1;
    return acc;
  }, {});

  return (
    <AdminLayout title="Background Jobs" ownHeading>
      <div className="min-h-screen bg-white dark:bg-gray-900">
        {toastMsg && (
          <div className="fixed top-4 right-4 z-50 px-4 py-3 bg-brand-700 text-white text-sm rounded-xl shadow-lg">
            {toastMsg}
          </div>
        )}

        {/* Header */}
        <div className="border-b border-gray-300 dark:border-gray-700 bg-slate-100 dark:bg-gray-800 px-6 py-4">
          <div className="flex items-center justify-between max-lg:flex-wrap max-lg:gap-3">
            <div className="flex items-center gap-3">
              <div className="p-2 rounded-lg bg-blue-500/10">
                <Zap className="h-5 w-5 text-blue-400" />
              </div>
              <div>
                <h1 className="text-xl font-semibold text-slate-900 dark:text-white">Background Jobs</h1>
                <p className="text-sm text-gray-600 dark:text-gray-400">
                  {total} total jobs
                  {lastRefresh && ` · refreshed ${formatDisplayTimeSeconds(lastRefresh)}`}
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2 max-lg:w-full max-lg:flex-wrap">
              <button
                onClick={() => setConfirmDeleteOld(true)} disabled={deletingOld}
                className="flex items-center gap-2 max-lg:min-h-11 max-lg:flex-auto max-lg:justify-center px-3 py-2 text-sm text-red-400 hover:text-red-300 border border-red-700/50 hover:border-red-600 rounded-lg transition-colors disabled:opacity-50"
                title="Delete completed/cancelled/failed jobs older than 30 days"
              >
                {deletingOld ? <Loader2 className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4" />}
                Delete Old Jobs (30d)
              </button>
              <button
                onClick={load} disabled={loading}
                className="flex items-center gap-2 max-lg:min-h-11 max-lg:flex-auto max-lg:justify-center px-3 py-2 text-sm text-gray-700 dark:text-gray-300 hover:text-white border border-gray-600 rounded-lg transition-colors disabled:opacity-50"
              >
                <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
                Refresh
              </button>
            </div>
          </div>

          {/* Status Tabs */}
          <div className="flex gap-1 mt-4 max-lg:overflow-x-auto">
            {STATUS_TABS.map(tab => (
              <button
                key={tab} onClick={() => setActiveTab(tab)}
                className={`px-4 py-2 text-sm rounded-t-lg border-b-2 transition-colors capitalize ${ activeTab === tab ? 'text-blue-400 border-blue-400 bg-blue-500/5' : 'text-gray-400 border-transparent hover:text-white' }`}
              >
                {tab}
                {tab !== 'all' && counts[tab] != null && (
                  <span className="ml-1.5 text-xs px-1.5 py-0.5 rounded-full bg-gray-200 dark:bg-gray-700 text-gray-700 dark:text-gray-300">{counts[tab]}</span>
                )}
              </button>
            ))}
          </div>
        </div>

        {/* Table */}
        <div className="p-6">
          {loadError && <p className="mb-4 text-sm text-red-400">{loadError}</p>}
          {selectedIds.size > 0 && (
            <JobBulkActionsBar
              count={selectedIds.size} loading={bulkLoading}
              onRetry={handleBulkRetry} onCancel={handleBulkCancel}
              onClear={() => setSelectedIds(new Set())}
            />
          )}
          <div className="bg-slate-100 dark:bg-gray-800 border border-gray-300 dark:border-gray-700 rounded-xl overflow-hidden">
            {loading && jobs.length === 0 ? (
              <div className="flex items-center justify-center py-20">
                <Loader2 className="h-8 w-8 animate-spin text-blue-400" />
              </div>
            ) : jobs.length === 0 ? (
              <div className="text-center py-16 text-gray-500">
                <Zap className="h-10 w-10 mx-auto mb-3 opacity-30" />
                <p>No jobs found</p>
              </div>
            ) : (
              <JobTable
                jobs={jobs}
                selectedIds={selectedIds}
                retrying={retrying}
                onToggleRow={toggleRow}
                onToggleAll={toggleAll}
                onRetry={handleRetry}
              />
            )}
          </div>
        </div>
      </div>
      <ConfirmModal
        open={confirmDeleteOld}
        title="Delete old jobs"
        message="Permanently delete every completed, cancelled and failed job older than 30 days? This cannot be undone."
        confirmLabel="Delete old jobs"
        loading={deletingOld}
        onConfirm={() => void handleDeleteOld()}
        onCancel={() => setConfirmDeleteOld(false)}
      />
    </AdminLayout>
  );
}
