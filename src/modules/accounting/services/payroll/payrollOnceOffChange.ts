/**
 * Changing a once-off a run has paid (Edit dates, End, a pay package cutting it): weekly and fortnightly runs are read
 * from what they stored (payrollOnceOffHold), monthly ones by the calendar month, as any assignment.
 */
import type { TxSql } from '@/lib/neon';
import { assignmentReadInPeriod, paidPeriodChanged, type AssignmentWindow, type PaidPeriod } from './payrollComponentPaidMonths';
import { holdsAsPaid, onceOffHolders, type OnceOffHolder } from './payrollOnceOffHold';
import { windowReachesRun } from './payrollOnceOffOwner';

/** The weekly and fortnightly runs that paid each of these once-offs. */
export async function periodRunsHolding(
  companyId: string, employeeId: string, ids: string[], tx: TxSql,
): Promise<Map<string, OnceOffHolder[]>> {
  const holders = await onceOffHolders(companyId, employeeId, null, ids, tx, true);
  return new Map([...holders].map(([id, all]) => [id, all.filter(holdsAsPaid)]));
}

/** `w` with the runs that hold it, so a weekly or fortnightly run is judged on what it paid. */
export const heldWindow = (w: AssignmentWindow, holding: OnceOffHolder[] = []): AssignmentWindow => (
  w.recurring ? w : { ...w, heldIn: holding.map((h) => `${h.start}|${h.end}`) }
);

/**
 * The paid period whose payment this change would alter, or null (paidPeriodChanged). A once-off must also keep
 * overlapping every weekly and fortnightly run that paid it.
 */
export function paidChange(
  paid: PaidPeriod[], before: AssignmentWindow, after: AssignmentWindow, holding: OnceOffHolder[] = [],
): PaidPeriod | null {
  const was = heldWindow(before, holding);
  const changed = paidPeriodChanged(paid, was, heldWindow(after, holding));
  if (changed || was.recurring || holding.every((h) => windowReachesRun(after, h.start, h.end))) return changed;
  return paid.find((p) => assignmentReadInPeriod(was, p)) ?? null;
}
