import { useState } from 'react';
import { Loader2 } from 'lucide-react';
import { apiErrorMessage, apiFetch, assertOk } from '@/lib/apiFetch';
import type { RunLineWarning } from './PayrollRunWarnings';

interface ReviewLine {
  employeeId: string;
  employeeName: string;
  validationResults?: RunLineWarning[];
}

interface Props {
  runId: string;
  lines: ReviewLine[];
  enabled: boolean;
  beforeReview: () => Promise<string | null>;
  onRecalculated: () => Promise<void>;
}

export function PayrollLoanReviewActions({ runId, lines, enabled, beforeReview, onRecalculated }: Props) {
  const blocked = enabled ? lines.filter((line) => line.validationResults?.some(
    (result) => result.code === 'LOAN_INSTALMENT_EXCEEDS_PAY',
  )) : [];
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [reviewing, setReviewing] = useState('');
  const [error, setError] = useState('');
  if (blocked.length === 0) return null;

  const review = async (line: ReviewLine) => {
    const note = (notes[line.employeeId] ?? '').trim();
    if (note.length < 3) return;
    setReviewing(line.employeeId);
    setError('');
    try {
      const held = await beforeReview();
      if (held) throw new Error(held);
      const reviewed = await apiFetch(`/api/payroll/runs/${runId}/loan-review`, {
        method: 'POST',
        body: JSON.stringify({ employeeId: line.employeeId, resolution: 'defer_instalment', note }),
      });
      await assertOk(reviewed, 'Could not record the loan review');
      const recalculated = await apiFetch(`/api/payroll/runs/${runId}/calculate`, { method: 'POST' });
      await assertOk(recalculated, 'The review was recorded, but the run could not be recalculated');
      await onRecalculated();
    } catch (err) {
      setError(apiErrorMessage(err, 'Could not review the blocked loan instalment'));
    } finally {
      setReviewing('');
    }
  };

  return (
    <section className="rounded-lg border border-red-500/40 bg-red-500/5 p-4 space-y-3">
      <div>
        <h2 className="text-sm font-semibold text-red-700 dark:text-red-300">Manual loan review</h2>
        <p className="text-xs text-[var(--ff-text-secondary)]">Defer the unaffordable instalment, record the reason, and recalculate the run.</p>
      </div>
      {error && <p role="alert" className="text-xs text-red-700 dark:text-red-300">{error}</p>}
      {blocked.map((line) => {
        const note = notes[line.employeeId] ?? '';
        const busy = reviewing === line.employeeId;
        return (
          <div key={line.employeeId} className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end">
            <label className="grid gap-1 text-xs text-[var(--ff-text-secondary)]">
              <span>Review note for {line.employeeName}</span>
              <textarea
                rows={2}
                value={note}
                maxLength={500}
                disabled={!!reviewing}
                onChange={(event) => setNotes((current) => ({ ...current, [line.employeeId]: event.target.value }))}
                className="rounded-md border border-[var(--ff-border-primary)] bg-[var(--ff-bg-primary)] px-3 py-2 text-sm text-[var(--ff-text-primary)]"
              />
            </label>
            <button
              type="button"
              disabled={!!reviewing || note.trim().length < 3}
              onClick={() => void review(line)}
              aria-label={`Review and recalculate ${line.employeeName}`}
              className="inline-flex items-center justify-center gap-2 rounded-md bg-red-600 px-3 py-2 text-sm font-medium text-white disabled:opacity-50"
            >
              {busy && <Loader2 className="h-4 w-4 animate-spin" />}
              Review and recalculate
            </button>
          </div>
        );
      })}
    </section>
  );
}
