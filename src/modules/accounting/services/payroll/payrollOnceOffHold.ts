/**
 * Which runs HOLD a once-off, read from what each run stored on the employee's line. A run stores the assignment's id on
 * each once-off item (calculation version 24). A line without ids (an earlier calculation) is matched by component and
 * amount (payrollOnceOffMatch), which says so where it cannot tell which once-off was paid.
 */
import { sql, type DbRow, type TxSql } from '@/lib/neon';
import { fmtDate } from '@/lib/fmtDate';
import { ONCE_OFF_MARKER_VERSION } from './payrollCalculationVersion';
import { payrollJournalInForce } from './payrollJournalChain';
import { matchUnmarkedLine, type Measure, type OnceOffRow, type UnmarkedLine } from './payrollOnceOffMatch';
import { readableOn, RUNS_TO_COME } from './payrollCancelledOnceOff';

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
  /** The run's line does not say which of several once-offs it paid: their dates, and how many of them it paid. Held all the
   *  same, never counted as paid. */
  unclear?: { dates: string[]; paid: number; measures?: Measure[] };
}

/** A paid or approved run, or one whose posted journal still stands: what it paid stays its own. */
export const holdsAsPaid = (h: OnceOffHolder): boolean => (h.final || h.posted) && !h.unclear;

interface Line extends UnmarkedLine { holder: OnceOffHolder }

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
      start: holder.start, end: holder.end,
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

export async function onceOffRows(db: TxSql, companyId: string, employeeId: string): Promise<Array<OnceOffRow & { cancelledAfter: string | null }>> {
  const rows = (await db`
    SELECT pec.id, pec.component_id, pec.amount, pec.effective_from, pec.effective_to, pec.created_at, pec.superseded_at,
           pec.supersede_inferred, pec.cancelled_after, pec.quantity, pec.quantity_unit, pec.rate_multiplier
      FROM payroll_employee_components pec
      JOIN payroll_employees e ON e.id = pec.employee_id AND e.company_id = ${companyId}::uuid
     WHERE pec.employee_id = ${employeeId}::uuid AND pec.is_recurring = FALSE
     ORDER BY pec.effective_from, pec.id
  `) as DbRow[];
  return rows.map((r) => ({
    id: String(r.id), componentId: String(r.component_id), amount: Number(r.amount), from: fmtDate(r.effective_from),
    to: r.effective_to ? fmtDate(r.effective_to) : null, createdAt: new Date(r.created_at as string | Date).getTime(),
    supersededAt: r.superseded_at == null ? null : new Date(r.superseded_at as string | Date).getTime(),
    quantity: r.quantity == null ? null : Number(r.quantity), unit: (r.quantity_unit as string | null) ?? null,
    multiplier: r.rate_multiplier == null ? null : Number(r.rate_multiplier),
    inferred: r.supersede_inferred === true, cancelledAfter: r.cancelled_after == null ? null : fmtDate(r.cancelled_after),
  }));
}

/**
 * Assignment id -> the runs that have it on the employee's line, for the ids asked. `self`: the days of the weekly or
 * fortnightly run being read, left out. A draft of an earlier payroll month than the row's date is not one of them.
 * `asAt`: the read date asked for. A row cancelled before it is no candidate for a line that does not name its rows,
 * so what that line paid falls to the others.
 */
export async function onceOffHolders(
  companyId: string, employeeId: string, self: RunDays | null, ids: string[], db: TxSql = sql, periodRunsOnly = false,
  asAt: string = self?.end ?? RUNS_TO_COME,
): Promise<Map<string, OnceOffHolder[]>> {
  const out = new Map<string, OnceOffHolder[]>();
  if (ids.length === 0) return out;
  const rows = await onceOffRows(db, companyId, employeeId);
  const asked = new Map(rows.filter((r) => ids.includes(r.id)).map((r) => [r.id, r.from]));
  const since = [...asked.values()].sort()[0];
  if (since === undefined) return out;
  const lines = await onceOffLines(db, companyId, employeeId, self, periodRunsOnly, since);
  const named = (line: Line) => line.items.flatMap((i) => (i.assignmentId ? [i.assignmentId] : []));
  const paidElsewhere = new Set(lines.filter((l) => holdsAsPaid(l.holder)).flatMap(named));
  const candidates = rows.filter((r) => readableOn(r.cancelledAfter, asAt));
  for (const line of lines) {
    const match = matchUnmarkedLine(line, candidates, paidElsewhere);
    const held = new Map<string, OnceOffHolder>([...named(line), ...match.paid].map((id) => [id, line.holder]));
    for (const { id, ...unclear } of match.unclear) held.set(id, { ...line.holder, unclear });
    for (const [id, holder] of held) {
      const from = asked.get(id);
      if (from !== undefined && !(holder.draft && from > holder.monthEnd)) out.set(id, [...(out.get(id) ?? []), holder]);
    }
  }
  return out;
}

/**
 * Of these assignments, those a run must not read. A weekly or fortnightly run (`self`, its days): one another run paid,
 * or an earlier draft has. A monthly run (`self` null): one a weekly or fortnightly run paid.
 */
export async function onceOffsHeldFromRun(
  companyId: string, employeeId: string, self: RunDays | null, ids: string[], db: TxSql = sql, asAt?: string,
): Promise<Set<string>> {
  const holders = await onceOffHolders(companyId, employeeId, self, ids, db, self === null, asAt);
  return new Set(ids.filter((id) => holders.get(id)?.some((h) => h.final || h.posted || (self !== null && h.draft && h.end < self.end))));
}
