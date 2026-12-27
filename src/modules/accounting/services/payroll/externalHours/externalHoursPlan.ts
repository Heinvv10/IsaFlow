/**
 * The cell arithmetic of a push, pure (#1662). A cell is one employee's quantity of one kind in one pay period. FibreFlow's
 * contributions on a cell, over the latest version of every lock, add up to what it has written there. So for this lock:
 *   expected = others + this lock's previous version   (what the cell must show now, or someone changed it by hand)
 *   target   = others + this push                      (what the cell shows after)
 * and only a cell whose target differs is written. Quantities are hundredths of an hour. An overtime cell this lock still holds
 * at the same total is listed too (expected = target): its split may no longer fit a salary that changed since.
 */
import type { ContributionKind } from './externalHoursTypes';
import type { Contribution, NewContribution } from './externalHoursStore';

export interface Cell {
  employeeId: string;
  payFrequency: string;
  periodStart: string;
  periodEnd: string;
  kind: ContributionKind;
}

/** `days`: the target's overtime hours by date, over every lock. */
export interface CellWrite extends Cell { expected: number; target: number; days: Record<string, number> }

const addDays = (into: Record<string, number>, days: Record<string, number>) => {
  for (const [date, hundredths] of Object.entries(days)) into[date] = (into[date] ?? 0) + hundredths;
};

export const cellKey = (c: Pick<Cell, 'employeeId' | 'payFrequency' | 'periodStart' | 'kind'>) =>
  `${c.employeeId}|${c.payFrequency}|${c.periodStart}|${c.kind}`;

/**
 * The writes this push needs, per employee, in a fixed order (period, then ordinary before overtime), from the stored
 * contributions (`prior`, latest version of every lock) and what this push contributes (`next`).
 */
export function planWrites(lockId: string, prior: readonly Contribution[], next: ReadonlyMap<string, NewContribution>): Map<string, CellWrite[]> {
  const cells = new Map<string, Cell & { others: number; previous: number; next: number; days: Record<string, number> }>();
  const slot = (c: Cell) => {
    const key = cellKey(c);
    let s = cells.get(key);
    if (!s) {
      s = { employeeId: c.employeeId, payFrequency: c.payFrequency, periodStart: c.periodStart, periodEnd: c.periodEnd, kind: c.kind, others: 0, previous: 0, next: 0, days: {} };
      cells.set(key, s);
    }
    return s;
  };
  // Only cells this lock touches (before or now) are written; another lock's cells are left as they are.
  for (const c of prior) if (c.lockId === lockId) slot(c).previous += c.quantity;
  for (const c of next.values()) {
    const s = slot(c);
    s.next += c.quantity;
    addDays(s.days, c.days);
  }
  for (const c of prior) {
    const s = cells.get(cellKey(c));
    if (s && c.lockId !== lockId) {
      s.others += c.quantity;
      addDays(s.days, c.days);
    }
  }
  const out = new Map<string, CellWrite[]>();
  const ordered = [...cells.values()].sort((a, b) => a.employeeId.localeCompare(b.employeeId)
    || a.periodStart.localeCompare(b.periodStart) || a.kind.localeCompare(b.kind));
  for (const s of ordered) {
    const expected = s.others + s.previous;
    const target = s.others + s.next;
    if (expected === target && !(target > 0 && s.next > 0 && s.kind.startsWith('overtime'))) continue;
    const list = out.get(s.employeeId) ?? [];
    list.push({ employeeId: s.employeeId, payFrequency: s.payFrequency, periodStart: s.periodStart, periodEnd: s.periodEnd, kind: s.kind, expected, target, days: s.days });
    out.set(s.employeeId, list);
  }
  return out;
}

/** The previous version's contributions of one employee, kept (carried) because taking them back was refused. */
export function carriedOf(lockId: string, prior: readonly Contribution[], employeeId: string): NewContribution[] {
  return prior.filter((c) => c.lockId === lockId && c.employeeId === employeeId).map((c) => ({
    employeeId: c.employeeId, payFrequency: c.payFrequency, periodStart: c.periodStart, periodEnd: c.periodEnd,
    runId: c.runId, kind: c.kind, quantity: c.quantity, days: c.days, carried: true,
  }));
}
