/**
 * GET /api/payroll/irp5/summary?taxYear=2025
 *
 * Tax year = year ending Feb: 2025 means Mar 2024 – Feb 2025.
 * Returns per-employee aggregates from payroll runs plus SARS compliance
 * messages produced by the IRP5 validation engine.
 */
import { assertCertificateYearMonthlyOnly } from '@/modules/accounting/services/payroll/payrollCertificateFrequency';
import type { NextApiResponse } from 'next';
import { withErrorHandler } from '@/lib/api-error-handler';
import { apiResponse } from '@/lib/apiResponse';
import { payRunFinalSql } from '@/modules/accounting/services/payroll/payRunFinalSql';
import { notFinalRunWarnings } from '@/modules/accounting/services/payroll/payRunNotFinal';
import { withAuth, type AuthenticatedNextApiRequest, type CompanyAuthedRequest } from '@/lib/auth';
import { withCsrf } from '@/lib/auth/withCsrf';
import { sql } from '@/lib/neon';
import { payeTaxYearBounds, payeTaxYearPeriods } from '@/modules/accounting/utils/payeTaxYear';
import { fmtDate } from '@/lib/fmtDate';
import type { DbRow } from '@/lib/neon';
import {
  validateCompanyComponents,
  validateEmployeeIrp5,
  highestSeverity,
  type ComponentConfig,
  type ValidationMessage,
  type ValidationSeverity,
} from '@/modules/accounting/services/payroll/irp5ValidationEngine';
import { withPayrollDetailAccess } from '@/lib/auth/withPayrollDetailAccess';
import {
  listRunNonCashBenefits, listRunUnflaggedFringe, nonCashTotal, unflaggedFringeWarning,
} from '@/modules/accounting/services/payroll/payrollNonCashFiling';
import { withPayrollModule } from '@/lib/auth/withPayrollModule';
import { listRetiredMemberWith4001, retiredMember4001Message } from '@/modules/accounting/services/payroll/definedBenefitReadiness';
import { pspLineFlag } from '@/modules/accounting/services/payroll/payrollOutsideTables';
import { listPspFilingTotals, pspFilingWarning } from '@/modules/accounting/services/payroll/pspFiling';
import { stillReadAt } from '@/modules/accounting/services/payroll/payrollCancelledOnceOff';
import { localISODate } from '@/lib/dateUtils';

type Row = DbRow;

export interface Irp5EmployeeRow {
  employeeId: string;
  firstName: string;
  lastName: string;
  idNumber: string | null;
  taxNumber: string | null;
  startDate: string;
  endDate: string | null;
  /** Cash gross pay. */
  totalGross: number;
  /** Non-cash fringe benefits (the 3801 loan benefit), not in totalGross; on the certificate under 3801. */
  totalFringeBenefits: number;
  totalTaxable: number;
  totalPaye: number;
  totalUif: number;
  totalSdl: number;
  status: 'ready' | 'incomplete' | 'missing';
  messages: ValidationMessage[];
}

function deriveStatus(
  messages: ValidationMessage[],
  totalGross: number,
): Irp5EmployeeRow['status'] {
  if (totalGross === 0) return 'missing';
  const sev: ValidationSeverity | null = highestSeverity(messages);
  if (sev === 'error' || sev === 'warning') return 'incomplete';
  return 'ready';
}

async function handler(req: AuthenticatedNextApiRequest, res: NextApiResponse): Promise<void> {
  if (req.method !== 'GET') {
    return apiResponse.methodNotAllowed(res, req.method ?? 'UNKNOWN', ['GET']);
  }
  const { companyId } = req as CompanyAuthedRequest;
  // Pentest M17: bound numeric query params.
  const taxYearRaw = req.query.taxYear ? Number(req.query.taxYear) : new Date().getFullYear();
  if (!Number.isInteger(taxYearRaw) || taxYearRaw < 2000 || taxYearRaw > 2100) {
    return apiResponse.badRequest(res, 'taxYear must be an integer between 2000 and 2100');
  }
  const taxYear = taxYearRaw;
  await assertCertificateYearMonthlyOnly(companyId, taxYear); // monthly-only certificates this wave (409 RUN_KIND_UNSUPPORTED)

  const bounds = payeTaxYearBounds(taxYear);
  const periods = payeTaxYearPeriods(taxYear);
  // The screen previews the e@syFile export, so it aggregates exactly the runs that export declares:
  // FINAL runs (payRunFinalSql, wave 6 EF); one left out is named in runWarnings.

  // Employees, payroll aggregates, both component lookups, and severance-
  // directive presence all fan out in parallel.
  const [empRows, aggRows, companyCompRows, empCompRows, directiveRows, fringeByEmployee, unflaggedFringe, retired4001] = await Promise.all([
    sql`
      SELECT id, first_name, last_name, id_number, tax_number, start_date, end_date
      FROM   payroll_employees
      WHERE  company_id = ${companyId}::uuid
      ORDER  BY last_name, first_name
    ` as Promise<Row[]>,

    sql`
      SELECT
        prl.employee_id,
        SUM(prl.gross_pay)                       AS total_gross,
        SUM(prl.taxable_income)                  AS total_taxable,
        SUM(COALESCE(prl.retirement_deduction, 0)) AS retirement_deduction,
        SUM(prl.paye)                            AS total_paye,
        SUM(prl.uif_employee + prl.uif_employer) AS total_uif,
        SUM(prl.sdl)                             AS total_sdl
      FROM payroll_run_lines prl
      JOIN payroll_run_headers prh ON prh.id = prl.run_id
      WHERE prh.company_id = ${companyId}::uuid
        AND ${sql.unsafe(payRunFinalSql('prh'))}
        -- A personal service provider's line: on no natural-person certificate, decided per line (pspFiling, wave 6 PSP).
        AND NOT COALESCE(prl.validation_results @> ${pspLineFlag}::jsonb, false)
        AND (
          (prh.period_year = ${periods.startYear} AND prh.period_month >= ${periods.startMonth})
          OR
          (prh.period_year = ${periods.endYear}   AND prh.period_month <= ${periods.endMonth})
        )
      GROUP BY prl.employee_id
    ` as Promise<Row[]>,

    sql`
      SELECT id, name, sars_source_code, component_type, is_active
      FROM   payroll_components
      WHERE  company_id = ${companyId}::uuid
    ` as Promise<Row[]>,

    sql`
      SELECT DISTINCT pec.employee_id, pc.sars_source_code
      FROM   payroll_employee_components pec
      JOIN   payroll_components pc ON pc.id = pec.component_id
      JOIN   payroll_employees  pe ON pe.id = pec.employee_id
      WHERE  pe.company_id = ${companyId}::uuid
        AND  pc.is_active = TRUE
        AND  (pec.effective_to IS NULL OR pec.effective_to >= CURRENT_DATE)
        AND  ${stillReadAt('pec', localISODate())}
    ` as Promise<Row[]>,

    sql`
      SELECT DISTINCT employee_id
      FROM   tax_directives
      WHERE  company_id     = ${companyId}::uuid
        AND  directive_type = 'severance'
        AND  status         = 'approved'
        AND  effective_date <= ${bounds.end}::date
        AND  (expiry_date IS NULL OR expiry_date >= ${bounds.start}::date)
    ` as Promise<Row[]>,

    listRunNonCashBenefits(companyId, bounds),
    listRunUnflaggedFringe(companyId, bounds),
    listRetiredMemberWith4001(companyId, bounds),
  ]);
  const pspByEmployee = new Map((await listPspFilingTotals(companyId, bounds)).map((t) => [t.employeeId, t]));

  const employeesWithSeveranceDirective = new Set(
    directiveRows.map((r) => String(r.employee_id)),
  );

  const aggMap = new Map<string, Row>();
  aggRows.forEach((r) => aggMap.set(String(r.employee_id), r));

  const codesByEmployee = new Map<string, string[]>();
  for (const r of empCompRows) {
    const eid = String(r.employee_id);
    const list = codesByEmployee.get(eid) ?? [];
    list.push(String(r.sars_source_code));
    codesByEmployee.set(eid, list);
  }

  const components: ComponentConfig[] = companyCompRows.map((r) => ({
    id: String(r.id),
    name: String(r.name),
    sarsSourceCode: String(r.sars_source_code),
    componentType: String(r.component_type) as ComponentConfig['componentType'],
    isActive: Boolean(r.is_active),
  }));
  const componentIssues = await validateCompanyComponents(components, taxYear);

  const employees: Irp5EmployeeRow[] = await Promise.all(empRows.map(async (emp) => {
    const agg = aggMap.get(String(emp.id));
    const totalGross = agg ? Number(agg.total_gross) : 0;
    const totalPaye = agg ? Number(agg.total_paye) : 0;
    const totalUif = agg ? Number(agg.total_uif) : 0;
    const totalSdl = agg ? Number(agg.total_sdl) : 0;
    const totalFringeBenefits = nonCashTotal(fringeByEmployee.get(String(emp.id)) ?? []);
    // Readiness is on remuneration: an employee paid only a non-cash benefit has a certificate to issue.
    const remuneration = totalGross + totalFringeBenefits;

    // Paid only as a PSP this year: no natural-person certificate, so no tax-number / ID / gross validation (the
    // not-certified warning below names it). The deleted year-end checklist skipped these the same way (W31).
    const pspPayee = pspByEmployee.get(String(emp.id));
    const messages: ValidationMessage[] = pspPayee && !pspPayee.alsoEmployee ? [] : await validateEmployeeIrp5({
      taxNumber: emp.tax_number ? String(emp.tax_number) : null,
      idNumber: emp.id_number ? String(emp.id_number) : null,
      totalGross: remuneration,
      totalPaye,
      totalUif,
      totalSdl,
      componentCodes: codesByEmployee.get(String(emp.id)) ?? [],
      hasApprovedSeveranceDirective: employeesWithSeveranceDirective.has(String(emp.id)),
    }, taxYear);
    // 3801 items paid in cash (costed before the benefit was non-cash) are in 3601: the e@syFile export warns too.
    const psp = pspByEmployee.get(String(emp.id));
    if (psp) messages.push({ severity: 'warning', code: 'IRP5_PSP_NOT_CERTIFIED', field: 'gross', message: pspFilingWarning(psp, 'IRP5 certificate') });
    const inCash = unflaggedFringe.get(String(emp.id));
    if (inCash) {
      messages.push({ severity: 'warning', code: 'IRP5_3801_PAID_IN_CASH', field: 'gross',
        message: unflaggedFringeWarning(`${String(emp.first_name)} ${String(emp.last_name)}`.trim(), inCash) });
    }
    // DBF: a para 12D(6) member with 4001 / 4003 (BRS p. 54), refused by name.
    if (retired4001.has(String(emp.id))) messages.push(retiredMember4001Message(`${String(emp.first_name)} ${String(emp.last_name)}`.trim()));

    return {
      employeeId: String(emp.id),
      firstName: String(emp.first_name),
      lastName: String(emp.last_name),
      idNumber: emp.id_number ? String(emp.id_number) : null,
      taxNumber: emp.tax_number ? String(emp.tax_number) : null,
      startDate: fmtDate(emp.start_date),
      endDate: emp.end_date ? fmtDate(emp.end_date) : null,
      totalGross,
      totalFringeBenefits,
      totalTaxable: agg
        ? Number(agg.total_taxable) - Number(agg.retirement_deduction)
        : 0,
      totalPaye,
      totalUif,
      totalSdl,
      status: deriveStatus(messages, remuneration),
      messages,
    };
  }));

  const summary = {
    taxYear,
    totalEmployees: employees.length,
    certificatesReady: employees.filter((e) => e.status === 'ready').length,
    incomplete: employees.filter((e) => e.status === 'incomplete').length,
    missing: employees.filter((e) => e.status === 'missing').length,
    totalPayeSubmitted: employees.reduce((s, e) => s + e.totalPaye, 0),
    componentIssues,
    employees,
    // Approved/paid runs left out because they are not final (wave 6 EF), by name.
    runWarnings: await notFinalRunWarnings(companyId, bounds, 'IRP5'),
  };

  return apiResponse.success(res, summary);
}

export default withAuth(withErrorHandler(withPayrollModule(withCsrf(withPayrollDetailAccess(handler)))));
