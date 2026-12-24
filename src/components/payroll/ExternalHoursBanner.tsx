/**
 * The draft run's banner of FibreFlow hours that were held (#1662, plan ruling 6; GET /api/payroll/runs/[id]/external-hours):
 * each worker by name and payroll code, with why none of their hours were sent or which lines were not, so payroll enters
 * them by hand or fixes the cause and FibreFlow locks the week again. It also says how many written lines assumed the company
 * schedule for shift or flexible staff, and names the permanent staff taken as full-time for want of weekly hours, so payroll
 * checks them, and the workers linked again with no ID check. Nothing renders when there is none of these. `onMarks` tells
 * the page which of the run's employees are taken as full-time or not ID-checked, so the grid marks their rows.
 */
import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { apiErrorMessage, apiJson } from '@/lib/apiFetch';
import { formatDisplayDate } from '@/utils/dateFormat';
import { ExternalHoursLinkAgain } from './ExternalHoursLinkAgain';
import { formatCurrency } from '@/utils/formatters';

interface HeldWorker {
  workerRef: string;
  workerName: string;
  payrollCode: string | null;
  reason: string | null;
  lines: { workDate: string; hourType: string; hours: number; reason: string; monthEnd?: true; proposal?: { amount: number; basis: string } }[];
  employeeId: string | null;
  lockId: string;
  version: number;
  periodStart: string;
  periodEnd: string;
  link?: 'missing' | 'relinked' | null;
}

interface FullTimeAssumed { workerRef: string; workerName: string; payrollCode: string | null; employeeId: string | null; lines: number }

interface Unchecked { workerRef: string; workerName: string; employeeId: string; employeeNumber: string }

/** The employees of one run treated as full-time for want of weekly hours, and those linked with no ID check. */
export interface RunRowMarks { runId: string; fullTime: ReadonlySet<string>; idNotChecked: ReadonlySet<string> }

const TYPE_LABEL: Record<string, string> = {
  ordinary: 'ordinary time', overtime: 'overtime', sunday: 'Sunday work', public_holiday: 'public holiday work',
  public_holiday_off: 'public holiday not worked',
  leave: 'leave', sick: 'sick leave', unpaid: 'unpaid time',
};

export function ExternalHoursBanner({ runId, onMarks }: { runId: string; onMarks?: (found: RunRowMarks) => void }) {
  const [held, setHeld] = useState<HeldWorker[]>([]);
  const [error, setError] = useState('');
  const [assumed, setAssumed] = useState({ workers: 0, lines: 0 });
  const [notice, setNotice] = useState('');
  const [fullTime, setFullTime] = useState<FullTimeAssumed[]>([]);
  const [unchecked, setUnchecked] = useState<Unchecked[]>([]);

  const load = useCallback(async () => {
    try {
      const data = (await apiJson(`/api/payroll/runs/${runId}/external-hours`, undefined, 'Could not load the FibreFlow hours held back')) as
        { held?: HeldWorker[]; onCompanySchedule?: { workers: number; lines: number }; assumedFullTime?: FullTimeAssumed[]; idNotChecked?: Unchecked[] };
      setHeld(Array.isArray(data?.held) ? data.held : []);
      setAssumed(data?.onCompanySchedule ?? { workers: 0, lines: 0 });
      const found = Array.isArray(data?.assumedFullTime) ? data.assumedFullTime : [];
      setFullTime(found);
      const notChecked = Array.isArray(data?.idNotChecked) ? data.idNotChecked : [];
      setUnchecked(notChecked);
      onMarks?.({ runId, fullTime: new Set(found.flatMap((w) => (w.employeeId ? [w.employeeId] : []))), idNotChecked: new Set(notChecked.map((w) => w.employeeId)) });
      setError('');
    } catch (err) {
      setError(apiErrorMessage(err, 'Could not load the FibreFlow hours held back'));
    }
  }, [runId, onMarks]);
  useEffect(() => { void load(); }, [load]);

  const resolve = async (w: HeldWorker, line: HeldWorker['lines'][number], action: 'entered' | 'dismissed') => {
    try {
      await apiJson(`/api/payroll/runs/${runId}/external-hours`, {
        method: 'POST',
        body: JSON.stringify({ resolve: { lockId: w.lockId, employeeId: w.employeeId, workDate: line.workDate, hourType: line.hourType, action } }),
      }, 'Could not record that');
      await load();
    } catch (err) {
      setError(apiErrorMessage(err, 'Could not record that'));
    }
  };

  const schedule = assumed.lines > 0 && (
    <p className="text-sm text-[var(--ff-text-secondary)]">
      {assumed.lines === 1 ? '1 line' : `${assumed.lines} lines`} for {assumed.workers === 1 ? '1 shift or flexible worker' : `${assumed.workers} shift or flexible workers`}
      {' '}on the run {assumed.lines === 1 ? 'rests' : 'rest'} on the company schedule (Monday to Friday). Check {assumed.lines === 1 ? 'it' : 'them'} before approving.
    </p>
  );
  const fullTimeNote = fullTime.length > 0 && (
    <p className="text-sm text-[var(--ff-text-secondary)]">
      {fullTime.length} permanent staff without weekly hours {fullTime.length === 1 ? 'is' : 'are'} treated as full-time:{' '}
      {fullTime.map((w) => `${w.workerName}${w.payrollCode ? ` (${w.payrollCode})` : ''}, ${w.lines === 1 ? '1 line' : `${w.lines} lines`}`).join('; ')}.
      {' '}Check before approving.
    </p>
  );
  const uncheckedNote = unchecked.length > 0 && (
    <p className="text-sm text-[var(--ff-text-primary)]">
      Linked without an ID check: {unchecked.map((w) => `${w.workerName} (employee ${w.employeeNumber})`).join('; ')}. Check it is the right person
      before approving. This stays until FibreFlow sends a number that agrees.
    </p>
  );
  if (held.length === 0) {
    if (error) return <p role="alert" className="text-sm text-red-700 dark:text-red-400">{error}</p>;
    if (!schedule && !fullTimeNote && !uncheckedNote) return null;
    return <section aria-label="FibreFlow hours to check" className="rounded-lg border border-amber-500/40 bg-amber-500/5 p-4 space-y-2">{uncheckedNote}{schedule}{fullTimeNote}</section>;
  }
  return (
    <section aria-label="FibreFlow hours held back" className="rounded-lg border border-amber-500/40 bg-amber-500/5 p-4 space-y-3">
      <h2 className="flex items-center gap-2 text-sm font-semibold text-[var(--ff-text-primary)]">
        <AlertTriangle className="h-4 w-4 text-amber-600 dark:text-amber-400" aria-hidden="true" />
        FibreFlow hours held back for {held.length === 1 ? '1 worker' : `${held.length} workers`}
      </h2>
      <p className="text-sm text-[var(--ff-text-secondary)]">
        These locked hours are not on the run. Enter them yourself, or fix the reason and lock the week in FibreFlow again.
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
            {w.reason && <p className="text-[var(--ff-text-secondary)]">{w.reason}</p>}
            {w.link === 'missing' && (
              <ExternalHoursLinkAgain runId={runId} workerRef={w.workerRef} workerName={w.workerName}
                onLinked={(message) => { setNotice(message); void load(); }} />
            )}
            {w.link === 'relinked' && <p className="text-[var(--ff-text-primary)]">Linked again. Lock the week in FibreFlow again to send the hours.</p>}
            {w.lines.map((l) => (
              <p key={`${l.workDate}|${l.hourType}`} className="text-[var(--ff-text-secondary)]">
                {formatDisplayDate(l.workDate)}: {l.hours.toFixed(2)} hours of {TYPE_LABEL[l.hourType] ?? l.hourType}. {l.reason}
                {l.monthEnd && (
                  <span className="ml-2 inline-flex gap-3">
                    {(['entered', 'dismissed'] as const).map((action) => (
                      <button key={action} type="button" onClick={() => void resolve(w, l, action)}
                        aria-label={`${action === 'entered' ? 'Mark entered' : 'Dismiss'}: ${w.workerName}, ${formatDisplayDate(l.workDate)}`}
                        className="text-xs text-teal-700 underline dark:text-teal-300">
                        {action === 'entered' ? 'Mark entered' : 'Dismiss'}
                      </button>
                    ))}
                  </span>
                )}
                {l.proposal && (
                  <span className="block text-[var(--ff-text-primary)] tabular-nums">
                    Proposed: {formatCurrency(l.proposal.amount)} on top of salary. {l.proposal.basis}. Not on the run until you record it under Public holiday work.
                  </span>
                )}
              </p>
            ))}
          </li>
        ))}
      </ul>
      {uncheckedNote}
      {schedule}
      {notice && <p role="status" className="text-sm text-[var(--ff-text-primary)]">{notice}</p>}
      {fullTimeNote}
      {error && <p role="alert" className="text-sm text-red-700 dark:text-red-400">{error}</p>}
    </section>
  );
}
