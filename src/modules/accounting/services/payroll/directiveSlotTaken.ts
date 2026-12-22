/**
 * The pay-day slots an IRP3(c) fixed amount is withheld for on a weekly or fortnightly line (wave 7 FW2, coordinator
 * ruling, review round 1 as revised). Per employee, directive, frequency and tax year, over the non-cancelled runs:
 *  - a line may cover its own pay date's slot k, and the slots after p when the employee has a line in the immediately
 *    preceding pay period (it ends the day before this one starts), p being that line's pay date's slot: a slot the pay
 *    day jumped over is withheld by the next period paid. Without that line k alone: a period that paid nothing has
 *    nothing to withhold from, so its slot is not caught up;
 *  - when that preceding line was paid in the previous tax year (whatever taxed it), p = 0: slots 1 to k, those only on
 *    whose own pay date (this one less a period for each slot back) the directive was already in force;
 *  - less every slot another line covers, earlier or later, so no slot is withheld twice in whatever order the runs are
 *    calculated; none left is nil. A slot past P (the 53rd weekly / 27th fortnightly pay day) does not exist.
 * k stays a candidate when p = k (two pay days in one slot): the line that covers it keeps it when it is recalculated.
 *
 * Each line stores the slots it covers on its PAYE_OUTSIDE_TABLES result (`directive.slots`, directiveRegularPay), also
 * when it withheld less than their share (no regular pay, or capped at the cash), as a monthly line's month is not made
 * up either. A line without them (no released engine writes one) is taken to cover every slot after the line paid before
 * it, up to its own, so a slot it may have withheld is never withheld again; the line that goes without says so
 * (`assumed`). Read inside calculate's company approval lock (lockCompanyPayrollApprovals), as vehicleSlotHeld's lines are.
 */
import { sql } from '@/lib/neon';
import type { DbRow, TxSql } from '@/lib/neon';
import type { PayFrequency } from './payrollTypesRun';
import { periodsInYear } from './annualisationFactor';
import { payDaySlot } from './fringeBenefits';
import { dateColumnOf } from './payrollFrequency';
import { dayNumber, isoOfDay, PERIOD_DAYS, taxYearStartOf } from './payFrequencyPeriods';
import { runPayDateSql } from './payrollRunOrder';
import { PAYE_OUTSIDE_TABLES } from './taxStatusTreatment';

/** Another run's line: taxed by a regular-pay directive (`slots` null when it stored none), or, null, by anything else. */
export interface DirectiveLineElsewhere {
  employeeId: string; directiveId: string | null; frequency: string; payDate: string; periodEnd: string; slots: number[] | null;
}

/** The slots a line covers, ascending, and those left to a line that stored none (taken as withheld there). */
export interface SlotsCovered { slots: number[]; assumed: number[] }

const upTo = (from: number, to: number): number[] => Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => from + i);

/** The slots `run`'s line covers under `directive`, given the employee's `lines` on other runs. Pure. */
export function slotsToCover(
  lines: readonly DirectiveLineElsewhere[], directive: { id: string; effectiveDate: string }, frequency: Exclude<PayFrequency, 'monthly'>,
  run: { payDate: string; periodStart: string },
): SlotsCovered {
  const year = taxYearStartOf(run.payDate);
  const slotOf = (l: { payDate: string }): number => payDaySlot(frequency, l.payDate);
  const others = lines.filter((l) => l.directiveId === directive.id && l.frequency === frequency && taxYearStartOf(l.payDate) === year);
  const preceding = lines.find((l) => l.frequency === frequency && dayNumber(l.periodEnd) === dayNumber(run.periodStart) - 1);
  const own = slotOf(run);
  let first = own;
  if (preceding && others.includes(preceding)) {
    first = Math.min(slotOf(preceding) + 1, own);
  } else if (preceding && taxYearStartOf(preceding.payDate) < year) {
    first = Math.max(1, own - Math.floor((dayNumber(run.payDate) - dayNumber(directive.effectiveDate)) / PERIOD_DAYS[frequency]));
  }
  const stored = new Set(others.flatMap((l) => l.slots ?? []));
  const unstored = new Set(others.filter((l) => !l.slots).flatMap((l) => {
    const before = others.filter((o) => o.payDate < l.payDate).map(slotOf);
    return upTo(Math.min(before.length > 0 ? Math.max(...before) + 1 : slotOf(l), slotOf(l)), slotOf(l));
  }));
  const free = upTo(first, Math.min(own, periodsInYear(frequency))).filter((s) => !stored.has(s));
  return { slots: free.filter((s) => !unstored.has(s)), assumed: free.filter((s) => unstored.has(s)) };
}

/**
 * Each employee's lines on OTHER non-cancelled weekly / fortnightly runs of this company: the directive-taxed ones paid in
 * the run's tax year, and any line of the period before it that was paid in the previous tax year.
 */
export async function loadDirectiveLinesElsewhere(
  companyId: string, runId: string, run: { payDate: string; periodStart: string }, employeeIds: string[], db: TxSql = sql,
): Promise<Map<string, DirectiveLineElsewhere[]>> {
  const out = new Map<string, DirectiveLineElsewhere[]>();
  if (employeeIds.length === 0) return out;
  const from = taxYearStartOf(run.payDate);
  const to = isoOfDay(dayNumber(`${Number(from.slice(0, 4)) + 1}-03-01`) - 1);
  const rows = (await db`
    SELECT l.employee_id, h.pay_frequency, h.period_end, ${runPayDateSql('h')} AS pay_date, t.directive->>'id' AS directive_id, t.directive->'slots' AS slots
      FROM payroll_run_headers h
      JOIN payroll_run_lines l ON l.run_id = h.id
      LEFT JOIN LATERAL (
        SELECT v->'directive' AS directive
          FROM jsonb_array_elements(CASE WHEN jsonb_typeof(l.validation_results) = 'array' THEN l.validation_results ELSE '[]'::jsonb END) v
         WHERE v->>'code' = ${PAYE_OUTSIDE_TABLES} AND v->>'treatment' = 'directive'
      ) t ON TRUE
     WHERE h.company_id = ${companyId}::uuid AND h.id <> ${runId}::uuid AND h.status <> 'cancelled'
       AND h.pay_frequency IN ('weekly', 'fortnightly') AND l.employee_id = ANY(${employeeIds}::uuid[])
       AND ((t.directive IS NOT NULL AND ${runPayDateSql('h')} BETWEEN ${from}::date AND ${to}::date)
         OR (h.period_end = ${run.periodStart}::date - 1 AND ${runPayDateSql('h')} < ${from}::date))
  `) as DbRow[];
  for (const r of rows) {
    const employeeId = String(r.employee_id);
    out.set(employeeId, [...(out.get(employeeId) ?? []), {
      employeeId, directiveId: r.directive_id == null ? null : String(r.directive_id), frequency: String(r.pay_frequency),
      payDate: dateColumnOf(r.pay_date) ?? '', periodEnd: dateColumnOf(r.period_end) ?? '',
      slots: Array.isArray(r.slots) ? r.slots.map(Number) : null,
    }]);
  }
  return out;
}
