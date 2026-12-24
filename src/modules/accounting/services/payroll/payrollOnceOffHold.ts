/**
 * Which runs HOLD a once-off, read from what each run stored on the employee's line. A weekly or fortnightly run stores
 * the assignment's id on each once-off item (calculation version 24). A line without ids (a monthly run, or an earlier
 * calculation) holds a row that existed when it was calculated, is dated in the run's months, and matches an item by
 * component and amount: one row for each item, the rows that calculation would have read first.
 */
import { sql, type DbRow, type TxSql } from '@/lib/neon';
import { fmtDate } from '@/lib/fmtDate';
import { ONCE_OFF_MARKER_VERSION } from './payrollCalculationVersion';
import { payrollJournalInForce } from './payrollJournalChain';
import { windowReachesRun } from './payrollOnceOffOwner';
import type { ComponentBreakdownItem } from './payrollTypesBreakdown';

export interface RunDays { start: string; end: string }

export interface OnceOffHolder extends RunDays {
  monthly: boolean;
  /** Approved or paid, and its journal (if it posted one) is not reversed. */
  final: boolean;
  /** A journal it posted is in force, whatever its status (a reopened run whose journal stands). */
  posted: boolean;
  /** Calculated and never approved. A reopened run is neither this nor final. */
  draft: boolean;
  /** The last day of the run's payroll month: a draft holds nothing dated after it. */
  monthEnd: string;
}

/** A paid or approved run, or one whose posted journal still stands: what it paid stays its own. */
export const holdsAsPaid = (h: OnceOffHolder): boolean => h.final || h.posted;

interface Line { holder: OnceOffHolder; version: number; calculatedAt: number | null; items: ComponentBreakdownItem[] }
interface Row { id: string; componentId: string; amount: number; from: string; to: string | null; createdAt: number; supersededAt: number | null }

/**
 * The employee's lines on regular runs that carry a once-off item, other than the run of the days `self` reads for.
 * Only runs ending on or after `since` (the earliest date asked about): an earlier run cannot hold a later once-off.
 * `self` null is a monthly reading: weekly and fortnightly runs only, as a monthly once-off is read by its month.
 */
async function onceOffLines(db: TxSql, companyId: string, employeeId: string, self: RunDays | null, periodRunsOnly: boolean, since: string): Promise<Line[]> {
  const rows = (await db`
    SELECT h.status, h.pay_frequency, h.journal_entry_id, h.reopened_at, h.calculated_at, h.calculation_version, l.component_breakdown,
           to_char(COALESCE(h.period_start, make_date(h.period_year, h.period_month, 1)), 'YYYY-MM-DD') AS start,
           to_char(COALESCE(h.period_end, (make_date(h.period_year, h.period_month, 1) + INTERVAL '1 month - 1 day')::date), 'YYYY-MM-DD') AS stop,
           to_char((make_date(h.period_year, h.period_month, 1) + INTERVAL '1 month - 1 day')::date, 'YYYY-MM-DD') AS month_end
      FROM payroll_run_lines l
      JOIN payroll_run_headers h ON h.id = l.run_id AND h.company_id = ${companyId}::uuid
     WHERE l.employee_id = ${employeeId}::uuid AND h.run_kind = 'regular' AND h.status <> 'cancelled'
       AND (${periodRunsOnly}::boolean = FALSE OR h.pay_frequency <> 'monthly')
       AND COALESCE(h.period_end, (make_date(h.period_year, h.period_month, 1) + INTERVAL '1 month - 1 day')::date) >= ${since}::date
       AND (COALESCE(h.calculation_version, 0) < ${ONCE_OFF_MARKER_VERSION}
            OR jsonb_path_exists(l.component_breakdown, '$[*] ? (@.onceOff == true)'))
  `) as DbRow[];
  const lines: Line[] = [];
  for (const r of rows) {
    const holder = { start: String(r.start), end: String(r.stop), monthly: r.pay_frequency === 'monthly', monthEnd: String(r.month_end) };
    if (!holder.monthly && self && holder.start === self.start && holder.end === self.end) continue;
    const approved = r.status === 'approved' || r.status === 'paid';
    const posted = r.journal_entry_id != null && await payrollJournalInForce(companyId, String(r.journal_entry_id), db);
    lines.push({
      holder: {
        ...holder, posted,
        final: approved && (r.journal_entry_id == null || posted),
        draft: !approved && r.reopened_at == null && r.journal_entry_id == null,
      },
      version: Number(r.calculation_version ?? 0),
      calculatedAt: r.calculated_at == null ? null : new Date(r.calculated_at as string | Date).getTime(),
      items: Array.isArray(r.component_breakdown) ? (r.component_breakdown as Line['items']) : [],
    });
  }
  return lines;
}

export async function onceOffRows(db: TxSql, companyId: string, employeeId: string): Promise<Row[]> {
  const rows = (await db`
    SELECT pec.id, pec.component_id, pec.amount, pec.effective_from, pec.effective_to, pec.created_at, pec.superseded_at
      FROM payroll_employee_components pec
      JOIN payroll_employees e ON e.id = pec.employee_id AND e.company_id = ${companyId}::uuid
     WHERE pec.employee_id = ${employeeId}::uuid AND pec.is_recurring = FALSE
     ORDER BY pec.effective_from, pec.id
  `) as DbRow[];
  return rows.map((r) => ({
    id: String(r.id), componentId: String(r.component_id), amount: Number(r.amount), from: fmtDate(r.effective_from),
    to: r.effective_to ? fmtDate(r.effective_to) : null, createdAt: new Date(r.created_at as string | Date).getTime(),
    supersededAt: r.superseded_at == null ? null : new Date(r.superseded_at as string | Date).getTime(),
  }));
}

/** What a line without ids says it paid as once-offs: one entry a row, `cents` null where the run costed the amount. */
function unmarkedItems(line: Line): Array<{ componentId: string; cents: number | null; km: boolean }> {
  const out: Array<{ componentId: string; cents: number | null; km: boolean }> = [];
  for (const i of line.items) {
    // Before ONCE_OFF_MARKER_VERSION no item says it is a once-off: the matching row decides.
    if (i.assignmentId || (i.onceOff !== true && line.version >= ONCE_OFF_MARKER_VERSION)) continue;
    const km = i.reimbursiveTravel === true;
    const before = out[out.length - 1];
    // One km row makes two items (splitTravelRows): the part above the prescribed rate, with no km, follows the rest.
    if (km && i.quantity == null && before?.km && before.componentId === i.componentId) {
      before.cents = before.cents! + Math.round(Number(i.amount) * 100);
      continue;
    }
    const costed = i.percentOfRfi !== undefined || i.dbMemberCategoryFactor !== undefined;
    out.push({ componentId: i.componentId, cents: costed ? null : Math.round(Number(i.amount) * 100), km });
  }
  return out;
}

/** The rows a line without ids holds: for each of its once-off entries, one matching row not already taken. */
function rowsOfUnmarkedLine(line: Line, rows: Row[]): string[] {
  const { start, end } = line.holder;
  const monthStart = `${start.slice(0, 7)}-01`;
  const monthEnd = `${end.slice(0, 7)}-31`;
  // A row a package had replaced by then comes last: that calculation read it only beside a recurring successor.
  const replaced = (r: Row) => Number(r.supersededAt !== null && (line.calculatedAt === null || r.supersededAt <= line.calculatedAt));
  // Then what it read first: the rows covering the run's last day or starting in its days.
  const reaches = (r: Row) => (windowReachesRun(r, start, end) ? 1 + Number(r.to === null || r.to >= end || r.from >= start) : 0);
  const open = rows
    .filter((r) => (line.calculatedAt === null || r.createdAt <= line.calculatedAt)
      && (r.to === null || (r.to >= r.from && r.to >= monthStart)) && r.from <= monthEnd)
    .sort((a, b) => replaced(a) - replaced(b) || reaches(b) - reaches(a));
  const taken = new Set<string>();
  for (const item of unmarkedItems(line).sort((a, b) => Number(a.cents === null) - Number(b.cents === null))) {
    const row = open.find((r) => !taken.has(r.id) && r.componentId === item.componentId
      && (item.cents === null || Math.round(r.amount * 100) === item.cents));
    if (row) taken.add(row.id);
  }
  return [...taken];
}

/**
 * Assignment id -> the runs that have it on the employee's line, for the ids asked. `self`: the days of the weekly or
 * fortnightly run being read, left out. A draft of an earlier payroll month than the row's date is not one of them.
 */
export async function onceOffHolders(
  companyId: string, employeeId: string, self: RunDays | null, ids: string[], db: TxSql = sql, periodRunsOnly = false,
): Promise<Map<string, OnceOffHolder[]>> {
  const out = new Map<string, OnceOffHolder[]>();
  if (ids.length === 0) return out;
  const rows = await onceOffRows(db, companyId, employeeId);
  const asked = new Map(rows.filter((r) => ids.includes(r.id)).map((r) => [r.id, r.from]));
  const since = [...asked.values()].sort()[0];
  if (since === undefined) return out;
  for (const line of await onceOffLines(db, companyId, employeeId, self, periodRunsOnly, since)) {
    const marked = line.items.flatMap((i) => (i.assignmentId ? [i.assignmentId] : []));
    for (const id of new Set([...marked, ...rowsOfUnmarkedLine(line, rows)])) {
      const from = asked.get(id);
      if (from !== undefined && !(line.holder.draft && from > line.holder.monthEnd)) out.set(id, [...(out.get(id) ?? []), line.holder]);
    }
  }
  return out;
}

/**
 * Of these assignments, those a run must not read. A weekly or fortnightly run (`self`, its days): one another run paid,
 * or an earlier draft has. A monthly run (`self` null): one a weekly or fortnightly run paid.
 */
export async function onceOffsHeldFromRun(
  companyId: string, employeeId: string, self: RunDays | null, ids: string[], db: TxSql = sql,
): Promise<Set<string>> {
  const holders = await onceOffHolders(companyId, employeeId, self, ids, db, self === null);
  return new Set(ids.filter((id) => holders.get(id)?.some((h) => holdsAsPaid(h) || (self !== null && h.draft && h.end < self.end))));
}
