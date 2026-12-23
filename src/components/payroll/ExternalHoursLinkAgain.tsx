/**
 * "Link again" in the FibreFlow banner (#1662): the worker's stored link to an IsaFlow employee is gone, so payroll names the
 * employee. The server compares ID numbers and writes the audit record; the hours follow when FibreFlow locks the week again.
 */
import { useState } from 'react';
import { apiErrorMessage, apiJson } from '@/lib/apiFetch';

export function ExternalHoursLinkAgain({ runId, workerRef, workerName, onLinked }: {
  runId: string; workerRef: string; workerName: string; onLinked: (notice: string) => void;
}) {
  const [number, setNumber] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy || number.trim() === '') return;
    setBusy(true);
    setError('');
    try {
      const data = (await apiJson(`/api/payroll/runs/${runId}/external-hours`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ workerRef, employeeNumber: number.trim() }),
      }, 'Could not link this worker again')) as { employeeName: string; employeeNumber: string; idNumberChecked: boolean };
      onLinked(`${workerName} is linked to ${data.employeeName} (${data.employeeNumber}). `
        + (data.idNumberChecked ? '' : 'No ID numbers could be compared: check it is the right person. ')
        + 'Lock the week in FibreFlow again to send the hours.');
    } catch (err) {
      setError(apiErrorMessage(err, 'Could not link this worker again'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={(e) => void submit(e)} className="mt-1 flex flex-wrap items-center gap-2">
      <input
        aria-label={`Employee number for ${workerName}`} placeholder="Employee number" value={number} maxLength={20}
        onChange={(e) => setNumber(e.target.value)}
        className="w-44 rounded-md border border-[var(--ff-border-primary)] bg-[var(--ff-bg-primary)] px-2 py-1 text-sm text-[var(--ff-text-primary)]"
      />
      <button
        type="submit" disabled={busy || number.trim() === ''}
        className="rounded-md border border-[var(--ff-border-primary)] px-3 py-1 text-sm font-medium text-[var(--ff-text-primary)] disabled:opacity-50"
      >
        {busy ? 'Linking...' : 'Link again'}
      </button>
      {error && <p role="alert" className="w-full text-sm text-red-700 dark:text-red-400">{error}</p>}
    </form>
  );
}
