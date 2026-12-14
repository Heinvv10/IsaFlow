/**
 * FW1 round 3 (#1973, coordinator ruling): a weekly / fortnightly vehicle pay-day slot is carried once per employee per
 * tax year, by construction. A one-day pay weekday move (even one the pay-week lock cannot see, such as a late
 * last-year week created after a 1 March move) can give two runs the same slot; the second line's vehicle is nil and
 * its FRINGE_PERIOD_VALUE_UNVERIFIED message names the run that holds it. So a tax year can never carry more than
 * 12 x monthly, whatever the settings history.
 *
 * "Holds": another non-cancelled run of the same frequency, its pay date (payDateOf: run_date, else period_end) in the
 * same tax year and slot, whose line for the employee carries a vehicle period value above nil. Above nil, so the
 * first line to carry the slot keeps it when it is recalculated (the nil line does not hold it back). Read inside
 * calculate's company approval lock (lockCompanyPayrollApprovals), so two calculations cannot both take the slot.
 * Matching is by slot and tax year, not by vehicle identity: right while an employee has one vehicle value at a time
 * (selectBenefit), and a car changed inside a slot can only understate the year, never overstate it. Revisit this if
 * several concurrent vehicles per employee are ever allowed.
 */
import { sql } from '@/lib/neon';
import type { DbRow, TxSql } from '@/lib/neon';
import type { PayFrequency } from './payrollTypesRun';
import { dateColumnOf } from './payrollFrequency';
import { dayNumber, isoOfDay, payDateOf, taxYearStartOf } from './payFrequencyPeriods';
import { payDaySlot, type SlotHolder } from './fringeBenefits';
import { formatDayRange, formatPayDate } from './payrollPayWeek';

type Frequency = Exclude<PayFrequency, 'monthly'>;

/** Another run's vehicle line for an employee (what loadSlotHolders reads). */
export interface VehicleLineElsewhere {
  employeeId: string; runId: string; frequency: string; periodStart: string | null; periodEnd: string | null; runDate: string | null;
}

/** The run among `lines` (the employee's) holding `payDate`'s slot at `frequency`, if any. Pure. */
export function slotHolder(lines: readonly VehicleLineElsewhere[], frequency: Frequency, payDate: string): SlotHolder | undefined {
  const year = taxYearStartOf(payDate);
  const slot = payDaySlot(frequency, payDate);
  const hit = lines
    .map((line) => ({ line, paid: payDateOf({ end: line.periodEnd ?? undefined }, line.runDate) }))
    .find(({ line, paid }) => line.frequency === frequency && paid !== null && taxYearStartOf(paid) === year && payDaySlot(frequency, paid) === slot);
  if (!hit?.paid) return undefined;
  const { line, paid } = hit;
  const dates = line.periodStart && line.periodEnd ? `${formatDayRange(line.periodStart, line.periodEnd)}, ` : '';
  return { runId: line.runId, label: `the ${frequency} run for ${dates}paid ${formatPayDate(paid)}` };
}

/**
 * Each employee's vehicle lines on OTHER non-cancelled weekly / fortnightly runs paid in `payDate`'s tax year (this
 * company only). Empty when no employee is given.
 */
export async function loadVehicleLinesElsewhere(
  companyId: string, runId: string, payDate: string, employeeIds: string[], db: TxSql = sql,
): Promise<Map<string, VehicleLineElsewhere[]>> {
  const out = new Map<string, VehicleLineElsewhere[]>();
  if (employeeIds.length === 0) return out;
  const from = taxYearStartOf(payDate);
  const to = isoOfDay(dayNumber(`${Number(from.slice(0, 4)) + 1}-03-01`) - 1);
  const rows = (await db`
    SELECT l.employee_id, h.id AS run_id, h.pay_frequency, h.period_start, h.period_end, h.run_date::date AS run_date
      FROM payroll_run_headers h
      JOIN payroll_run_lines l ON l.run_id = h.id
     WHERE h.company_id = ${companyId}::uuid AND h.id <> ${runId}::uuid AND h.status <> 'cancelled'
       AND h.pay_frequency IN ('weekly', 'fortnightly') AND l.employee_id = ANY(${employeeIds}::uuid[])
       AND COALESCE(h.run_date::date, h.period_end) BETWEEN ${from}::date AND ${to}::date
       AND EXISTS (
         SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(l.component_breakdown) = 'array' THEN l.component_breakdown ELSE '[]'::jsonb END) i
          WHERE i ? 'payDaySlot' AND (i->>'amount')::numeric > 0)
  `) as DbRow[];
  for (const r of rows) {
    const employeeId = String(r.employee_id);
    const line: VehicleLineElsewhere = {
      employeeId, runId: String(r.run_id), frequency: String(r.pay_frequency),
      periodStart: dateColumnOf(r.period_start), periodEnd: dateColumnOf(r.period_end), runDate: dateColumnOf(r.run_date),
    };
    out.set(employeeId, [...(out.get(employeeId) ?? []), line]);
  }
  return out;
}
