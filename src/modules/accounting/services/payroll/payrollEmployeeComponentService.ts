import { sql, withTransaction } from '@/lib/neon';
import { assertComponentAssignableAtFrequency } from './payrollFrequencyGuard';
import type { DbRow } from '@/lib/neon';
import { log } from '@/lib/logger';
import { isUuidParam } from '@/lib/validation';
import { endOfMonthIso } from './leaveAccrualService';
import { changeAssignmentDates } from './payrollComponentDateEdit';
import { auditComponentChange, type ComponentChangeActor } from './payrollComponentAudit';
import { lockCompanyPayrollForComponentChange } from './payrollComponentPaidMonths';
import { EmployeeComponentRefused } from './payrollEmployeeComponentRefused';
import { refuseOnceOffSpan } from './payrollOnceOffGuard';
import { refuseAssignmentWrite } from './payrollAssignmentWriteGuard';
import { judgeDbFactor, judgeFundAssignment, judgePercentOfRfi } from './payrollComponentRfi';
import { refuseSecondDbFactorRow } from './definedBenefitAssignment';
import { assertNotImpersonating } from '@/lib/auth/impersonationGuard';

type Row = DbRow;

export interface EmployeeComponentAssignment {
  id: string;
  employeeId: string;
  componentId: string;
  amount: number;
  effectiveFrom: Date;
  effectiveTo: Date | null;
  isRecurring: boolean;
  /** RF (migration 975): the share of retirement-funding income this row costs in a run; amount is then 0. Null = a plain amount. */
  percentOfRfi: number | null;
  /** RF: a pre-RF employer fund row kept as cash (migration 975's opt-out). */
  employerFundAsCash: boolean;
  /** DBF (migration 1014): the defined-benefit fund member category factor; amount is then what the employer pays the fund. */
  dbMemberCategoryFactor: number | null;
  /** DBF: a para 12D(6) member (retired, or a deceased member's dependant or nominee). */
  dbMemberRetired: boolean;
  /** DBF: this 4001 / 4003 deduction is the compulsory contribution to the defined-benefit fund (C). */
  dbFundMemberContribution: boolean;
}

export type EmployeeComponentAssignmentWithMeta = EmployeeComponentAssignment & {
  componentName: string;
  componentType: string;
  sarsSourceCode: string;
  /** False: the component was switched off, and a run does not pay it (getEmployeeComponents) though the row is open. */
  componentActive: boolean;
  /** From the component: only a taxable recurring earning is a salary for the readiness check. */
  isTaxable: boolean;
  /** A cancelled once-off (migration 1084): no later run reads it. */
  cancelled: boolean;
};

function mapAssignment(r: Row): EmployeeComponentAssignment {
  return {
    id: String(r.id),
    employeeId: String(r.employee_id),
    componentId: String(r.component_id),
    amount: Number(r.amount),
    effectiveFrom: r.effective_from instanceof Date ? r.effective_from : new Date(String(r.effective_from)),
    effectiveTo: r.effective_to
      ? r.effective_to instanceof Date ? r.effective_to : new Date(String(r.effective_to))
      : null,
    isRecurring: r.is_recurring === false ? false : true,
    percentOfRfi: r.percent_of_rfi == null ? null : Number(r.percent_of_rfi),
    employerFundAsCash: r.employer_fund_as_cash === true,
    dbMemberCategoryFactor: r.db_member_category_factor == null ? null : Number(r.db_member_category_factor),
    dbMemberRetired: r.db_member_retired === true,
    dbFundMemberContribution: r.db_fund_member_contribution === true,
  };
}

async function assertEmployeeInCompany(employeeId: string, companyId: string): Promise<void> {
  const rows = (await sql`
    SELECT id FROM payroll_employees
    WHERE id = ${employeeId}::uuid AND company_id = ${companyId}::uuid
  `) as Row[];
  if (rows.length === 0) {
    throw new Error(`Payroll employee ${employeeId} not found in company`);
  }
}

export { EmployeeComponentRefused };

/** A user in two companies sees both through RLS and the foreign key is not tenant-aware, so only this predicate holds. */
export async function assertComponentInCompany(componentId: string, companyId: string): Promise<void> {
  const rows = isUuidParam(componentId) ? (await sql`
    SELECT id FROM payroll_components
    WHERE id = ${componentId}::uuid AND company_id = ${companyId}::uuid
  `) as Row[] : [];
  if (rows.length === 0) throw new EmployeeComponentRefused('That pay component was not found in this company');
}

/**
 * A calendar day travels as a plain `YYYY-MM-DD` string from the caller to the column. A `Date` has a zone
 * and `toISOString()` reports it in UTC, which stored a local-midnight date one day early east of UTC.
 */
function dayOf(value: string, field: string): string {
  // A string only: RegExp.exec would read ['2026-03-01'] as its text, and the array would then be bound as the date.
  const day = typeof value === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(value) : null;
  let real = false;
  if (day && +day[1]! >= 1) {
    // setUTCFullYear, not Date.UTC: Date.UTC reads years 0-99 as 1900-1999. Same rule as isRealCalendarDate.
    const dt = new Date(0);
    dt.setUTCFullYear(+day[1]!, +day[2]! - 1, +day[3]!);
    real = dt.getUTCFullYear() === +day[1]! && dt.getUTCMonth() === +day[2]! - 1 && dt.getUTCDate() === +day[3]!;
  }
  if (!real) throw new EmployeeComponentRefused(`${field} must be a real date (YYYY-MM-DD)`);
  return value;
}

/**
 * Assign a component. The dates are plain 'YYYY-MM-DD' strings (#1057). Under the company's payroll-approval lock
 * (taken first, as approval, End and Edit dates take it), so no run is approved while an assignment appears; audited
 * with `actor` in the same transaction (payrollComponentAudit), so the approval gate sees it. `percentOfRfi` (RF, a fraction
 * 0-1) makes the row a share of retirement-funding income, costed per run (rfi.ts): amount must then be 0, and only a
 * retirement contribution (4001 / 4003 / 4006 deduction, 3817 / 3825 / 3828 earning) may carry it (judgePercentOfRfi).
 * `dbMemberCategoryFactor` (DBF, a fraction 0-1) makes it an employer's defined-benefit contribution valued per para 12D(3)
 * in each run (definedBenefitFund.ts): amount = what the employer pays the fund (0 or more), recurring, 3817 / 3825 only,
 * never with percentOfRfi (judgeDbFactor), one live row per fund kind (refuseSecondDbFactorRow, 409); `dbMemberRetired`
 * (only with a factor) makes it a para 12D(6) member. Setting
 * one is refused to a platform-admin Login-as session (R-032; assertNotImpersonating, before any read or write): the factor
 * is a tax valuation input taken from the fund's certificate, recorded under the name of the person who set it.
 */
export async function assignComponentToEmployee(
  companyId: string,
  employeeId: string,
  componentId: string,
  amount: number,
  effectiveFrom: string,
  effectiveTo: string | undefined,
  isRecurring: boolean,
  actor: ComponentChangeActor,
  percentOfRfi: number | null = null,
  dbMemberCategoryFactor: unknown = null,
  dbMemberRetired: unknown = false,
): Promise<EmployeeComponentAssignment> {
  if (dbMemberCategoryFactor !== null) await assertNotImpersonating();
  if (typeof dbMemberRetired !== 'boolean') throw new EmployeeComponentRefused('dbMemberRetired must be true or false.');
  if (dbMemberRetired && dbMemberCategoryFactor === null) throw new EmployeeComponentRefused('dbMemberRetired goes only with a dbMemberCategoryFactor.');
  const effectiveFromStr = dayOf(effectiveFrom, 'effectiveFrom');
  // Once-off → auto-cap effective_to at end of effective_from's month so the
  // assignment dies after the period it was captured for. Caller-supplied
  // effectiveTo wins if provided.
  // Only undefined or null mean "no end date": 0, false or '' are refused, not read as none.
  const effectiveToStr = effectiveTo !== undefined && effectiveTo !== null
    ? dayOf(effectiveTo, 'effectiveTo')
    : isRecurring
    ? null
    : endOfMonthIso(Number(effectiveFromStr.slice(0, 4)), Number(effectiveFromStr.slice(5, 7)));
  if (!isRecurring) refuseOnceOffSpan(effectiveFromStr, effectiveToStr);

  return withTransaction(async (tx) => {
    await lockCompanyPayrollForComponentChange(tx, companyId);
    await assertEmployeeInCompany(employeeId, companyId);
    await assertComponentInCompany(componentId, companyId);
    await assertComponentAssignableAtFrequency(companyId, employeeId, componentId); // wave 6 FQc, §0a.11 (FW1: a 3801 only)
    await judgeFundAssignment(tx, companyId, componentId);
    // DBF before RF: a factor beside a percentage is refused as that pair, whatever the percentage says.
    if (dbMemberCategoryFactor !== null) await judgeDbFactor(tx, companyId, componentId, { factor: dbMemberCategoryFactor, percentOfRfi, amount, isRecurring });
    if (percentOfRfi !== null) await judgePercentOfRfi(tx, companyId, componentId, percentOfRfi, amount, isRecurring);
    await refuseAssignmentWrite(tx, companyId, { employeeId, componentId, from: effectiveFromStr, to: effectiveToStr, recurring: isRecurring, dbFactor: dbMemberCategoryFactor !== null });
    if (dbMemberCategoryFactor !== null) await refuseSecondDbFactorRow(tx, companyId, { employeeId, componentId, from: effectiveFromStr, to: effectiveToStr });

    log.info('Assigning component to employee', { companyId, employeeId, componentId, isRecurring }, 'payrollEmployeeComponentService');

    const rows = (await tx`
      INSERT INTO payroll_employee_components (
        employee_id, component_id, amount, effective_from, effective_to, is_recurring, supersede_inferred, percent_of_rfi,
        db_member_category_factor, db_member_retired
      ) VALUES (
        ${employeeId}::uuid,
        ${componentId}::uuid,
        ${amount},
        ${effectiveFromStr},
        ${effectiveToStr},
        ${isRecurring},
        FALSE, -- written by this release: superseded_at decides (migration 953)
        ${percentOfRfi},
        ${dbMemberCategoryFactor === null ? null : Number(dbMemberCategoryFactor)}::numeric,
        ${dbMemberRetired}
      )
      RETURNING *
    `) as Row[];

    if (!rows[0]) throw new Error('INSERT returned no row');
    await auditComponentChange(tx, companyId, String(rows[0].id), null,
      { from: effectiveFromStr, to: effectiveToStr, recurring: isRecurring }, 'assign', actor);
    return mapAssignment(rows[0]);
  });
}

/**
 * End an assignment (the profile's End, DELETE …/components, MCP end_employee_component). Returns whether a row was
 * actually ended: a stale, mistyped or foreign `assignmentId` matches nothing in the company and changes nothing, and
 * a caller that reported success on that would tell an agent an old salary had been ended while it stayed live.
 *
 * The rules and guards are Edit dates' (changeAssignmentDates, payrollComponentDateEdit): End only shortens; an
 * assignment no paid run read is CANCELLED (voided) when it is a once-off, when `effectiveTo` is before its start, or
 * when `cancel` is asked; refused for a voided row, a cancel of a paid row, or a change to what a paid run paid.
 * Audited with `actor`.
 */
export async function endEmployeeComponent(
  companyId: string,
  assignmentId: string,
  effectiveTo: string,
  actor: ComponentChangeActor,
  opts: { cancel?: boolean } = {},
): Promise<boolean> {
  return changeAssignmentDates(
    companyId, assignmentId, { kind: 'end', to: dayOf(effectiveTo, 'effectiveTo'), cancel: opts.cancel === true }, actor,
  );
}

/** The once-off `assignmentId` names, when it is cancelled (voided, never paid): what the writer is told. Else null. */
export async function cancelledOnceOff(companyId: string, assignmentId: string): Promise<{ componentName: string; amount: number } | null> {
  const row = ((await sql`
    SELECT pc.name, pec.amount
      FROM payroll_employee_components pec
      JOIN payroll_employees e ON e.id = pec.employee_id AND e.company_id = ${companyId}::uuid
      JOIN payroll_components pc ON pc.id = pec.component_id
     WHERE pec.id = ${assignmentId}::uuid AND pec.is_recurring = FALSE AND pec.effective_to < pec.effective_from
  `) as DbRow[])[0];
  return row ? { componentName: String(row.name), amount: Number(row.amount) } : null;
}

export async function listEmployeeComponentAssignments(
  companyId: string,
  employeeId: string,
): Promise<EmployeeComponentAssignmentWithMeta[]> {
  await assertEmployeeInCompany(employeeId, companyId);

  const rows = (await sql`
    SELECT
      pec.id, pec.employee_id, pec.component_id, pec.amount,
      pec.effective_from, pec.effective_to, pec.is_recurring, pec.percent_of_rfi, pec.employer_fund_as_cash,
      pec.db_member_category_factor, pec.db_member_retired, pec.db_fund_member_contribution, pec.cancelled_after,
      pc.name AS component_name, btrim(pc.sars_source_code) AS sars_source_code,
      pc.component_type,
      pc.is_active AS component_active,
      pc.is_taxable
    FROM payroll_employee_components pec
    JOIN payroll_components pc ON pc.id = pec.component_id AND pc.company_id = ${companyId}::uuid
    WHERE pec.employee_id = ${employeeId}::uuid
    ORDER BY pec.effective_from DESC, pc.name
  `) as Row[];

  return rows.map(r => ({
    ...mapAssignment(r),
    componentName: String(r.component_name),
    componentType: String(r.component_type),
    sarsSourceCode: String(r.sars_source_code),
    componentActive: Boolean(r.component_active),
    cancelled: r.cancelled_after != null,
    isTaxable: Boolean(r.is_taxable),
  }));
}
