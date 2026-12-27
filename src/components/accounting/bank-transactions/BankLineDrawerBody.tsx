/**
 * The bank line drawer: one line of the grid with what the grid has no room for, the invoices it paid, its attachments
 * and the journal it is matched to. Read-only. That journal is not always the line's own bank leg: a hand match names any journal line,
 * so this shows the journal as it stands and does not call any of its lines the contra.
 */

import { useState } from 'react';
import Link from 'next/link';
import { StatusPill } from '@/components/ui';
import { useDrawerRead } from '@/components/ui/useDrawerRead';
import type { BankTx } from '@/components/accounting/BankTxTable';
import { type Attachment, isSettled } from '@/components/accounting/bankTxAttachmentHelpers';
import { SettledEvidenceList } from '@/components/accounting/bankTx/SettledEvidenceList';
import { CommentsPanel } from '@/components/accounting/comments/CommentsPanel';
import { AttachmentViewer } from '@/components/accounting/AttachmentViewer';
import { canDownload, previewKind, safeDownloadName } from '@/components/accounting/attachmentPreview';
import { formatMoney } from '@/lib/money/formatMoney';
import { formatDisplayDate } from '@/utils/dateFormat';
import { BankLineInvoices } from './BankLineInvoices';

interface MatchedJournal {
  id: string;
  entryNumber: string;
  entryDate: string;
  status: string;
  lines: { id: string; accountCode?: string; accountName?: string; debit: number; credit: number }[];
}

/** The statuses in which a line can have paid an invoice (the server's SETTLING_LINE_STATUSES). */
const PAID_STATUSES = new Set(['allocated', 'matched', 'reconciled']);
const MUTED = 'text-sm text-[var(--ff-text-secondary)]';
const FAILED = 'text-sm text-red-600 dark:text-red-400';
const HEADING = 'mb-1 text-sm font-semibold text-[var(--ff-text-primary)]';
const LINK = 'text-sm font-medium text-teal-700 hover:underline dark:text-teal-300';

function Field({ label, value }: { label: string; value?: string }) {
  if (!value) return null;
  return (
    <div className="flex justify-between gap-4 py-1 text-sm">
      <dt className="shrink-0 text-[var(--ff-text-secondary)]">{label}</dt>
      <dd className="min-w-0 break-words text-right text-[var(--ff-text-primary)]">{value}</dd>
    </div>
  );
}

function Attachments({ txId, total }: { txId: string; total?: number }) {
  const { data, error, loading } = useDrawerRead<Attachment[]>(
    `/api/accounting/bank-tx-attachments?bankTransactionId=${txId}&include_settled=1`, 'Could not load the attachments - try again');
  const [viewIndex, setViewIndex] = useState<number | null>(null);
  if (loading) return <p className={MUTED}>Loading attachments…</p>;
  if (error || !data) return <p role="alert" className={FAILED}>{error}</p>;
  if (data.length === 0) return <p className={MUTED}>No attachments.</p>;
  // The line's own files, then (read-only) the documents of the bills / invoices it settles. `total` counts both kinds.
  const own = data.filter(a => !isSettled(a));
  const settled = data.filter(isSettled);
  const viewable = [...own, ...settled].filter(a => previewKind(a.file_url, a.content_type) !== 'none');
  return (
    <>
      {total !== undefined && total > data.length && (
        <p data-testid="attachments-truncated" role="status" className="mb-1 text-xs text-amber-700 dark:text-amber-400">
          Showing newest {own.length} of {total - settled.length}
        </p>
      )}
      <ul className="space-y-1">
        {own.map((a) => (
          <li key={a.id} className="flex items-baseline justify-between gap-3">
            {canDownload(a.file_url)
              ? <a href={a.file_url} target="_blank" rel="noopener noreferrer" download={safeDownloadName(a.file_url, a.file_name, a.content_type)} title={a.file_name} className={`min-w-0 truncate ${LINK}`}>{a.file_name}</a>
              : <span title={a.file_name} className={`min-w-0 truncate ${MUTED}`}>{a.file_name}</span>}
            {previewKind(a.file_url, a.content_type) !== 'none' && (
              <button type="button" onClick={() => setViewIndex(viewable.indexOf(a))} aria-label={`View ${a.file_name}`}
                className={`shrink-0 ${LINK}`}>View</button>
            )}
          </li>
        ))}
      </ul>
      <SettledEvidenceList items={settled} onView={(a) => setViewIndex(viewable.indexOf(a))} />
      {viewIndex !== null && (
        <AttachmentViewer attachments={viewable} startIndex={viewIndex} onClose={() => setViewIndex(null)} />
      )}
    </>
  );
}

function Journal({ journalId }: { journalId: string }) {
  const { data, error, loading } = useDrawerRead<MatchedJournal>(
    `/api/accounting/journal-entries-detail?id=${journalId}`, 'Could not load the journal - try again');
  if (loading) return <p className={MUTED}>Loading journal…</p>;
  if (error || !data) return <p role="alert" className={FAILED}>{error}</p>;
  return (
    <>
      <div className="mb-2 flex items-center justify-between gap-3">
        <Link href={`/accounting/journal-entries/${data.id}`} className={LINK}>{data.entryNumber}</Link>
        <span className={MUTED}>{formatDisplayDate(data.entryDate)}</span>
        <StatusPill status={data.status} />
      </div>
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-[var(--ff-border-light)] text-left text-xs text-[var(--ff-text-secondary)]">
            <th className="py-1 font-medium">Account</th>
            <th className="py-1 pl-2 text-right font-medium">Debit</th>
            <th className="py-1 pl-2 text-right font-medium">Credit</th>
          </tr>
        </thead>
        <tbody>
          {data.lines.map((l) => (
            <tr key={l.id} className="border-b border-[var(--ff-border-light)]/50 align-top text-[var(--ff-text-primary)]">
              <td className="break-words py-1.5">{[l.accountCode, l.accountName].filter(Boolean).join(' ')}</td>
              <td className="whitespace-nowrap py-1.5 pl-2 text-right tabular-nums">{l.debit ? formatMoney(l.debit) : ''}</td>
              <td className="whitespace-nowrap py-1.5 pl-2 text-right tabular-nums">{l.credit ? formatMoney(l.credit) : ''}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

export function BankLineDrawerBody({ tx }: { tx: BankTx }) {
  return (
    <div className="space-y-5">
      <div>
        <div className="mb-1 flex items-center justify-between gap-3">
          <p className="tabular-nums text-lg font-semibold text-[var(--ff-text-primary)]">{formatMoney(tx.amount)}</p>
          <StatusPill status={tx.status} />
        </div>
        <dl>
          <Field label="Date" value={formatDisplayDate(tx.transactionDate)} />
          <Field label="Description" value={tx.description} />
          <Field label="Reference" value={tx.reference} />
          <Field label="Bank reference" value={tx.bankReference} />
          <Field label="Allocated to" value={tx.allocatedEntityName} />
          <Field label="Notes" value={tx.notes} />
          {/* An undone exclude leaves excluded_reason on the row: it only means something while the line is excluded. */}
          {tx.status === 'excluded' && <Field label="Excluded because" value={tx.excludeReason} />}
        </dl>
      </div>
      {PAID_STATUSES.has(tx.status) && <BankLineInvoices txId={tx.id} received={tx.amount > 0} />}
      <section>
        <h3 className={HEADING}>Attachments</h3>
        <Attachments txId={tx.id} total={tx.attachmentCount} />
      </section>
      <section>
        <h3 className={HEADING}>Matched journal</h3>
        {tx.matchedJournalEntryId ? <Journal journalId={tx.matchedJournalEntryId} /> : <p className={MUTED}>Not matched to a journal.</p>}
      </section>
      <CommentsPanel recordType="bank_transaction" recordId={tx.id} />
    </div>
  );
}
