/**
 * Supplier Credit Note Detail Page
 */

import { useState, useEffect, useCallback } from 'react';
import { useRouter } from 'next/router';
import { AppLayout } from '@/components/layout/AppLayout';
import Link from 'next/link';
import {
  ArrowLeft, FileText, Loader2, AlertCircle,
  CheckCircle2, RotateCcw, Pencil, XCircle,
} from 'lucide-react';
import { formatCurrency } from '@/utils/formatters';
import { apiErrorMessage, apiFetch, assertOk } from '@/lib/apiFetch';
import { log } from '@/lib/logger';
import type { CreditNote } from '@/modules/accounting/types/ar.types';
import type { DocumentApprovalState } from '@/modules/accounting/types/approval.types';
import { DocumentApprovalPanel, isApprovalHeld } from '@/components/accounting/approvals/DocumentApprovalPanel';
import { formatDisplayDate } from '@/utils/dateFormat';
import { vatTotalLabel } from '@/modules/accounting/services/shared/vatLineAmounts';
import { SupplierCreditKeepChoice } from '@/components/accounting/ap/SupplierCreditKeepChoice';
import { SupplierCreditPosting } from '@/components/accounting/ap/SupplierCreditPosting';
import { SupplierCreditApplication } from '@/components/accounting/ap/SupplierCreditApplication';
import { useSupplierCreditPreview } from '@/components/accounting/ap/useSupplierCreditPreview';

/** R-035: the detail GET adds the derived approval state while the note is a draft. */
type NoteWithApproval = CreditNote & { approval?: DocumentApprovalState | null };

const STATUS_COLORS: Record<string, string> = {
  draft: 'bg-gray-500/20 text-gray-400',
  approved: 'bg-teal-500/20 text-teal-400',
  applied: 'bg-blue-500/20 text-blue-400',
  cancelled: 'bg-red-500/20 text-red-400',
};

function StatusBadge({ status }: { status: string }) {
  return (
    <span className={`inline-flex items-center px-3 py-1 rounded-full text-sm font-medium ${STATUS_COLORS[status] ?? 'bg-gray-500/20 text-gray-400'}`}>
      {status.charAt(0).toUpperCase() + status.slice(1)}
    </span>
  );
}

function toDateStr(val: Date | string | null | undefined): string {
  if (!val) return '—';
  if (val instanceof Date) return formatDisplayDate(val);
  return formatDisplayDate(String(val));
}

export default function SupplierCreditNoteDetailPage() {
  const router = useRouter();
  const { id } = router.query;
  const [note, setNote] = useState<NoteWithApproval | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [actionLoading, setActionLoading] = useState('');

  const loadNote = useCallback(async () => {
    setLoading(true);
    try {
      const r = await apiFetch(`/api/accounting/supplier-credit-notes?id=${id}`);
      await assertOk(r, 'Could not load the supplier credit note - try again');
      const json = await r.json() as { data?: NoteWithApproval } | NoteWithApproval;
      setNote((json as { data?: NoteWithApproval }).data ?? (json as NoteWithApproval));
    } catch (err) {
      setNote(null);
      setError(apiErrorMessage(err, 'Could not load the supplier credit note - try again'));
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    if (!id || typeof id !== 'string') return;
    void loadNote();
  }, [id, loadNote]);

  // What posting this draft will lower: shown beside Post, and the posting is refused if it would differ.
  const draft = note?.status === 'draft' ? note : null;
  const [keep, setKeep] = useState(false);
  const keepOnAccount = keep && !draft?.supplierInvoiceId;
  const target = useSupplierCreditPreview(draft?.supplierId ?? '', draft?.supplierInvoiceId ?? '', Number(draft?.totalAmount ?? 0), keepOnAccount,
    draft ? { net: Number(draft.subtotal), vat: Number(draft.taxAmount), glAccountId: draft.glAccountId ?? '', creditDate: String(draft.creditDate).slice(0, 10) } : undefined);

  const doAction = async (action: 'post' | 'reverse') => {
    if (!note) return;
    setActionLoading(action);
    setError('');
    try {
      const res = await apiFetch('/api/accounting/supplier-credit-notes', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: note.id, action, ...(action === 'post' ? { expectedApplication: target.preview?.application, journalFingerprint: target.preview?.journalFingerprint ?? undefined, autoApply: keepOnAccount ? 'none' : 'fifo' } : {}) }),
      });
      // R-035: 409 is the approval gate — reload so the page offers Submit for approval.
      if (res.status === 409) { target.reload(); await loadNote(); }
      await assertOk(res, 'Could not update the credit note - try again');
      const json = await res.json() as { data?: CreditNote };
      setNote(json.data ?? (json as unknown as CreditNote));
    } catch (err) {
      setError(apiErrorMessage(err, 'Could not update the credit note - try again'));
    } finally {
      setActionLoading('');
    }
  };

  // A draft is CANCELLED, not deleted: it posts nothing, stays on the books as cancelled and keeps its number.
  // `cancel_draft` is draft-only: a note approved since this page loaded is refused, not reversed (`cancel` would reverse it).
  const doCancelDraft = async () => {
    if (!note || !confirm('Cancel this draft credit note? It stays on the books as cancelled and cannot be reopened.')) return;
    setActionLoading('cancel');
    setError('');
    try {
      const res = await apiFetch('/api/accounting/credit-notes-action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'cancel_draft', creditNoteId: note.id }),
      });
      await assertOk(res, 'Could not cancel the draft credit note - try again');
      try { await router.push('/accounting/supplier-credit-notes'); } catch (e) { log.warn('navigation failed', { error: e }, 'supplier-credit-notes-id'); }
      setActionLoading('');
    } catch (err) {
      setError(apiErrorMessage(err, 'Could not cancel the draft credit note - try again'));
      setActionLoading('');
    }
  };

  if (loading) {
    return (
      <AppLayout>
        <div className="flex items-center justify-center min-h-[60vh]">
          <Loader2 className="h-8 w-8 animate-spin text-orange-500" />
        </div>
      </AppLayout>
    );
  }

  if (!note) {
    return (
      <AppLayout>
        <div className="flex flex-col items-center justify-center min-h-[60vh] gap-3">
          <AlertCircle className="h-8 w-8 text-red-400" />
          <p className="text-[var(--ff-text-secondary)]">{error || 'Credit note not found'}</p>
          <Link href="/accounting/supplier-credit-notes" className="text-sm text-orange-400 hover:text-orange-300">
            Back to Supplier Credit Notes
          </Link>
        </div>
      </AppLayout>
    );
  }

  const infoCards = [
    { label: 'CN Number', value: note.creditNoteNumber },
    { label: 'Supplier', value: note.supplierName ?? '—' },
    { label: 'Credit Date', value: toDateStr(note.creditDate) },
    { label: 'Invoice Ref', value: note.invoiceNumber ?? '—' },
    { label: 'Reason', value: note.reason ?? '—' },
    { label: 'Created', value: toDateStr(note.createdAt) },
  ];

  return (
    <AppLayout>
      <div className="min-h-screen bg-[var(--ff-bg-primary)]">
        {/* Header */}
        <div className="border-b border-[var(--ff-border-light)] bg-[var(--ff-bg-secondary)] px-6 py-4">
          <Link
            href="/accounting/supplier-credit-notes"
            className="inline-flex items-center gap-1 text-sm text-[var(--ff-text-secondary)] hover:text-orange-400 mb-3"
          >
            <ArrowLeft className="h-4 w-4" /> Back to Supplier Credit Notes
          </Link>

          <div className="flex items-center justify-between flex-wrap gap-4">
            <div className="flex items-center gap-3">
              <div className="p-2 rounded-lg bg-orange-500/10">
                <FileText className="h-6 w-6 text-orange-500" />
              </div>
              <div>
                <h1 className="text-2xl font-bold text-[var(--ff-text-primary)]">
                  {note.creditNoteNumber}
                </h1>
                <p className="text-sm text-[var(--ff-text-secondary)]">
                  {note.supplierName ?? 'Unknown supplier'} — supplier credit note
                </p>
              </div>
              <StatusBadge status={note.status} />
            </div>

            {/* Action buttons */}
            <div className="flex items-center gap-2">
              {note.status === 'draft' && (
                <>
                  {/* R-035: while approval holds the note, the panel offers Submit instead. */}
                  {!isApprovalHeld(note.approval) && (
                    <button
                      onClick={() => { void doAction('post'); }}
                      disabled={!!actionLoading || !target.preview}
                      className="inline-flex items-center gap-1.5 px-3 py-2 bg-brand-600 text-white rounded-lg text-sm hover:bg-brand-700 disabled:opacity-50"
                    >
                      <CheckCircle2 className="h-4 w-4" />
                      {actionLoading === 'post' ? 'Posting...' : 'Post'}
                    </button>
                  )}
                  <Link
                    href={`/accounting/supplier-credit-notes/new?edit=${note.id}`}
                    className="inline-flex items-center gap-1.5 px-3 py-2 border border-[var(--ff-border-light)] text-[var(--ff-text-secondary)] rounded-lg text-sm hover:bg-[var(--ff-bg-primary)]"
                  >
                    <Pencil className="h-4 w-4" /> Edit
                  </Link>
                  <button
                    onClick={() => { void doCancelDraft(); }}
                    disabled={!!actionLoading}
                    className="inline-flex items-center gap-1.5 px-3 py-2 border border-red-500/40 text-red-400 rounded-lg text-sm hover:bg-red-500/10 disabled:opacity-50"
                  >
                    <XCircle className="h-4 w-4" />
                    {actionLoading === 'cancel' ? 'Cancelling...' : 'Cancel draft'}
                  </button>
                </>
              )}
              {note.status === 'approved' && (
                <button
                  onClick={() => { void doAction('reverse'); }}
                  disabled={!!actionLoading}
                  className="inline-flex items-center gap-1.5 px-3 py-2 border border-amber-500/40 text-amber-400 rounded-lg text-sm hover:bg-amber-500/10 disabled:opacity-50"
                >
                  <RotateCcw className="h-4 w-4" />
                  {actionLoading === 'reverse' ? 'Reversing...' : 'Reverse'}
                </button>
              )}
            </div>
          </div>
        </div>

        {error && (
          <div className="mx-6 mt-4 flex items-center gap-2 p-3 bg-red-500/10 rounded-lg text-red-400 text-sm">
            <AlertCircle className="h-4 w-4" /> {error}
          </div>
        )}
        <DocumentApprovalPanel documentType="supplier_credit_note" documentId={note.id} noun="credit note"
          approval={note.approval} onChanged={loadNote} />

        <div className="p-6 space-y-6">
          {draft && router.query.keepNotSaved === '1' && (
            <p role="alert" className="text-sm text-amber-400">Your choice to keep this credit on the supplier&apos;s account was not saved: choose it again before you post.</p>
          )}
          {draft && !draft.supplierInvoiceId && <SupplierCreditKeepChoice keep={keep} onKeep={setKeep} />}
          {draft && <SupplierCreditApplication preview={target.preview} error={target.error} />}
          {draft && target.preview?.overBill && <p className="text-sm text-red-400">{target.preview.overBill}</p>}
          {draft && <SupplierCreditPosting posting={target.preview?.posting} fromBill={!!draft.supplierInvoiceId && !target.openingBalance} rest={0} />}
          {/* Info cards */}
          <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
            {infoCards.map((c, i) => (
              <div key={i} className="bg-[var(--ff-bg-secondary)] rounded-lg border border-[var(--ff-border-light)] p-4">
                <p className="text-xs text-[var(--ff-text-tertiary)] uppercase tracking-wide">{c.label}</p>
                <p className="text-sm font-semibold mt-1 text-[var(--ff-text-primary)]">{c.value}</p>
              </div>
            ))}
          </div>

          {/* Totals */}
          <div className="bg-[var(--ff-bg-secondary)] rounded-lg border border-[var(--ff-border-light)] p-6">
            <h2 className="text-base font-semibold text-[var(--ff-text-primary)] mb-4">Totals</h2>
            <div className="space-y-2 max-w-xs ml-auto text-sm">
              <div className="flex justify-between">
                <span className="text-[var(--ff-text-secondary)]">Subtotal (excl. VAT)</span>
                <span className="tabular-nums text-[var(--ff-text-primary)]">{formatCurrency(Number(note.subtotal))}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-[var(--ff-text-secondary)]">{vatTotalLabel({ subtotal: Number(note.subtotal), ratePct: Number(note.taxRate), vat: Number(note.taxAmount) })}</span>
                <span className="tabular-nums text-[var(--ff-text-primary)]">{formatCurrency(Number(note.taxAmount))}</span>
              </div>
              <div className="flex justify-between pt-2 border-t border-[var(--ff-border-light)] text-base font-semibold">
                <span className="text-[var(--ff-text-primary)]">Total</span>
                <span className="tabular-nums text-orange-400">{formatCurrency(Number(note.totalAmount))}</span>
              </div>
            </div>
          </div>

          {/* GL Journal link */}
          {note.glJournalEntryId && (
            <div className="bg-[var(--ff-bg-secondary)] rounded-lg border border-[var(--ff-border-light)] p-4">
              <Link
                href={`/accounting/journal-entries/${note.glJournalEntryId}`}
                className="inline-flex items-center gap-2 text-sm text-blue-400 hover:text-blue-300"
              >
                <FileText className="h-4 w-4" /> View GL Journal Entry
              </Link>
            </div>
          )}
        </div>
      </div>
    </AppLayout>
  );
}
