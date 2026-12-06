/**
 * ONE predicate for "a leaver's own recurring row (alias `pec`, ending on the employee's end date) is replaced by the
 * next day" (W29 review #1901 round 3: the last-day reader and the ended-rows reader disagreed). True when a live row of
 * the same component starts the day after it ends and is: recurring; or any row when a package cut this one
 * (superseded_at: the package's once-off is the replacement); or any row when both are pre-953 (supersede_inferred, the
 * old neighbour rule). A hand-entered once-off after 953, a cancelled replacement, another component, or a row after a
 * gap does not replace it. Used by getEmployeeComponents (the band) and recurringEarningsEndedInPeriod (any day), so a
 * leaver row is read, or not, the same way whichever reader meets it. A SQL fragment over the alias `pec`, no input.
 */
export const LEAVER_ROW_HAS_SUCCESSOR_SQL = `EXISTS (
  SELECT 1 FROM payroll_employee_components nxt
  WHERE nxt.id <> pec.id AND nxt.employee_id = pec.employee_id AND nxt.component_id = pec.component_id
    AND (nxt.is_recurring OR pec.superseded_at IS NOT NULL OR (pec.supersede_inferred AND nxt.supersede_inferred))
    AND nxt.effective_from = pec.effective_to + 1
    AND (nxt.effective_to IS NULL OR nxt.effective_to >= nxt.effective_from)
)`;

/**
 * #1901 review (R6-M2, R8): a once-off a same-component RECURRING earning replaces the next day (a package apply's supersede,
 * or the pre-953 neighbour rule) is paid when that successor is apportioned IN THIS RUN: it starts after the run's first day and
 * on or before its read date. Then the successor pays only its share of the employed window and nobody else pays the once-off's
 * days (400 for 5-19 Nov, then 650 from the 20th: 7 of 21 working days of the 650). A successor starting in another run's period
 * (a package from 1 Nov cutting an Acting once-off to 31 Oct) is paid whole there, so the once-off keeps master's rule (R0).
 * True when a live recurring earning with a plain amount of the same component starts the day after the once-off ends, inside
 * employment and inside [first + 1, last]. A SQL fragment over the aliases `pec` and `pe`; `first` and `last` are ISO dates.
 */
export function onceOffSuccessorApportionedSql(first: string, last: string): string {
  const iso = /^\d{4}-\d{2}-\d{2}$/;
  if (!iso.test(first) || !iso.test(last)) throw new Error('onceOffSuccessorApportionedSql: dates must be YYYY-MM-DD');
  return `EXISTS (
  SELECT 1 FROM payroll_employee_components nxt
  JOIN payroll_components nc ON nc.id = nxt.component_id
  WHERE nxt.id <> pec.id AND nxt.employee_id = pec.employee_id AND nxt.component_id = pec.component_id
    AND nxt.is_recurring AND nc.component_type = 'earning'
    AND nxt.quantity IS NULL AND nxt.percent_of_rfi IS NULL AND nxt.db_member_category_factor IS NULL
    AND pec.effective_to IS NOT NULL AND nxt.effective_from = pec.effective_to + 1
    AND (nxt.effective_to IS NULL OR nxt.effective_to >= nxt.effective_from)
    AND nxt.effective_from > pe.start_date AND (pe.end_date IS NULL OR nxt.effective_from <= pe.end_date)
    AND nxt.effective_from > '${first}'::date AND nxt.effective_from <= '${last}'::date
)`;
}
