/**
 * Bulk "Change VAT" on posted bank transactions (docs/design/bank-bulk-change-vat.md). Pick the VAT code, Preview
 * (nothing is written: every check the change runs, rolled back), then Confirm. The selection is sent in batches of 25
 * and the results are combined. Changed lines keep their allocation and go back to New Transactions to be reviewed.
 */
import { useEffect, useRef } from 'react';
import { X } from 'lucide-react';
import { formatMoney } from '@/lib/money/formatMoney';
import { Select } from '@/components/ui/Select';
import { VAT_OPTIONS } from '@/components/accounting/bankTx/bankTxTypes';
import { BankTxModalShell } from '../BankTxModalShell';
import { useChangeVat } from './useChangeVat';
import type { ChangeVatCode, CombinedResult } from './changeVatApi';

interface Props {
  open: boolean;
  ids: readonly string[];
  onClose: () => void;
  /** A change was sent: reload the list and the figures. */
  onChanged: () => void;
}

const OPTIONS = VAT_OPTIONS.map((o) => ({ value: o.value, label: o.label }));
const lines = (n: number) => `${n} line${n === 1 ? '' : 's'}`;
const codeLabel = (c: ChangeVatCode | null) => OPTIONS.find((o) => o.value === c)?.label ?? '';

/** Skipped lines grouped by reason, most common first. */
function bySkipReason(r: CombinedResult): Array<[string, number]> {
  const m = new Map<string, number>();
  for (const s of r.skipped) m.set(s.reason, (m.get(s.reason) ?? 0) + 1);
  return [...m.entries()].sort((a, b) => b[1] - a[1]);
}

function VatImpact({ r }: { r: CombinedResult }) {
  const { outputVatDelta: out, inputVatDelta: inp } = r.totals;
  if (out === 0 && inp === 0) return null;
  const signed = (n: number) => `${n > 0 ? '+' : ''}${formatMoney(n)}`;
  return (
    <p className="mt-1 text-sm text-[var(--ff-text-secondary)]" data-testid="change-vat-impact">
      {out !== 0 && <>Output VAT {signed(out)}. </>}{inp !== 0 && <>Input VAT {signed(inp)}.</>}
    </p>
  );
}

function Outcome({ r, verb }: { r: CombinedResult; verb: 'will change' | 'changed' }) {
  const groups = bySkipReason(r);
  return (
    <div>
      <p className="text-sm text-[var(--ff-text-primary)]" data-testid="change-vat-summary">
        {lines(r.changed.length)} {verb}.
        {r.unchanged.length > 0 && ` ${lines(r.unchanged.length)} already on that code.`}
        {r.skipped.length > 0 && ` ${lines(r.skipped.length)} skipped.`}
        {r.notSent.length > 0 && ` ${lines(r.notSent.length)} not sent.`}
      </p>
      <VatImpact r={r} />
      {groups.length > 0 && (
        <ul className="mt-3 space-y-1 text-sm" aria-label="Skipped lines">
          {groups.map(([reason, n]) => (
            <li key={reason} className="rounded bg-amber-500/10 px-3 py-1.5 text-amber-800 dark:text-amber-200">
              <span className="font-medium">{lines(n)}</span>: {reason}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function ChangeVatModal({ open, ids, onClose, onChanged }: Props) {
  const { state, setCode, runPreview, confirm, reset } = useChangeVat();
  const { phase, code, preview, result, progress, changed } = state;
  useEffect(() => { if (!open) reset(); }, [open, reset]);
  const working = phase === 'previewing' || phase === 'confirming';
  const pending = useRef({ changed, onChanged });
  useEffect(() => { pending.current = { changed, onChanged }; });
  useEffect(() => () => { if (pending.current.changed) pending.current.onChanged(); }, []);
  if (!open) return null;

  const close = () => {
    if (working) return;
    if (changed) { pending.current.changed = false; onChanged(); }
    onClose();
  };
  const shown = phase === 'result' ? result : preview;
  const error = shown?.error ?? null;
  const progressText = progress
    ? `${phase === 'confirming' ? 'Changing' : 'Checking'} ${progress.done} of ${lines(progress.total)}` : '';

  return (
    <BankTxModalShell label="Change VAT" onClose={close} busy={working} closeOnBackdrop>
      <div className="relative flex max-h-[90vh] w-full max-w-2xl flex-col rounded-xl border border-[var(--ff-border-light)] bg-[var(--ff-bg-secondary)] shadow-2xl">
        <div className="flex items-start justify-between border-b border-[var(--ff-border-light)] px-6 py-4">
          <h2 className="pr-4 text-lg font-semibold text-[var(--ff-text-primary)]">Change VAT on {lines(ids.length)}</h2>
          <button type="button" onClick={close} disabled={working} aria-label="Close modal"
            className="shrink-0 rounded p-1 text-[var(--ff-text-tertiary)] hover:bg-[var(--ff-bg-primary)] hover:text-[var(--ff-text-primary)] disabled:opacity-50">
            <X className="h-5 w-5" aria-hidden="true" />
          </button>
        </div>
        <div className="flex-1 overflow-y-auto px-6 py-4">
          <div role="status" aria-live="polite" data-testid="change-vat-progress" className={progressText ? 'mb-3 text-sm text-[var(--ff-text-secondary)]' : 'sr-only'}>
            {progressText}
          </div>
          {phase !== 'result' && (
            <>
              <Select label="New VAT code" options={OPTIONS} value={code} disabled={working}
                onChange={(v) => setCode((v as ChangeVatCode | null) ?? null)} placeholder="Choose a VAT code" />
              <p className="mt-2 text-xs text-[var(--ff-text-tertiary)]">
                Each posted line is reversed and posted again on its original date with the same account and the new VAT
                code. Changed lines go back to New Transactions to be reviewed again. Reconciled lines and lines in a
                filed VAT period are skipped.
              </p>
            </>
          )}
          {error && <div role="alert" className="mt-3 rounded border border-red-500/40 bg-red-500/10 px-3 py-2 text-sm text-red-700 dark:text-red-300">{error}</div>}
          {phase === 'preview' && preview && <div className="mt-4"><Outcome r={preview} verb="will change" /></div>}
          {phase === 'result' && result && <Outcome r={result} verb="changed" />}
        </div>
        <div className="flex items-center justify-end gap-3 border-t border-[var(--ff-border-light)] px-6 py-4">
          {phase !== 'result' ? (
            <>
              <button type="button" data-autofocus onClick={close} disabled={working} className="rounded px-4 py-2 text-sm text-[var(--ff-text-secondary)]">Cancel</button>
              {phase === 'preview' && preview && preview.changed.length > 0 && code ? (
                <button type="button" onClick={() => void confirm(code, preview)} disabled={working}
                  className="rounded bg-brand-600 px-4 py-2 text-sm font-medium text-white disabled:opacity-50">
                  Change {lines(preview.changed.length)} to {codeLabel(code)}
                </button>
              ) : (
                <button type="button" onClick={() => code && void runPreview(ids, code)} disabled={!code || working || ids.length === 0}
                  aria-busy={phase === 'previewing' || undefined}
                  className="rounded bg-brand-600 px-4 py-2 text-sm font-medium text-white disabled:opacity-50">
                  {phase === 'previewing' ? 'Checking...' : 'Preview'}
                </button>
              )}
            </>
          ) : (
            <button type="button" onClick={close} className="rounded bg-brand-600 px-4 py-2 text-sm font-medium text-white">Done</button>
          )}
        </div>
      </div>
    </BankTxModalShell>
  );
}
