/**
 * Date handling for the recurring-invoice edit page. Mirrors the server (assertEditDatesConsistent):
 * end < next is only judged when a date actually changed, and endDate is only sent when it changed,
 * so a save never overwrites an end date someone else changed since the page was opened.
 */

export interface EditDates { nextRunDate: string; endDate: string }

// Judged against the loaded values; the server compares against stored ones and is authoritative, so the
// client can refuse a save the server would accept if someone else changed a date meanwhile.
export function endBeforeNextRefused(form: EditDates, loaded: EditDates): boolean {
  const changed = form.endDate !== loaded.endDate || form.nextRunDate !== loaded.nextRunDate;
  return changed && !!form.endDate && form.endDate < form.nextRunDate;
}

/**
 * Only changed dates are sent (cleared endDate -> null). An absent key means "keep" on the server, so a save
 * never writes back a date a scheduled run or another user moved since the page loaded.
 */
export function datePayload(form: EditDates, loaded: EditDates): { nextRunDate?: string; endDate?: string | null } {
  return {
    ...(form.nextRunDate !== loaded.nextRunDate ? { nextRunDate: form.nextRunDate } : {}),
    ...(form.endDate !== loaded.endDate ? { endDate: form.endDate || null } : {}),
  };
}
