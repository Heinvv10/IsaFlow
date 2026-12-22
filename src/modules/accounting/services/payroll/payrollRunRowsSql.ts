/**
 * Which assigned component rows a run reads: ONE definition, shared by the run's two readers (payrollComponentService:
 * getEmployeeComponents, the last-day reader, and recurringEarningsEndedInPeriod, W29's ended rows) and by the
 * pay-frequency guard (payrollFrequencyGuard.unsupportedTerms), which must refuse exactly the rows a weekly or
 * fortnightly run would pay (wave 7 FW2, review round 1). SQL fragments over the aliases `pec` (payroll_employee_components),
 * `pc` (its component) and `pe` (its employee); the caller scopes the company. Dates are inlined once checked.
 */
import { LEAVER_ROW_HAS_SUCCESSOR_SQL, onceOffSuccessorApportionedSql } from './payrollLeaverSuccessor';

const day = (iso: string): string => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) throw new Error('payrollRunRowsSql: dates must be YYYY-MM-DD');
  return `'${iso}'::date`;
};

/** An active component, and a row that was not cancelled (it ends before it starts). */
const LIVE_ROW_SQL = 'pc.is_active = TRUE AND (pec.effective_to IS NULL OR pec.effective_to >= pec.effective_from)';

/** The rows the last-day reader returns on `asOf` for a run starting on `periodStart` (getEmployeeComponents says why each). */
export function lastDayRowSql(periodStart: string, asOf: string): string {
  // A replaced once-off is read only when its successor is apportioned in this run (#1901 R8).
  const replacedApportioned = onceOffSuccessorApportionedSql(periodStart, asOf);
  return `(
      ${LIVE_ROW_SQL}
      AND pec.effective_from <= ${day(asOf)}
      AND (
        pec.effective_to IS NULL OR pec.effective_to >= ${day(asOf)}
        -- A leaver's recurring row ending on their end date INSIDE the band (the 27th to the month end) pays the whole
        -- last month, as before this release (Hein 2026-11-02), unless a live row of the same component replaces it
        -- from the next day: a recurring one, or any one when a package cut this row (superseded_at: the package's
        -- once-off is the replacement), or any one when both rows are pre-953 (the old neighbour rule; payPackageSupersede
        -- sets superseded_at here when it removes that successor). A hand-entered once-off after 953, a cancelled
        -- replacement or another component does not.
        -- A row this skips is flagged as ending by the pro-rata guard, which asks this reader what it paid.
        OR (
          pec.is_recurring AND pec.effective_to = pe.end_date
          AND pec.effective_to >= (date_trunc('month', ${day(asOf)}) + INTERVAL '26 days')::date
          -- One predicate with the ended-rows reader (payrollLeaverSuccessor; review #1901 round 3).
          AND NOT ${LEAVER_ROW_HAS_SUCCESSOR_SQL}
        )
        OR (
          pec.is_recurring = FALSE
          AND pec.effective_from >= ${day(periodStart)}
          -- A once-off a recurring successor replaces is still read when that successor is apportioned (it pays only its share
          -- of the month; review #1901 R6-M2).
          AND (pec.superseded_at IS NULL OR ${replacedApportioned})
          AND NOT (pec.supersede_inferred AND NOT ${replacedApportioned} AND EXISTS (
            SELECT 1 FROM payroll_employee_components nxt
            WHERE nxt.id <> pec.id
              AND nxt.employee_id = pec.employee_id
              AND nxt.component_id = pec.component_id
              AND nxt.supersede_inferred
              AND nxt.effective_from = pec.effective_to + 1
              AND (nxt.effective_to IS NULL OR nxt.effective_to >= nxt.effective_from)
          ))
        )
      )
    )`;
}

/** The rows the ended-rows reader returns for the run [periodStart, asOf] (recurringEarningsEndedInPeriod says why each). */
export function endedRowSql(periodStart: string, asOf: string, leaverRowAnyDay: boolean): string {
  return `(
      ${LIVE_ROW_SQL}
      AND pec.is_recurring = TRUE
      AND pc.component_type = 'earning'
      AND pec.quantity IS NULL AND pec.percent_of_rfi IS NULL AND pec.db_member_category_factor IS NULL
      AND pec.effective_to >= ${day(periodStart)}
      AND pec.effective_to < ${day(asOf)}
      -- A row ending AFTER the employee's last day (still inside the period) is read too and apportioned to the last day, as the
      -- same row left open-ended is by the last-day reader (review #1901 R5: it paid R0). A row starting after the last day is dropped
      -- by apportionRecurringRows and flagged by the guard.
      -- Ending before the employee started is outside employment (review #1901 M7): never read, never printed as 0 days.
      AND pec.effective_to >= pe.start_date
      -- A leaver's own row: never on a monthly run (option B, see the reader); on a weekly or fortnightly one unless it is
      -- replaced the next day, exactly as the last-day reader decides (payrollLeaverSuccessor).
      AND NOT (pe.end_date IS NOT NULL AND pec.effective_to = pe.end_date
               AND (NOT ${leaverRowAnyDay} OR ${LEAVER_ROW_HAS_SUCCESSOR_SQL}))
    )`;
}

/** Every row a weekly or fortnightly run for [periodStart, readDate] reads (readRunComponents: both readers). */
export const weeklyRunRowSql = (periodStart: string, readDate: string): string =>
  `(${lastDayRowSql(periodStart, readDate)} OR ${endedRowSql(periodStart, readDate, true)})`;

/**
 * Every row some run starting on or after `from` can read (a move to weekly pay, whose runs do not exist yet): the last-day
 * reader takes a live row, a once-off a package cut included, on any read date inside its window.
 */
export const anyRunRowSql = (from: string): string =>
  `(${LIVE_ROW_SQL} AND (pec.effective_to IS NULL OR pec.effective_to >= ${day(from)}))`;
