/** Set or remove, on an existing loan, the reason it carries no fringe benefit. */
import { useState } from 'react';
import { apiFetch, apiErrorMessage, assertOk } from '@/lib/apiFetch';
import type { LoanExemption } from '@/modules/accounting/services/payroll/payrollLoanExemptionText';
import { LoanExemptionSelect } from './LoanExemptionSelect';

interface Props { loanId: string; current: LoanExemption | null; onSaved: () => Promise<void> }

export function LoanExemptionCard({ loanId, current, onSaved }: Props) {
  const [reason, setReason] = useState<LoanExemption | null>(current);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  async function save(): Promise<void> {
    setSaving(true);
    setError('');
    try {
      const res = await apiFetch(`/api/payroll/loans/${loanId}/exemption`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ exemption: reason }),
      });
      await assertOk(res, 'Could not save the reason - try again');
      await onSaved();
    } catch (err) {
      setError(apiErrorMessage(err, 'Could not save the reason - try again'));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="rounded-lg border border-[var(--ff-border-primary)] bg-[var(--ff-surface-primary)] p-4 space-y-3 max-w-xl">
      <LoanExemptionSelect value={reason} onChange={setReason} />
      <p className="text-xs text-[var(--ff-text-secondary)]">
        Pay runs already approved are not corrected. A run calculated but not yet approved must be calculated again.
      </p>
      {error && <p role="alert" className="text-sm text-red-400">{error}</p>}
      <button type="button" onClick={() => { void save(); }} disabled={saving || reason === current}
        className="px-3 py-2 rounded-lg bg-success-700 hover:bg-success-800 text-white text-sm font-medium disabled:opacity-50 max-lg:min-h-11">
        Save reason
      </button>
    </div>
  );
}
