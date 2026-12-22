/**
 * The pay-day slot an IRP3(c) fixed amount was last withheld to on a weekly or fortnightly run (wave 7 FW2, coordinator
 * ruling, review round 1). directiveAtFrequency withholds from there up to this pay date's slot, so a slot no pay day fell
 * in is caught up by the next line, a second pay day in one slot carries nil, and the year totals twelve monthly amounts
 * whatever the pay-week settings did.
 *
 * "Earlier": the employee's line on another non-cancelled run of the same frequency, paid before this run (the same day:
 * for an earlier period), in the same tax year, taxed by the same directive (PAYE_OUTSIDE_TABLES, `directive.id`). Later
 * lines are ignored, so an older run recalculated after them keeps its own slots. A line that withheld less than its slots'
 * share (no regular pay, or capped at the cash) still took them, as a monthly line's month is not made up either. Read
 * inside calculate's company approval lock (lockCompanyPayrollApprovals), as vehicleSlotHeld's lines are.
 */
import { sql } from '@/lib/neon';
import type { DbRow, TxSql } from '@/lib/neon';
import type { PayFrequency } from './payrollTypesRun';
import { payDaySlot } from './fringeBenefits';
import { dateColumnOf } from './payrollFrequency';
import { dayNumber, isoOfDay, taxYearStartOf } from './payFrequencyPeriods';
import { runPayDateSql } from './payrollRunOrder';
import { PAYE_OUTSIDE_TABLES } from './taxStatusTreatment';

/** A run's place in pay order: its pay date, then its first day, then its id. */
interface PaidRun { payDate: string; periodStart: string; runId: string }
/** Another run's line taxed by a regular-pay directive. */
export interface DirectiveLineElsewhere extends PaidRun { employeeId: string; directiveId: string; frequency: string }

const payOrder = (a: PaidRun, b: PaidRun): number => {
  const [x, y] = [`${a.payDate} ${a.periodStart} ${a.runId}`, `${b.payDate} ${b.periodStart} ${b.runId}`];
  return x < y ? -1 : x > y ? 1 : 0;
};

/** The slot of the latest of `lines` (the employee's) before `run` under `directiveId`; null when there is none. Pure. */
export function latestEarlierSlot(
  lines: readonly DirectiveLineElsewhere[], directiveId: string, frequency: Exclude<PayFrequency, 'monthly'>, run: PaidRun,
): number | null {
  const year = taxYearStartOf(run.payDate);
  const last = lines
    .filter((l) => l.directiveId === directiveId && l.frequency === frequency && taxYearStartOf(l.payDate) === year && payOrder(l, run) < 0)
    .sort(payOrder).pop();
  return last ? payDaySlot(frequency, last.payDate) : null;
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
    SELECT l.employee_id, h.id AS run_id, h.pay_frequency, h.period_start, ${runPayDateSql('h')} AS pay_date, v->'directive'->>'id' AS directive_id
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
      employeeId, runId: String(r.run_id), directiveId: String(r.directive_id), frequency: String(r.pay_frequency),
      payDate: dateColumnOf(r.pay_date) ?? '', periodStart: dateColumnOf(r.period_start) ?? '',
    }]);
  }
  return out;
}
