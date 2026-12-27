/**
 * Bills > Intercompany, "Payments from your group" (P4-C): the payments a payer in the group applied to bills linked to this company's
 * invoices, under the invoice list, shown only when there is one. Each row says whether the payer's books still say what it says (Live /
 * Stale: <reason>) and what does not fit this company's invoice (Check: <mismatch>). Reject (a reason is required), Dismiss (asked first) and
 * Restore of a dismissed one; P4-D: Accept from the detail drawer (its preview, a posting date, a confirm), which clears the payment against the
 * invoice; a refusal shows its sentence and reloads. Every action button and notice names its row by payment and invoice. A failed reload keeps
 * the list (and any open dialog) with an alert above it; a 409 reloads the list. Accept (and the words about it) only while the dark flag
 * intercompany_loan_clearing is on for this company (the list's `loanClearingEnabled`; a missing answer is off). Pages of 100, newest first:
 * Previous / Next under the table; the rows shown stay until the next page is in, and another filter starts at its first page.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertCircle } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { ApiRequestError, apiErrorMessage, apiJson } from '@/lib/apiFetch';
import { INBOX_MAX_OFFSET, type InboxFilter } from '@/modules/accounting/services/intercompany/inboxTypes';
import type { AllocationItem, AllocationPage } from '@/modules/accounting/services/intercompany/allocationInboxTypes';
import type { AllocationClearingPreview } from '@/modules/accounting/services/intercompany/allocationClearTypes';
import { AllocationDetailDrawer } from './AllocationDetailDrawer';
import { AllocationAcceptModal } from './AllocationAcceptModal';
import { InboxRejectModal } from './InboxRejectModal';
import { AllocationRow } from './AllocationRow';
import { isOpen, rowLabel, rowLabels } from './allocationLabels';

interface Props {
  filter: InboxFilter;
  canWrite: boolean;
  onNotice: (n: { msg: string; ok: boolean }) => void;
  /** How many payments the last answer listed (not reported while a list loads): the invoice list words its empty state by it. */
  onCount?: (n: number) => void;
}

const LIMIT = 100;
const COLUMNS = ['Payer', 'Payment', 'Your invoice', 'Amount', 'Open amount', 'State'];
const LOAD_ERROR = 'Could not load the payments from your group - try again';
const isConflict = (err: unknown) => err instanceof ApiRequestError && err.status === 409;
/** The message a dialog was opened on, as the newest answer lists it; closed (null) when it is not listed any more, or `still` fails. */
const keep = (byId: Map<string, AllocationItem>, still: (i: AllocationItem) => boolean) =>
  (cur: AllocationItem | null): AllocationItem | null => { const now = cur ? byId.get(cur.id) : undefined; return now && still(now) ? now : null; };

export function AllocationInboxSection({ filter, canWrite, onNotice, onCount }: Props) {
  // `from`: the offset the rows shown were loaded at. `offset` is the one asked for; they differ while (or after a failure when) a page loads.
  const [page, setPage] = useState<(AllocationPage & { from: number }) | null>(null);
  const [offset, setOffset] = useState(0);
  const [offsetFilter, setOffsetFilter] = useState(filter);
  // Another filter: back to the first page during this render, so the old offset is never asked of the new filter.
  if (offsetFilter !== filter) { setOffsetFilter(filter); setOffset(0); }
  const [error, setError] = useState('');
  const [open, setOpen] = useState<AllocationItem | null>(null);
  const [rejecting, setRejecting] = useState<AllocationItem | null>(null);
  const [confirming, setConfirming] = useState<AllocationItem | null>(null);
  const [accepting, setAccepting] = useState<{ item: AllocationItem; preview: AllocationClearingPreview } | null>(null);
  // Per row: an action in flight on one row leaves the others usable.
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  // Only the newest load may write state: a slow answer for the other filter must not replace this one.
  const latest = useRef(0);

  const load = useCallback(async () => {
    const mine = ++latest.current;
    try {
      const result = await apiJson(`/api/accounting/intercompany/allocations?filter=${filter}&limit=${LIMIT}&offset=${offset}`, undefined, LOAD_ERROR);
      if (mine !== latest.current) return;
      // the list shrank below this page: straight to its last page, never an empty one; always an earlier offset, so it ends even if total disagrees
      if (result.items.length === 0 && offset > 0) {
        const last = Math.floor((result.total - 1) / LIMIT) * LIMIT;
        setOffset(Math.max(0, Math.min(last, offset - LIMIT)));
        return;
      }
      setPage({ ...result, from: offset });
      setError('');
      // no drawer or dialog outlives its row: one on a message this answer no longer lists (or no longer open, for an action) is closed
      const byId = new Map(result.items.map((i) => [i.id, i]));
      setOpen(keep(byId, () => true));
      setRejecting(keep(byId, isOpen));
      setConfirming(keep(byId, isOpen));
      setAccepting((cur) => { const now = cur ? byId.get(cur.item.id) : undefined; return cur && now && isOpen(now) ? { ...cur, item: now } : null; });
    } catch (err) {
      // the last list stays (and so does any open dialog): the alert says the reload failed
      if (mine === latest.current) setError(apiErrorMessage(err, LOAD_ERROR));
    }
  }, [filter, offset]);

  useEffect(() => { setPage(null); setError(''); }, [filter]);
  useEffect(() => { void load(); }, [load]);
  // An action finishing after a tab switch reloads the tab now shown (the newest `load`), never the one it started on.
  const loadNow = useRef(load);
  useEffect(() => { loadNow.current = load; }, [load]);
  const reload = useCallback(() => loadNow.current(), []);
  // The count of the last answer; none listed when this tab's first load failed; nothing said while a list loads.
  useEffect(() => { if (page) onCount?.(page.items.length); else if (error) onCount?.(0); }, [onCount, page, error]);

  const mark = (id: string, on: boolean) => setBusy((b) => { const n = new Set(b); if (on) n.add(id); else n.delete(id); return n; });

  async function act(item: AllocationItem, what: 'dismiss' | 'restore', done: string) {
    mark(item.id, true);
    try {
      await apiJson(`/api/accounting/intercompany/allocations/${item.id}/${what}`, { method: 'POST' }, `Could not ${what} this payment - try again`);
      setOpen(null);
      onNotice({ msg: done, ok: true });
      await reload();
    } catch (err) {
      onNotice({ msg: apiErrorMessage(err, `Could not ${what} this payment - try again`), ok: false });
      if (isConflict(err)) void reload();     // someone else moved it: show it as it now is
    } finally {
      mark(item.id, false);
    }
  }

  const items = page?.items ?? [];
  const labels = rowLabels(items);
  const labelOf = (i: AllocationItem) => labels.get(i.id) ?? rowLabel(i);
  const alert = error && (
    <div role="alert" className="flex items-center gap-2 p-3 rounded-lg bg-red-500/10 text-red-600 dark:text-red-400 text-sm">
      <AlertCircle className="h-4 w-4 flex-shrink-0" aria-hidden /><span className="flex-1">Payments from your group: {error}</span>
      <button type="button" onClick={() => void reload()} className="underline">Try again</button>
    </div>
  );
  if (items.length === 0) return alert || null;
  const clearingEnabled = page?.loanClearingEnabled === true;

  return (
    <>
      {alert}
      <section aria-labelledby="ic-allocations-heading" className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 overflow-hidden shadow-sm">
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800">
          <h2 id="ic-allocations-heading" className="text-base font-semibold text-ink">Payments from your group</h2>
          <p className="text-sm text-ink-muted">
            {clearingEnabled
              ? 'Payments a company in your group applied to bills linked to your invoices. Accept one to clear it against your invoice through your intercompany loan account (one journal in your books); or reject or dismiss it.'
              : 'Payments a company in your group applied to bills linked to your invoices. You can reject or dismiss one.'}
          </p>
        </div>
        <table className="table-cards w-full text-sm" data-testid="allocation-table">
          <caption className="sr-only">Payments from your group: payer, payment, your invoice, amount, open amount and state</caption>
          <thead className="bg-slate-50 dark:bg-slate-800/50 border-b border-slate-200 dark:border-slate-800">
            <tr>
              {COLUMNS.map((h, k) => (
                <th key={h} className={`px-5 py-3 text-xs font-semibold text-ink-muted uppercase tracking-wider ${k === 3 || k === 4 ? 'text-right' : 'text-left'}`}>{h}</th>
              ))}
              <th className="px-5 py-3 text-right text-xs font-semibold text-ink-muted uppercase tracking-wider">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
            {items.map((i) => (
              <AllocationRow key={i.id} item={i} label={labelOf(i)} canWrite={canWrite} busy={busy.has(i.id)} onDetails={() => setOpen(i)}
                onReject={() => setRejecting(i)} onDismiss={() => setConfirming(i)}
                onRestore={() => void act(i, 'restore', `Restored ${labelOf(i)}.`)} />
            ))}
          </tbody>
        </table>
        {/* rows and total are read separately: a later page keeps its way back even when the total no longer reaches it */}
        {page && (page.total > items.length || page.from > 0) && (
          <div className="flex items-center justify-between px-5 py-3 border-t border-slate-200 dark:border-slate-800 text-sm text-ink-muted">
            <span>Showing {page.from + 1}-{page.from + items.length} of {Math.max(page.total, page.from + items.length)}</span>
            <div className="flex gap-2">
              <Button variant="secondary" size="sm" aria-label="Previous payments from your group" disabled={page.from !== offset || offset === 0}
                onClick={() => setOffset(offset - LIMIT)}>Previous</Button>
              <Button variant="secondary" size="sm" aria-label="Next payments from your group" disabled={page.from !== offset || offset + items.length >= page.total || offset + LIMIT > INBOX_MAX_OFFSET}
                onClick={() => setOffset(offset + LIMIT)}>Next</Button>
            </div>
          </div>
        )}
        <AllocationDetailDrawer item={open} label={open ? labelOf(open) : ''} canWrite={canWrite} clearingEnabled={clearingEnabled} busy={open !== null && busy.has(open.id)} onClose={() => setOpen(null)}
          onReject={(i) => { setOpen(null); setRejecting(i); }} onDismiss={(i) => { setOpen(null); setConfirming(i); }}
          onAccept={(i, preview) => { setOpen(null); setAccepting({ item: i, preview }); }} />
        <AllocationAcceptModal target={accepting ? { id: accepting.item.id, label: labelOf(accepting.item) } : null} preview={accepting?.preview ?? null}
          onClose={() => setAccepting(null)} onDone={(msg) => { setAccepting(null); onNotice({ msg, ok: true }); void reload(); }}
          onRefused={(msg, stale) => { if (stale) { setAccepting(null); onNotice({ msg, ok: false }); } void reload(); }} />
        <ConfirmDialog open={confirming !== null} title={confirming ? `Dismiss ${labelOf(confirming)}?` : 'Dismiss payment?'}
          message="It is set aside under Handled and nothing changes in your books or the payer's; you can restore it later."
          acceptLabel="Dismiss payment" loading={confirming !== null && busy.has(confirming.id)}
          onCancel={() => setConfirming(null)}
          onAccept={() => { const i = confirming; setConfirming(null); if (i) void act(i, 'dismiss', `Dismissed ${labelOf(i)}. You can restore it under Handled.`); }} />
        <InboxRejectModal path="allocations" item={rejecting ? { id: rejecting.id, number: labelOf(rejecting), senderName: rejecting.senderName } : null}
          onClose={() => setRejecting(null)} onDone={(msg) => { setRejecting(null); onNotice({ msg, ok: true }); void reload(); }}
          onConflict={(msg) => { onNotice({ msg, ok: false }); void reload(); }} />
      </section>
    </>
  );
}
