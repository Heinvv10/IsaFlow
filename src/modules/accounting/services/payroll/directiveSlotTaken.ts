/**
 * The pay-day slots an IRP3(c) fixed amount is withheld for on a weekly or fortnightly line (wave 7 FW2, coordinator
 * ruling, review round 1 as revised). Per employee, directive, frequency and tax year, over the non-cancelled runs:
 *  - a line may cover its own pay date's slot k, and the slots after p when the employee has a line in the immediately
 *    preceding pay period (it ends the day before this one starts), p being that line's pay date's slot: a slot the pay
 *    day jumped over is withheld by the next period paid. Without that line k alone: a period that paid nothing has
 *    nothing to withhold from, so its slot is not caught up;
 *  - less every slot another line covers, earlier or later, so no slot is withheld twice in whatever order the runs are
 *    calculated; none left is nil. A slot past P (the 53rd weekly / 27th fortnightly pay day) does not exist.
 * k stays a candidate when p = k (two pay days in one slot): the line that covers it keeps it when it is recalculated.
 *
 * Each line stores the slots it covers on its PAYE_OUTSIDE_TABLES result (`directive.slots`, directiveRegularPay), also
 * when it withheld less than their share (no regular pay, or capped at the cash), as a monthly line's month is not made
 * up either. A line without them (costed before slots were stored) is taken to cover its own pay date's slot. Read inside
 * calculate's company approval lock (lockCompanyPayrollApprovals), as vehicleSlotHeld's lines are.
 */
import { sql } from '@/lib/neon';
import type { DbRow, TxSql } from '@/lib/neon';
import type { PayFrequency } from './payrollTypesRun';
import { periodsInYear } from './annualisationFactor';
import { payDaySlot } from './fringeBenefits';
import { dateColumnOf } from './payrollFrequency';
import { dayNumber, isoOfDay, taxYearStartOf } from './payFrequencyPeriods';
import { runPayDateSql } from './payrollRunOrder';
import { PAYE_OUTSIDE_TABLES } from './taxStatusTreatment';

/** Another run's line taxed by a regular-pay directive; `slots` null when it stored none. */
export interface DirectiveLineElsewhere {
  employeeId: string; directiveId: string; frequency: string; payDate: string; periodEnd: string; slots: number[] | null;
}

/** The slots `run`'s line covers under `directiveId`, given the employee's `lines` on other runs; ascending. Pure. */
export function slotsToCover(
  lines: readonly DirectiveLineElsewhere[], directiveId: string, frequency: Exclude<PayFrequency, 'monthly'>,
  run: { payDate: string; periodStart: string },
): number[] {
  const year = taxYearStartOf(run.payDate);
  const others = lines.filter((l) => l.directiveId === directiveId && l.frequency === frequency && taxYearStartOf(l.payDate) === year);
  const own = payDaySlot(frequency, run.payDate);
  const preceding = others.find((l) => dayNumber(l.periodEnd) === dayNumber(run.periodStart) - 1);
  const first = preceding ? Math.min(payDaySlot(frequency, preceding.payDate) + 1, own) : own;
  const covered = new Set(others.flatMap((l) => l.slots ?? [payDaySlot(frequency, l.payDate)]));
  const slots: number[] = [];
  for (let s = first; s <= Math.min(own, periodsInYear(frequency)); s += 1) if (!covered.has(s)) slots.push(s);
  return slots;
}

/** Each employee's directive-taxed lines on OTHER non-cancelled weekly / fortnightly runs paid in `payDate`'s tax year (this company). */
export async function loadDirectiveLinesElsewhere(
  companyId: string, runId: string, payDate: string, employeeIds: string[], db: TxSql = sql,
): Promise<Map<string, DirectiveLineElsewhere[]>> {
  const out = new Map<string, DirectiveLineElsewhere[]>();
  if (employeeIds.length === 0) return out;
  const from = taxYearStartOf(payDate);
  const to = isoOfDay(dayNumber(`${Number(from.slice(0, 4)) + 1}-03-01`) - 1);
  const rows = (await db`
    SELECT l.employee_id, h.pay_frequency, h.period_end, ${runPayDateSql('h')} AS pay_date,
           v->'directive'->>'id' AS directive_id, v->'directive'->'slots' AS slots
      FROM payroll_run_headers h
      JOIN payroll_run_lines l ON l.run_id = h.id
     CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(l.validation_results) = 'array' THEN l.validation_results ELSE '[]'::jsonb END) v
     WHERE h.company_id = ${companyId}::uuid AND h.id <> ${runId}::uuid AND h.status <> 'cancelled'
       AND h.pay_frequency IN ('weekly', 'fortnightly') AND l.employee_id = ANY(${employeeIds}::uuid[])
       AND ${runPayDateSql('h')} BETWEEN ${from}::date AND ${to}::date
       AND v->>'code' = ${PAYE_OUTSIDE_TABLES} AND v->>'treatment' = 'directive'
  `) as DbRow[];
  for (const r of rows) {
    const employeeId = String(r.employee_id);
    out.set(employeeId, [...(out.get(employeeId) ?? []), {
      employeeId, directiveId: String(r.directive_id), frequency: String(r.pay_frequency),
      payDate: dateColumnOf(r.pay_date) ?? '', periodEnd: dateColumnOf(r.period_end) ?? '',
      slots: Array.isArray(r.slots) ? r.slots.map(Number) : null,
    }]);
  }
  return out;
}
