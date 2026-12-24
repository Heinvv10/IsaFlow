/**
 * What the user is told when a run cannot say which of several equal once-offs it paid, and what cancelling one does.
 * The amounts are equal, so the question is only whether another payment is still owed.
 */

const listed = (parts: string[]): string => `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
const were = (n: number): string => (n === 1 ? 'was' : 'were');

/** `dates`: one per once-off in question (two or more); `paid`: how many of them were paid. */
export function unclearText(who: string, amount: string, dates: string[], paid: number): string {
  if (dates.length === 2 && paid === 1) {
    return `${who} has two once-offs of ${amount} (${listed(dates)}), but only one was paid. If the other is no longer owed, cancel one of them. `
      + 'If it is still owed, cancel one of them and enter it again with a new date.';
  }
  const over = dates.length - paid;
  return `${who} has ${dates.length} once-offs of ${amount} (${listed(dates)}), but only ${paid} ${were(paid)} paid. `
    + `If the others are no longer owed, cancel ${over} of them. If any are still owed, cancel ${over} of them and enter what is still owed again with a new date.`;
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
