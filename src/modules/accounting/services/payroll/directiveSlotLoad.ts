/**
 * The database side of directiveSlotTaken (wave 7 FW2, review round 2): an employee's regular lines and
 * fixed-amount directives, what each line of a run covers, and the approval check that it still does. Calculate and
 * approval ask the same function, both inside the company's payroll-approval lock (lockCompanyPayrollApprovals).
 */
import { sql } from '@/lib/neon';
import type { DbRow } from '@/lib/neon';
import { payRunFinalSql } from './payRunFinalSql';
import { dateColumnOf } from './payrollFrequency';
import { dayNumber, isoOfDay, taxYearStartOf } from './payFrequencyPeriods';
import { formatDay } from './payrollPayWeek';
import { runPayDateSql } from './payrollRunOrder';
import { PAYE_OUTSIDE_TABLES } from './taxStatusTreatment';
import { directiveEndsOnSql } from './taxDirectiveOverlap';
import { REGULAR_PAY_DIRECTIVE_TYPES } from './taxDirectiveKinds';
import { directiveAtFrequency, type RegularPayDirectiveState } from './directiveRegularPay';
import { leftToFinalLine, slotsToCover, slotWords, type AmountOn, type EmployeeLine, type PaidLine, type PaidRun, type SlotsCovered } from './directiveSlotTaken';
import type { PayrollJournalNote } from './payrollJournalBuilder';
import type { ValidationResult } from './payrollTypes';

/** A line whose period was left out until now, beside a later final run that would have covered more (a warning). */
export const DIRECTIVE_SLOT_NOT_WITHHELD = 'DIRECTIVE_SLOT_NOT_WITHHELD';

/** Longer than a fortnight and its pay day: a period further than this from 1 March does not adjoin one paid across it. */
const YEAR_EDGE_DAYS = 45;

/** What an employee's line on the run covers (absent: not under an IRP3(c)) and its warning about a later final run. */
export interface LineSlots { covers?: SlotsCovered; warning?: ValidationResult }

/** Those of `employeeIds` with an IRP3(c) line on a final run for the period right after `run`. */
async function taxedInTheNextPeriod(companyId: string, run: PaidRun, employeeIds: string[]): Promise<string[]> {
  const { runId } = run;
  const rows = (await sql`
    SELECT DISTINCT l.employee_id
      FROM payroll_run_headers h JOIN payroll_run_lines l ON l.run_id = h.id
     WHERE h.company_id = ${companyId}::uuid AND h.id <> ${runId}::uuid AND ${sql.unsafe(payRunFinalSql('h'))}
       AND h.pay_frequency IN ('weekly', 'fortnightly') AND h.period_start = ${run.periodEnd}::date + 1
       AND l.employee_id = ANY(${employeeIds}::uuid[])
       AND l.validation_results @> ${JSON.stringify([{ code: PAYE_OUTSIDE_TABLES, treatment: 'directive', directive: { type: 'fixed_amount' } }])}::jsonb
  `) as DbRow[];
  return rows.map((r) => String(r.employee_id));
}

/**
 * Each employee's lines on this company's other non-cancelled regular runs of the tax year, and just before it (monthly
 * ones too: the last line before a year's first may be one); for a run paid just before 1 March, those of the next tax year too (its next period may be paid in it). The slots
 * are judged per tax year in directiveSlotTaken.
 */
async function loadLines(companyId: string, run: PaidRun, employeeIds: string[]): Promise<Map<string, EmployeeLine[]>> {
  const { runId } = run;
  const from = taxYearStartOf(run.payDate);
  const last = taxYearStartOf(isoOfDay(dayNumber(run.payDate) + YEAR_EDGE_DAYS));
  const to = isoOfDay(dayNumber(`${Number(last.slice(0, 4)) + 1}-03-01`) - 1);
  const rows = (await sql`
    SELECT l.employee_id, h.id, h.pay_frequency, h.period_start, h.period_end, ${runPayDateSql('h')} AS pay_date,
           ${sql.unsafe(payRunFinalSql('h'))} AS final, t.directive->>'type' AS directive_type, t.directive->'units' AS units
      FROM payroll_run_headers h
      JOIN payroll_run_lines l ON l.run_id = h.id
      LEFT JOIN LATERAL (
        SELECT v->'directive' AS directive
          FROM jsonb_array_elements(CASE WHEN jsonb_typeof(l.validation_results) = 'array' THEN l.validation_results ELSE '[]'::jsonb END) v
         WHERE v->>'code' = ${PAYE_OUTSIDE_TABLES} AND v->>'treatment' = 'directive' LIMIT 1
      ) t ON TRUE
     WHERE h.company_id = ${companyId}::uuid AND h.id <> ${runId}::uuid AND h.status <> 'cancelled'
       AND h.run_kind = 'regular' AND l.employee_id = ANY(${employeeIds}::uuid[])
       AND (${runPayDateSql('h')} BETWEEN ${from}::date AND ${to}::date
         OR (${runPayDateSql('h')} < ${from}::date AND h.period_end >= ${from}::date - ${YEAR_EDGE_DAYS}::int))
     ORDER BY h.period_start, h.id
  `) as DbRow[];
  const out = new Map<string, EmployeeLine[]>();
  for (const r of rows) {
    const id = String(r.employee_id);
    const run = {
      runId: String(r.id), payDate: dateColumnOf(r.pay_date) ?? '',
      periodStart: dateColumnOf(r.period_start) ?? '', periodEnd: dateColumnOf(r.period_end) ?? '',
    };
    out.set(id, [...(out.get(id) ?? []), r.pay_frequency === 'monthly' ? { ...run, frequency: 'monthly' } : {
      ...run, frequency: r.pay_frequency === 'weekly' ? 'weekly' : 'fortnightly',
      final: r.final === true, fixed: r.directive_type === 'fixed_amount', units: Array.isArray(r.units) ? r.units.map(Number) : null,
    }]);
  }
  return out;
}

/**
 * Each employee's IRP3(c) amount by day: that of the one approved regular-pay directive in force, null when none is, when
 * it is a percentage or carries no amount, and when two are (neither applies, payrollRunRegularDirective).
 */
async function loadAmounts(companyId: string, employeeIds: string[]): Promise<(employeeId: string) => AmountOn> {
  const rows = (await sql`
    SELECT d.employee_id, d.directive_type, d.tax_amount, d.effective_date::text AS effective_date, (${directiveEndsOnSql('d')})::text AS ends_on
      FROM tax_directives d
     WHERE d.company_id = ${companyId}::uuid AND d.employee_id = ANY(${employeeIds}::uuid[])
       AND d.status = 'approved' AND d.directive_type = ANY(${[...REGULAR_PAY_DIRECTIVE_TYPES]}::text[])
  `) as DbRow[];
  return (employeeId) => (day) => {
    const on = rows.filter((r) => String(r.employee_id) === employeeId && String(r.effective_date) <= day && day <= String(r.ends_on));
    const amount = on.length === 1 && on[0]!.directive_type === 'fixed_amount' ? Number(on[0]!.tax_amount) : 0;
    return amount > 0 ? amount : null;
  };
}

/** By employee: what the lines of `run` cover. `fixed`: its employees taxed under an IRP3(c); `others`: the rest of its employees. */
export async function loadLineSlots(companyId: string, run: PaidRun, fixed: string[], others: string[]): Promise<Map<string, LineSlots>> {
  const later = fixed.length + others.length > 0 ? await taxedInTheNextPeriod(companyId, run, [...fixed, ...others]) : [];
  const ids = [...new Set([...fixed, ...later])];
  if (ids.length === 0) return new Map();
  const lines = await loadLines(companyId, run, ids);
  const amounts = await loadAmounts(companyId, ids);
  const out = new Map<string, LineSlots>();
  for (const id of ids) {
    const mine = lines.get(id) ?? [];
    const covers = fixed.includes(id) ? slotsToCover(run, mine, amounts(id)) : undefined;
    const left = leftToFinalLine(run, { fixed: covers !== undefined, units: covers?.units.map((u) => u.unit) ?? [] }, mine, amounts(id));
    out.set(id, { ...(covers ? { covers } : {}), ...(left ? { warning: notWithheld(left.line, left.units) } : {}) });
  }
  return out;
}

function notWithheld(line: PaidLine, units: number[]): ValidationResult {
  const words = slotWords(units, line.frequency);
  return {
    code: DIRECTIVE_SLOT_NOT_WITHHELD, severity: 'warning',
    message: `The fixed-amount SARS directive's pay-day ${words} ${words.startsWith('slots') || words.includes(' and ') ? 'are' : 'is'} not withheld on any run. With this `
      + `period paid, the ${line.frequency} run paid on ${formatDay(line.payDate)} would withhold it, but that run is already approved and keeps its figures. `
      + 'If it must be withheld, reopen that run, recalculate it and approve it again.',
  };
}

/** What approval reads of a stored line: its employee and the directive figures it was calculated with. */
export interface StoredDirectiveLine { employeeId: string; employeeNumber: string; stored: { units?: number[]; fixedAmount?: number | null } | null }

/**
 * recalculate_required when a line under an IRP3(c) would now cover other units, or withhold another amount for them, than
 * it was calculated with: another run was calculated, cancelled or corrected since, or a directive a skipped slot fell under.
 */
export async function directiveSlotsRefusal(
  companyId: string, run: PaidRun, lines: StoredDirectiveLine[], states: ReadonlyMap<string, RegularPayDirectiveState>,
): Promise<PayrollJournalNote | null> {
  const fixed = lines.filter((l) => states.get(l.employeeId)?.current?.type === 'fixed_amount');
  if (fixed.length === 0) return null;
  const now = await loadLineSlots(companyId, run, fixed.map((l) => l.employeeId), []);
  const moved = fixed.flatMap((l) => {
    const covers = now.get(l.employeeId)!.covers!;
    const units = covers.units.map((u) => u.unit);
    const amount = directiveAtFrequency(states.get(l.employeeId)!, run.frequency, run.payDate, covers).current?.fixedAmount ?? 0;
    const had = l.stored?.units ?? [];
    if (l.stored?.units && had.join() === units.join() && Math.abs((l.stored.fixedAmount ?? 0) - amount) < 0.005) return [];
    const words = (u: readonly number[]): string => (u.length > 0 ? slotWords(u, run.frequency) : 'no slot');
    return [`${l.employeeNumber} (it holds ${words(had)}, and would now withhold ${words(units)}${had.join() === units.join() ? ' at another amount' : ''})`];
  });
  if (moved.length === 0) return null;
  return {
    code: 'recalculate_required',
    detail: `The pay-day slots of a fixed-amount SARS directive changed after this run was calculated for ${moved.join('; ')}: another run was `
      + 'calculated, corrected or cancelled since, or a directive changed. Recalculate this run, then approve it.',
  };
}
