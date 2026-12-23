/**
 * The cell arithmetic of a push, pure (#1662). A cell is one employee's quantity of one kind in one pay period. FibreFlow's
 * contributions on a cell, over the latest version of every lock, add up to what it has written there. So for this lock:
 *   expected = others + this lock's previous version   (what the cell must show now, or someone changed it by hand)
 *   target   = others + this push                      (what the cell shows after)
 * and only a cell whose target differs is written. Quantities are hundredths of an hour.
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

export interface CellWrite extends Cell { expected: number; target: number }

export const cellKey = (c: Pick<Cell, 'employeeId' | 'payFrequency' | 'periodStart' | 'kind'>) =>
  `${c.employeeId}|${c.payFrequency}|${c.periodStart}|${c.kind}`;

/**
 * The writes this push needs, per employee, in a fixed order (period, then ordinary before overtime), from the stored
 * contributions (`prior`, latest version of every lock) and what this push contributes (`next`).
 */
export function planWrites(lockId: string, prior: readonly Contribution[], next: ReadonlyMap<string, NewContribution>): Map<string, CellWrite[]> {
  const cells = new Map<string, Cell & { others: number; previous: number; next: number }>();
  const slot = (c: Cell) => {
    const key = cellKey(c);
    let s = cells.get(key);
    if (!s) {
      s = { employeeId: c.employeeId, payFrequency: c.payFrequency, periodStart: c.periodStart, periodEnd: c.periodEnd, kind: c.kind, others: 0, previous: 0, next: 0 };
      cells.set(key, s);
    }
    return s;
  };
  // Only cells this lock touches (before or now) are written; another lock's cells are left as they are.
  for (const c of prior) if (c.lockId === lockId) slot(c).previous += c.quantity;
  for (const c of next.values()) slot(c).next += c.quantity;
  for (const c of prior) {
    const s = cells.get(cellKey(c));
    if (s && c.lockId !== lockId) s.others += c.quantity;
  }
  const out = new Map<string, CellWrite[]>();
  const ordered = [...cells.values()].sort((a, b) => a.employeeId.localeCompare(b.employeeId)
    || a.periodStart.localeCompare(b.periodStart) || a.kind.localeCompare(b.kind));
  for (const s of ordered) {
    const expected = s.others + s.previous;
    const target = s.others + s.next;
    if (expected === target) continue;
    const list = out.get(s.employeeId) ?? [];
    list.push({ employeeId: s.employeeId, payFrequency: s.payFrequency, periodStart: s.periodStart, periodEnd: s.periodEnd, kind: s.kind, expected, target });
    out.set(s.employeeId, list);
  }
  return out;
}

/** The previous version's contributions of one employee, kept (carried) because taking them back was refused. */
export function carriedOf(lockId: string, prior: readonly Contribution[], employeeId: string): NewContribution[] {
  return prior.filter((c) => c.lockId === lockId && c.employeeId === employeeId).map((c) => ({
    employeeId: c.employeeId, payFrequency: c.payFrequency, periodStart: c.periodStart, periodEnd: c.periodEnd,
    runId: c.runId, kind: c.kind, quantity: c.quantity, carried: true,
  }));
}
