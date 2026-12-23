/**
 * The draft run's banner of FibreFlow workers whose locked hours were held (#1662, plan ruling 6;
 * GET /api/payroll/runs/[id]/external-hours): each by name and payroll code, with the reason, so payroll enters their hours
 * by hand or fixes the cause and FibreFlow locks the week again. Nothing renders when no worker was held.
 */
import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { apiErrorMessage, apiJson } from '@/lib/apiFetch';
import { formatDisplayDate } from '@/utils/dateFormat';

interface HeldWorker {
  workerRef: string;
  workerName: string;
  payrollCode: string | null;
  reason: string;
  lockId: string;
  version: number;
  periodStart: string;
  periodEnd: string;
}

export function ExternalHoursBanner({ runId }: { runId: string }) {
  const [held, setHeld] = useState<HeldWorker[]>([]);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      const data = (await apiJson(`/api/payroll/runs/${runId}/external-hours`, undefined, 'Could not load the FibreFlow hours held back')) as { held?: HeldWorker[] };
      setHeld(Array.isArray(data?.held) ? data.held : []);
      setError('');
    } catch (err) {
      setError(apiErrorMessage(err, 'Could not load the FibreFlow hours held back'));
    }
  }, [runId]);
  useEffect(() => { void load(); }, [load]);

  if (held.length === 0 && !error) return null;
  return (
    <section aria-label="FibreFlow hours held back" className="rounded-lg border border-amber-500/40 bg-amber-500/5 p-4 space-y-3">
      <h2 className="flex items-center gap-2 text-sm font-semibold text-[var(--ff-text-primary)]">
        <AlertTriangle className="h-4 w-4 text-amber-600 dark:text-amber-400" aria-hidden="true" />
        {held.length === 1 ? '1 worker' : `${held.length} workers`} from FibreFlow not on this run
      </h2>
      <p className="text-sm text-[var(--ff-text-secondary)]">
        Their locked hours were held, not sent. Enter their hours on the run yourself, or fix the reason and lock the week in FibreFlow again.
      </p>
      <ul className="divide-y divide-[var(--ff-border-primary)]">
        {held.map((w) => (
          <li key={`${w.lockId}|${w.workerRef}`} className="py-2 text-sm">
            <p className="font-medium text-[var(--ff-text-primary)]">
              {w.workerName}{w.payrollCode ? ` (${w.payrollCode})` : ' (no payroll code)'}
              <span className="ml-2 font-normal text-[var(--ff-text-tertiary)]">
                week {formatDisplayDate(w.periodStart)} to {formatDisplayDate(w.periodEnd)}, version {w.version}
              </span>
            </p>
            <p className="text-[var(--ff-text-secondary)]">{w.reason}</p>
          </li>
        ))}
      </ul>
      {error && <p role="alert" className="text-sm text-red-700 dark:text-red-400">{error}</p>}
    </section>
  );
}
