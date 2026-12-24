/**
 * What the user is told when a run cannot say which of several equal once-offs it paid, and what cancelling one does.
 * The amounts are equal, so the question is whether another payment is still owed, and for entries of hours, days or km
 * that differ, which one.
 */
import type { Measure } from './payrollOnceOffMatch';

const listed = (parts: string[]): string => `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
const were = (n: number): string => (n === 1 ? 'was' : 'were');

/** "120 km at 4.76", "1 hour at 150.00". */
function measured(m: Measure, amount: number): string {
  if (!m) return 'an amount only';
  const unit = m.unit === 'km' || m.quantity === 1 ? m.unit : `${m.unit}s`;
  return m.quantity > 0 ? `${m.quantity} ${unit} at ${(amount / m.quantity).toFixed(2)}` : `${m.quantity} ${unit}`;
}

/**
 * `dates`: one per once-off in question (two or more); `paid`: how many of them were paid. `entries`: where their hours,
 * days or km differ, those of each in the order of `dates`, with the amount they share.
 */
export function unclearText(who: string, amount: string, dates: string[], paid: number, entries?: { measures: Measure[]; value: number }): string {
  const rows = entries ? dates.map((date, i) => `${date} for ${measured(entries.measures[i]!, entries.value)}`) : dates;
  const again = entries ? ', with the right quantity and rate' : '';
  const count = dates.length === 2 ? 'two' : String(dates.length);
  const head = `${who} has ${count} once-offs of ${amount} (${listed(rows)}), but only ${paid === 1 && dates.length === 2 ? 'one' : paid} ${were(paid)} paid. `;
  const over = dates.length - paid;
  if (over === 1) {
    return `${head}If the other is no longer owed, cancel one of them. If it is still owed, cancel one of them and enter it again with a new date${again}.`;
  }
  return `${head}If the others are no longer owed, cancel ${over} of them. `
    + `If any are still owed, cancel ${over} of them and enter what is still owed again with a new date${again}.`;
}

/** Said before one of them is cancelled. `left`: how many stay after it. */
export function cancelConsequence(amount: string, left: number, paid: number): string {
  if (left > paid) {
    return `After this, ${left} once-offs of ${amount} are left and ${paid} ${were(paid)} paid: cancel ${left - paid} more. `
      + 'Nothing more is paid unless you enter it again.';
  }
  const counted = paid === 1 ? `one payment of ${amount} counts for the remaining once-off` : `${paid} payments of ${amount} count for the remaining once-offs`;
  return `After this, ${counted}. Nothing more is paid unless you enter it again.`;
}
