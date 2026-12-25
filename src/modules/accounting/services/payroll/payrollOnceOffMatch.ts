/**
 * Which once-offs a line without ids (a monthly run of an earlier calculation, or a weekly or fortnightly one before
 * version 26) paid. Pure. Matched on component and amount, and on the hours, days or km where the line kept them. It
 * never ranks rows: where more once-offs could have been paid than the line carries, it says they are not clear, and
 * approval asks the user (payrollOnceOffGate).
 */
import { ONCE_OFF_MARKER_VERSION } from './payrollCalculationVersion';
import type { ComponentBreakdownItem } from './payrollTypesBreakdown';

export interface OnceOffRow {
  id: string; componentId: string; amount: number; from: string; to: string | null;
  createdAt: number; supersededAt: number | null;
  /** Written before supersedes were recorded: a neighbour may have replaced it without a mark. */
  inferred: boolean;
  /** The hours, days or km entered on it, and the overtime multiplier; absent on a plain amount. */
  quantity?: number | null;
  unit?: string | null;
  multiplier?: number | null;
}

/** One once-off's hours, days or km. */
export type Measure = { quantity: number; unit: string } | null;

export interface UnmarkedLine { start: string; end: string; version: number; calculatedAt: number | null; items: ComponentBreakdownItem[] }

export interface LineMatch {
  /** Paid by the line. */
  paid: string[];
  /** One of these may have been paid: the dates of all that could be it travel with each, and how many were paid.
   *  `measures` (in the order of `dates`) only where their hours, days or km differ. */
  unclear: Array<{ id: string; dates: string[]; paid: number; measures?: Measure[] }>;
}

const cents = (amount: number): number => Math.round(amount * 100);

interface Paid { componentId: string; cents: number | null; quantity: number | null; unit: string | null; multiplier: number | null }

/** What the line says it paid as once-offs, counted by what tells them apart; `cents` null where the run costed it. */
function paidAmounts(line: UnmarkedLine): Array<Paid & { count: number }> {
  const entries: Array<Paid & { km: boolean }> = [];
  for (const i of line.items) {
    // Before ONCE_OFF_MARKER_VERSION no item says it is a once-off: the matching row decides.
    if (i.assignmentId || (i.onceOff !== true && line.version >= ONCE_OFF_MARKER_VERSION)) continue;
    const km = i.reimbursiveTravel === true;
    const before = entries[entries.length - 1];
    // One km row makes two items (splitTravelRows): the part above the prescribed rate, with no km, follows the rest.
    if (km && i.quantity == null && before?.km && before.componentId === i.componentId) {
      before.cents = before.cents! + cents(Number(i.amount));
      continue;
    }
    const costed = i.percentOfRfi !== undefined || i.dbMemberCategoryFactor !== undefined;
    entries.push({
      componentId: i.componentId, cents: costed ? null : cents(Number(i.amount)), km,
      quantity: i.quantity ?? null, unit: i.quantityUnit ?? null, multiplier: i.rateMultiplier ?? null,
    });
  }
  const counted = new Map<string, Paid & { count: number }>();
  for (const { km: _km, ...paid } of entries) {
    const key = [paid.componentId, paid.cents, paid.quantity, paid.unit, paid.multiplier].join('|');
    counted.set(key, { ...paid, count: (counted.get(key)?.count ?? 0) + 1 });
  }
  // Exact amounts first: a costed item matches any row of its component.
  return [...counted.values()].sort((a, b) => Number(a.cents === null) - Number(b.cents === null));
}

/** The rows with the item's hours, days or km, where enough of them carry it; else all of them, as for a plain amount. */
function sameMeasure(rows: OnceOffRow[], item: Paid & { count: number }): OnceOffRow[] {
  if (item.quantity === null) return rows;
  const same = rows.filter((r) => r.quantity === item.quantity && r.unit === item.unit && (r.multiplier ?? null) === item.multiplier);
  return same.length >= item.count ? same : rows;
}

/** Whether the line's calculation could have read the row. */
function couldHaveRead(r: OnceOffRow, line: UnmarkedLine): boolean {
  const { start, end, calculatedAt } = line;
  if (r.from > end || (calculatedAt !== null && r.createdAt > calculatedAt)) return false;
  // Cancelled: no run paid it, unless a package had replaced it, as it may have been cancelled since this run.
  if (r.to !== null && r.to < r.from) return r.supersededAt !== null && r.from >= start;
  // Replaced after the calculation: the run read a longer window.
  if (r.supersededAt !== null && calculatedAt !== null && r.supersededAt > calculatedAt) return true;
  return r.to === null || r.to >= end || r.from >= start;
}

/** A row no package had replaced by then: a calculation that could read it did. */
const surelyRead = (r: OnceOffRow, line: UnmarkedLine): boolean => !r.inferred
  && (r.supersededAt === null || (line.calculatedAt !== null && r.supersededAt > line.calculatedAt));

/** `elsewhere`: rows a paid line names by id, which no other line can have paid. */
export function matchUnmarkedLine(line: UnmarkedLine, rows: OnceOffRow[], elsewhere: ReadonlySet<string>): LineMatch {
  const open = rows.filter((r) => !elsewhere.has(r.id) && couldHaveRead(r, line));
  const paid = new Set<string>();
  const unclear: LineMatch['unclear'] = [];
  for (const item of paidAmounts(line)) {
    const could = sameMeasure(open.filter((r) => !paid.has(r.id) && r.componentId === item.componentId
      && (item.cents === null || cents(r.amount) === item.cents)), item);
    if (could.length <= item.count) {
      for (const r of could) paid.add(r.id);
      continue;
    }
    const sure = could.filter((r) => surelyRead(r, line));
    // More sure rows than items: not even those can be told apart.
    const settled = sure.length <= item.count ? sure : [];
    for (const r of settled) paid.add(r.id);
    if (settled.length === item.count) continue;
    const rest = could.filter((r) => !settled.includes(r)).sort((a, b) => a.from.localeCompare(b.from));
    const dates = rest.map((r) => r.from);
    const measures: Measure[] = rest.map((r) => (r.quantity != null && r.unit ? { quantity: r.quantity, unit: r.unit } : null));
    const differ = new Set(measures.map((m) => (m ? `${m.quantity} ${m.unit}` : ''))).size > 1;
    unclear.push(...rest.map((r) => ({ id: r.id, dates, paid: item.count - settled.length, ...(differ ? { measures } : {}) })));
  }
  return { paid: [...paid], unclear };
}
