/**
 * "Link again" in the FibreFlow banner (#1662): the worker's stored link to an IsaFlow employee is gone, so payroll names the
 * employee. The server compares ID or passport numbers and writes the audit record. Where nothing can be compared it asks
 * for a confirmation and a reason first. The hours follow when FibreFlow locks the week again.
 */
import { useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { apiErrorMessage, apiJson } from '@/lib/apiFetch';

interface Answer { linked: boolean; employeeName: string; employeeNumber: string; idNumberChecked: boolean }

export function ExternalHoursLinkAgain({ runId, workerRef, workerName, onLinked }: {
  runId: string; workerRef: string; workerName: string; onLinked: (notice: string) => void;
}) {
  const [number, setNumber] = useState('');
  // The employee to confirm, once the server says nothing could be compared; typing another number asks again.
  const [ask, setAsk] = useState<Answer | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const ready = number.trim() !== '' && (ask === null || (confirmed && reason.trim() !== ''));

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy || !ready) return;
    setBusy(true);
    setError('');
    try {
      const data = (await apiJson(`/api/payroll/runs/${runId}/external-hours`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workerRef, employeeNumber: number.trim(), ...(ask ? { confirmed, reason: reason.trim() } : {}) }),
      }, 'Could not link this worker again')) as Answer;
      if (!data.linked) {
        setAsk(data);
        return;
      }
      onLinked(`${workerName} is linked to ${data.employeeName} (${data.employeeNumber}). `
        + (data.idNumberChecked ? '' : 'No ID check was possible: they stay marked until one succeeds. ')
        + 'Lock the week in FibreFlow again to send the hours.');
    } catch (err) {
      setError(apiErrorMessage(err, 'Could not link this worker again'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={(e) => void submit(e)} className="mt-1 space-y-2">
      <div className="flex flex-wrap items-end gap-2">
        <div className="w-44">
          <Input size="sm" aria-label={`Employee number for ${workerName}`} placeholder="Employee number" value={number} maxLength={20}
            onChange={(e) => { setNumber(e.target.value); setAsk(null); setConfirmed(false); }} />
        </div>
        <Button type="submit" variant="secondary" size="sm" disabled={busy || !ready}>{busy ? 'Linking...' : 'Link again'}</Button>
      </div>
      {ask && (
        <div className="space-y-2">
          <p className="text-[var(--ff-text-primary)]">
            No ID or passport number can be compared for {ask.employeeName} ({ask.employeeNumber}).
          </p>
          <label className="flex items-start gap-2 text-[var(--ff-text-primary)]">
            <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} className="mt-1" />
            I have checked that this is the same person
          </label>
          <div className="max-w-md">
            <Input size="sm" label="Reason (no ID or passport numbers)" value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)} />
          </div>
        </div>
      )}
      {error && <p role="alert" className="text-sm text-red-700 dark:text-red-400">{error}</p>}
    </form>
  );
}
