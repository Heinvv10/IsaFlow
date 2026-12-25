/**
 * The two buttons on a day held at a month end (#1662, B4): "Add to this run" writes exactly that day, "Dismiss" asks why.
 * A day already added at other hours can only be dismissed: it is never added twice.
 */
import { useState } from 'react';
import { formatCurrency } from '@/utils/formatters';

export type DayAction = 'add' | 'dismiss' | 'restore';

interface Props {
  /** Who and which day, for the buttons' accessible names. */
  label: string;
  addedHours?: number;
  /** Hourly and daily staff: the day, and the rate it is added at, both said on the button. */
  rate?: { day: string; amount: number; unit: 'hour' | 'day' };
  busy: boolean;
  onAct: (action: DayAction, reason?: string) => void;
}

const LINK = 'text-xs text-teal-700 underline disabled:opacity-50 dark:text-teal-300';

export function ExternalHoursDayButtons({ label, addedHours, rate, busy, onAct }: Props) {
  const at = rate ? ` at the current rate of ${formatCurrency(rate.amount)} ${rate.unit === 'day' ? 'a day' : 'an hour'}` : '';
  const [asking, setAsking] = useState(false);
  const [reason, setReason] = useState('');
  return (
    <span className="ml-2 inline-flex flex-wrap items-center gap-3">
      {addedHours !== undefined && (
        <span className="text-[var(--ff-text-primary)]">
          {addedHours.toFixed(2)} hours of this day were already added: correct the difference on the run by hand, then dismiss it.
        </span>
      )}
      {addedHours === undefined && (
        <button type="button" disabled={busy} onClick={() => onAct('add')} aria-label={`Add to this run: ${label}${at}`} className={LINK}>
          Add to this run{rate && `: ${rate.day}`}{at}
        </button>
      )}
      {!asking ? (
        <button type="button" disabled={busy} onClick={() => setAsking(true)} aria-label={`Dismiss: ${label}`} className={LINK}>Dismiss</button>
      ) : (
        <>
          <input type="text" value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)} placeholder="Why?"
            aria-label={`Reason for dismissing: ${label}`}
            className="rounded border border-[var(--ff-border-primary)] bg-[var(--ff-bg-primary)] px-2 py-1 text-xs text-[var(--ff-text-primary)]" />
          <button type="button" disabled={busy || !reason.trim()} onClick={() => onAct('dismiss', reason.trim())} className={LINK}>Confirm dismissal</button>
          <button type="button" onClick={() => { setAsking(false); setReason(''); }} className={LINK}>Cancel</button>
        </>
      )}
    </span>
  );
}
