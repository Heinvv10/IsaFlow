/**
 * The draft run's banner of FibreFlow hours that were held (#1662, plan ruling 6; GET /api/payroll/runs/[id]/external-hours):
 * each worker by name and payroll code, with why none of their hours were sent or which lines were not, so payroll enters
 * them by hand or fixes the cause and FibreFlow locks the week again. It also says how many written lines assumed the company
 * schedule for shift or flexible staff, and names the permanent staff taken as full-time for want of weekly hours, so payroll
 * checks them, and the workers linked again with no ID check. A day held at a month end is added to the run or dismissed on
 * its line, and the dismissed ones stay listed with an undo. Nothing renders when there is none of these. `onAdded` tells the
 * page the run changed; `onMarks` tells
 * the page which of the run's employees are taken as full-time or not ID-checked, so the grid marks their rows.
 */
import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { apiErrorMessage, apiJson } from '@/lib/apiFetch';
import { formatDisplayDate } from '@/utils/dateFormat';
import { ExternalHoursDayButtons, type DayAction } from './ExternalHoursDayButtons';
import { ExternalHoursLinkAgain } from './ExternalHoursLinkAgain';
import { formatCurrency } from '@/utils/formatters';

interface HeldWorker {
  workerRef: string;
  workerName: string;
  payrollCode: string | null;
  reason: string | null;
  lines: { workDate: string; hourType: string; hours: number; reason: string; monthEnd?: true; addedHours?: number; currentRate?: { amount: number; unit: 'hour' | 'day' }; proposal?: { amount: number; basis: string } }[];
  employeeId: string | null;
  lockId: string;
  version: number;
  periodStart: string;
  periodEnd: string;
  link?: 'missing' | 'relinked' | null;
}

/** A held day as shown: what a button sends, so the server refuses it if FibreFlow has sent the week again since. */
interface ShownDay { lockId: string; version: number; employeeId: string | null; workDate: string; hourType: string; hours: number }

interface DismissedDay extends ShownDay { workerName: string; reason: string }

interface FullTimeAssumed { workerRef: string; workerName: string; payrollCode: string | null; employeeId: string | null; lines: number }

interface Unchecked { workerRef: string; workerName: string; employeeId: string; employeeNumber: string }

/** The employees of one run treated as full-time for want of weekly hours, and those linked with no ID check. */
export interface RunRowMarks { runId: string; fullTime: ReadonlySet<string>; idNotChecked: ReadonlySet<string> }

const TYPE_LABEL: Record<string, string> = {
  ordinary: 'ordinary time', overtime: 'overtime', sunday: 'Sunday work', public_holiday: 'public holiday work',
  public_holiday_off: 'public holiday not worked',
  leave: 'leave', sick: 'sick leave', unpaid: 'unpaid time',
};

export function ExternalHoursBanner({ runId, onMarks, onAdded }: { runId: string; onMarks?: (found: RunRowMarks) => void; onAdded?: () => void }) {
  const [held, setHeld] = useState<HeldWorker[]>([]);
  const [error, setError] = useState('');
  const [assumed, setAssumed] = useState({ workers: 0, lines: 0 });
  const [notice, setNotice] = useState('');
  const [fullTime, setFullTime] = useState<FullTimeAssumed[]>([]);
  const [unchecked, setUnchecked] = useState<Unchecked[]>([]);
  const [dismissed, setDismissed] = useState<DismissedDay[]>([]);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const data = (await apiJson(`/api/payroll/runs/${runId}/external-hours`, undefined, 'Could not load the FibreFlow hours held back')) as
        { held?: HeldWorker[]; dismissed?: DismissedDay[]; onCompanySchedule?: { workers: number; lines: number }; assumedFullTime?: FullTimeAssumed[]; idNotChecked?: Unchecked[] };
      setHeld(Array.isArray(data?.held) ? data.held : []);
      setDismissed(Array.isArray(data?.dismissed) ? data.dismissed : []);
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

  const act = async (day: ShownDay, action: DayAction, reason?: string) => {
    setBusy(true);
    try {
      const { lockId, version, employeeId, workDate, hourType, hours } = day;
      await apiJson(`/api/payroll/runs/${runId}/external-hours`, {
        method: 'POST',
        body: JSON.stringify({ day: { lockId, version, employeeId, workDate, hourType, hours, action, ...(reason ? { reason } : {}) } }),
      }, 'Could not record that');
      await load();
      if (action === 'add') onAdded?.();
    } catch (err) {
      setError(apiErrorMessage(err, 'Could not record that'));
    } finally {
      setBusy(false);
    }
  };

  const dismissedNote = dismissed.length > 0 && (
    <ul aria-label="Dismissed FibreFlow days" className="space-y-1 text-sm text-[var(--ff-text-secondary)]">
      {dismissed.map((d) => (
        <li key={`${d.lockId}|${d.employeeId}|${d.workDate}|${d.hourType}`}>
          Dismissed: {d.workerName}, {formatDisplayDate(d.workDate)}, {d.hours.toFixed(2)} hours of {TYPE_LABEL[d.hourType] ?? d.hourType}. {d.reason}
          <button type="button" disabled={busy} onClick={() => void act(d, 'restore')}
            aria-label={`Undo dismissal: ${d.workerName}, ${formatDisplayDate(d.workDate)}`}
            className="ml-2 text-xs text-teal-700 underline disabled:opacity-50 dark:text-teal-300">Undo</button>
        </li>
      ))}
    </ul>
  );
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
    const errorNote = error && <p role="alert" className="text-sm text-red-700 dark:text-red-400">{error}</p>;
    if (!schedule && !fullTimeNote && !uncheckedNote && !dismissedNote) return errorNote || null;
    return (
      <section aria-label="FibreFlow hours to check" className="rounded-lg border border-amber-500/40 bg-amber-500/5 p-4 space-y-2">
        {uncheckedNote}{schedule}{fullTimeNote}{dismissedNote}{errorNote}
      </section>
    );
  }
  return (
    <section aria-label="FibreFlow hours held back" className="rounded-lg border border-amber-500/40 bg-amber-500/5 p-4 space-y-3">
      <h2 className="flex items-center gap-2 text-sm font-semibold text-[var(--ff-text-primary)]">
        <AlertTriangle className="h-4 w-4 text-amber-600 dark:text-amber-400" aria-hidden="true" />
        FibreFlow hours held back for {held.length === 1 ? '1 worker' : `${held.length} workers`}
      </h2>
      <p className="text-sm text-[var(--ff-text-secondary)]">
        These locked hours are not on the run. Enter them yourself, or fix the reason and lock the week in FibreFlow again.
        A day held at a month end is added or dismissed on its own line.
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
                  <ExternalHoursDayButtons label={`${w.workerName}, ${formatDisplayDate(l.workDate)}`} addedHours={l.addedHours} rate={l.currentRate && { ...l.currentRate, day: formatDisplayDate(l.workDate) }} busy={busy}
                    onAct={(action, reason) => void act({ ...w, workDate: l.workDate, hourType: l.hourType, hours: l.hours }, action, reason)} />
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
      {dismissedNote}
      {uncheckedNote}
      {schedule}
      {notice && <p role="status" className="text-sm text-[var(--ff-text-primary)]">{notice}</p>}
      {fullTimeNote}
      {error && <p role="alert" className="text-sm text-red-700 dark:text-red-400">{error}</p>}
    </section>
  );
}
