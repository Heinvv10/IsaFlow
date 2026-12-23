/**
 * What refuses the approval of a run over public holiday work (payrollHolidayLine.HOLIDAY_TERMS_CHANGED). Two looks: the
 * stored line's error, and, on a monthly run, its live rows as they stand now, which also finds a row whose employee
 * is no longer on the run at all (there is no line to carry an error, and the row would be dropped unseen) and terms that
 * changed after the calculation.
 */
import { sql } from '@/lib/neon';
import type { DbRow } from '@/lib/neon';
import { HOLIDAY_TERMS_CHANGED } from './payrollHolidayLine';
import type { PayrollJournalNote } from './payrollJournalBuilder';

export async function holidayRefusal(companyId: string, runId: string): Promise<PayrollJournalNote | null> {
  const held = (await sql`
    SELECT e.employee_number
    FROM payroll_run_lines l
    JOIN payroll_run_headers h ON h.id = l.run_id
    JOIN payroll_employees e ON e.id = l.employee_id AND e.company_id = h.company_id
    WHERE h.id = ${runId}::uuid AND h.company_id = ${companyId}::uuid
      AND jsonb_path_exists(l.validation_results, ${`$[*] ? (@.code == "${HOLIDAY_TERMS_CHANGED}")`}::jsonpath)
    UNION
    SELECT e.employee_number
    FROM payroll_run_headers h
    JOIN payroll_employees e ON e.company_id = h.company_id
    JOIN payroll_employee_components pec ON pec.employee_id = e.id AND pec.superseded_at IS NULL
      AND pec.holiday_date IS NOT NULL AND (pec.effective_to IS NULL OR pec.effective_to >= pec.effective_from) -- live
      AND pec.effective_from >= make_date(h.period_year, h.period_month, 1) -- this run's own (holidayRows lists the same)
      AND pec.effective_from < make_date(h.period_year, h.period_month, 1) + INTERVAL '1 month'
    JOIN payroll_components pc ON pc.id = pec.component_id AND pc.company_id = h.company_id
    WHERE h.id = ${runId}::uuid AND h.company_id = ${companyId}::uuid AND h.pay_frequency = 'monthly' AND h.run_kind <> 'off_cycle'
      AND (e.pay_basis <> 'monthly' OR e.pay_frequency <> 'monthly' OR pec.holiday_date < e.start_date OR pec.holiday_date > e.end_date
        OR NOT (pc.is_active AND pc.is_taxable AND pc.is_uif_applicable AND pc.is_sdl_applicable) -- a run reads no row of an inactive earning
        OR NOT EXISTS (SELECT 1 FROM payroll_run_lines l WHERE l.run_id = h.id AND l.employee_id = e.id))
    ORDER BY 1
  `) as DbRow[];
  if (held.length === 0) return null;
  return {
    code: 'holiday_terms_changed',
    detail: `${held.map((r) => String(r.employee_number)).join(', ')}: public holiday work recorded for this month no longer fits how they are employed `
      + 'or how the earning is taxed, or they are not on this run. Remove it under Public holiday work on this run, or correct what changed, then recalculate.',
  };
}
