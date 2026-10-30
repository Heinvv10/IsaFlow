/**
 * An employee's retirement fund contributions over a span of a tax year, from
 * the lines of DECLARABLE runs (EMP201_DECLARABLE_STATUSES): by code for the
 * e@syFile certificate's 4001 / 4003 / 4006 (PAYE 4c,
 * easyFileRetirementFields), and in total for the cumulative PAYE's year to
 * date (payrollYearToDate). One rule for both, so PAYE and the certificate
 * cannot disagree about what was contributed.
 *
 * Which breakdown items are contributions:
 * - a line from migration 948 on: the items the calculator marked
 *   `retirementContribution` (deductions coded 4001/4003/4006), read off the
 *   line itself; their sum is the line's retirement_contributions;
 * - a line before 948 (retirement_contributions NULL): items coded
 *   4001/4003/4006 whose component is a deduction, the type read from TODAY's
 *   payroll_components (as payrollMedicalRecord reads pre-926 fees). Named
 *   limit: a component deleted since counts nothing, one retyped counts by its
 *   new type. Such a line was taxed by the calculator before 4c: an item
 *   flagged taxable was deducted uncapped (already inside its
 *   periodic_taxable, any excess off its annual payments), one flagged
 *   non-taxable not at all. `legacyLines` gives, by line, what the year to
 *   date needs to undo that (legacyRetirementAddBack), and the taxable-flagged
 *   ones count as the deduction it recorded.
 * Donations: items coded 4030 flagged taxable on a deduction (s18A), for the
 * s11F base, which is taken before them (G21 (2027) p. 10).
 *
 * Every query is scoped by company_id (the run header; lines have none).
 */

import { sql } from '@/lib/neon';
import type { DbRow } from '@/lib/neon';
import { EMP201_DECLARABLE_STATUSES } from '@/lib/constants/payrollRunStatuses';
import { RETIREMENT_CONTRIBUTION_CODES } from './retirementFundCodes';
import type { RetirementContributions } from './easyFileRetirementFields';

export interface RetirementRecord extends RetirementContributions {
  /** All contributions (the line's retirement_contributions, else its breakdown). */
  contributions: number;
  /** The deduction the lines recorded (retirement_deduction, else a pre-948 line's taxable-flagged contributions). */
  deduction: number;
  /** Pre-948 lines with taxable-flagged contributions (already deducted by the old calculator), by line id. */
  legacyLines: Record<string, LegacyRetirementLine>;
  /** Donations (4030) deducted as taxable deductions. */
  donations: number;
}

/** A pre-948 line, from its breakdown, as the calculator before 4c split it. */
export interface LegacyRetirementLine {
  /** Its taxable-flagged contributions: what the old calculator deducted, to add back. */
  taxable: number;
  /** Its taxable annual payments (3605 earnings, netted, floored at nil as the old calculator did). */
  annual: number;
  /** All its taxable deductions less its taxable periodic pay (net of a negative annual payment). */
  excess: number;
}

const round2 = (n: number): number => Math.round(n * 100) / 100;
const codes: string[] = [...RETIREMENT_CONTRIBUTION_CODES];

/** By employee id, over the declarable lines whose period is within [start, end]; an employee with none is absent. */
export async function loadRetirementRecord(
  companyId: string,
  bounds: { start: string; end: string },
  employeeIds: string[] | null = null,
): Promise<Map<string, RetirementRecord>> {
  const declarable: string[] = [...EMP201_DECLARABLE_STATUSES];
  const rows = (await sql`
    WITH line AS (
      SELECT l.id AS line_id, l.employee_id, l.retirement_contributions, l.retirement_deduction, x.*
      FROM payroll_run_lines l
      JOIN payroll_run_headers h ON h.id = l.run_id
      CROSS JOIN LATERAL (
        SELECT COALESCE(SUM(i.amount) FILTER (WHERE i.counted AND i.code = '4001'), 0) AS pension,
               COALESCE(SUM(i.amount) FILTER (WHERE i.counted AND i.code = '4003'), 0) AS provident,
               COALESCE(SUM(i.amount) FILTER (WHERE i.counted AND i.code = '4006'), 0) AS annuity,
               COALESCE(SUM(i.amount) FILTER (WHERE i.counted AND i.code = ANY(${codes}::text[])), 0) AS breakdown_all,
               COALESCE(SUM(i.amount) FILTER (WHERE i.counted AND i.code = ANY(${codes}::text[]) AND i.taxable), 0) AS breakdown_taxable,
               COALESCE(SUM(i.amount) FILTER (WHERE i.code = '4030' AND i.taxable AND i.deduction IS NOT FALSE), 0) AS donations,
               -- The old calculator's inputs (payrollCalculator before 4c), for a pre-948 line's add-back.
               COALESCE(SUM(i.amount) FILTER (WHERE i.deduction AND i.taxable), 0) AS taxable_deductions,
               COALESCE(SUM(i.amount) FILTER (WHERE i.earning AND i.taxable AND COALESCE(i.code, '') <> '3605' AND COALESCE(i.code, '') !~ '^39[0-9]{2}$'), 0) AS periodic_earnings,
               COALESCE(SUM(i.amount) FILTER (WHERE i.earning AND i.taxable AND i.code = '3605'), 0) AS annual_earnings
        FROM (
          SELECT regexp_replace(item->>'sarsSourceCode', '^[ \t\r\n]+|[ \t\r\n]+$', '', 'g') AS code,
                 (item->>'amount')::numeric AS amount,
                 COALESCE((item->>'isTaxable')::boolean, false) AS taxable,
                 pc.component_type = 'deduction' AS deduction,
                 pc.component_type = 'earning' AS earning,
                 CASE WHEN l.retirement_contributions IS NOT NULL THEN COALESCE((item->>'retirementContribution')::boolean, false)
                      ELSE COALESCE(pc.component_type = 'deduction', false) END AS counted
          FROM jsonb_array_elements(CASE WHEN jsonb_typeof(l.component_breakdown) = 'array' THEN l.component_breakdown ELSE '[]'::jsonb END) AS item
          LEFT JOIN payroll_components pc ON pc.id::text = item->>'componentId' AND pc.company_id = h.company_id
        ) i
      ) x
      WHERE h.company_id = ${companyId}::uuid
        AND h.status = ANY(${declarable}::text[])
        AND make_date(h.period_year, h.period_month, 1) BETWEEN ${bounds.start}::date AND ${bounds.end}::date
        AND (${employeeIds}::uuid[] IS NULL OR l.employee_id = ANY(${employeeIds}::uuid[]))
    )
    SELECT employee_id,
           SUM(pension)::numeric AS pension, SUM(provident)::numeric AS provident, SUM(annuity)::numeric AS annuity,
           SUM(COALESCE(retirement_contributions, breakdown_all))::numeric AS contributions,
           SUM(COALESCE(retirement_deduction, breakdown_taxable))::numeric AS deduction,
           jsonb_object_agg(line_id::text, jsonb_build_object(
             'taxable', breakdown_taxable,
             'annual', GREATEST(annual_earnings, 0),
             'excess', taxable_deductions - (periodic_earnings + LEAST(annual_earnings, 0))
           )) FILTER (WHERE retirement_contributions IS NULL AND breakdown_taxable > 0) AS legacy_by_line,
           SUM(donations)::numeric AS donations
    FROM line
    GROUP BY employee_id
  `) as DbRow[];
  return new Map(rows.map(r => [String(r.employee_id), {
    pension4001: round2(Number(r.pension)),
    provident4003: round2(Number(r.provident)),
    annuity4006: round2(Number(r.annuity)),
    contributions: round2(Number(r.contributions)),
    deduction: round2(Number(r.deduction)),
    legacyLines: Object.fromEntries(Object.entries((r.legacy_by_line ?? {}) as Record<string, Record<string, unknown>>)
      .map(([id, v]) => [id, { taxable: Number(v.taxable), annual: Number(v.annual), excess: Number(v.excess) }])),
    donations: round2(Number(r.donations)),
  }]));
}

/** The certificate's 4001 / 4003 / 4006, and the deduction PAYE allowed (nilTaxReason), by employee (see loadRetirementRecord). */
export async function loadRetirementContributions(
  companyId: string,
  bounds: { start: string; end: string },
  employeeIds: string[] | null = null,
): Promise<Map<string, RetirementContributions>> {
  const record = await loadRetirementRecord(companyId, bounds, employeeIds);
  return new Map([...record].map(([id, r]) => [id, {
    pension4001: r.pension4001, provident4003: r.provident4003, annuity4006: r.annuity4006, allowedDeduction: r.deduction,
  }]));
}
