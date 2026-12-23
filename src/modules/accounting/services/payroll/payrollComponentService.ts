import { sql } from '@/lib/neon';
import type { DbRow } from '@/lib/neon';
import { log } from '@/lib/logger';
import { fmtDate } from '@/lib/fmtDate';
import { endedRowSql, lastDayRowSql } from './payrollRunRowsSql';
import type { PayrollComponent, EmployeeComponent, QuantityUnit } from './payrollTypes';
import { paidOutsidePayrollRefusal } from './retirementFund';

type Row = DbRow;

export function mapComponent(r: Row): PayrollComponent {
  return {
    id: String(r.id),
    name: String(r.name),
    sarsSourceCode: String(r.sars_source_code),
    componentType: String(r.component_type) as PayrollComponent['componentType'],
    isTaxable: Boolean(r.is_taxable),
    isUifApplicable: Boolean(r.is_uif_applicable),
    isSdlApplicable: Boolean(r.is_sdl_applicable),
    paidOutsidePayroll: r.paid_outside_payroll === true,
    // Migration 975; absent before it (false).
    countsAsRfi: r.counts_as_rfi === true,
  };
}

export async function listComponents(companyId: string): Promise<PayrollComponent[]> {
  const rows = (await sql`
    SELECT * FROM payroll_components
    WHERE company_id = ${companyId}::uuid AND is_active = TRUE
    ORDER BY component_type, name
  `) as Row[];
  return rows.map(mapComponent);
}

/**
 * The employee's components a run (or the termination base) reads on `asOf`, a calendar day 'YYYY-MM-DD', bound as
 * given: no Date, so no zone can move it. A pay run passes payrollRunReadDate(period), the last day of its period.
 *
 * A row is read when its window covers `asOf`. A once-off (is_recurring false) is also read when its window starts in
 * `asOf`'s month and ends before `asOf` (10-27 November, the 28th alone, weekly overtime), unless a supersede cut it:
 * superseded_at, set by payPackageService (migration 953). A neighbouring row is NOT read as a supersede: contiguous
 * once-offs are all paid. Except between rows that existed before 953 (supersede_inferred): there the old rule holds,
 * a live pre-953 row of the same component starting the day after a pre-953 once-off ends supersedes it. End on a never-paid once-off voids it (payrollComponentDateEdit). A window that began in
 * an earlier month and ends before `asOf` is not read again: it was paid in the month whose last day it covered. A
 * leaver's recurring row ending on their end date between the 27th and the month end is read in that month (the last
 * month pays in full, Hein), unless a live row of the same component follows it the next day that is recurring, or
 * any such row when a package cut the leaver row (superseded_at) or both rows are pre-953 (supersede_inferred: the old
 * neighbour rule; a package apply that later removes that successor records superseded_at on the leaver row). A
 * voided row (ends before it starts) is never read. The predicate is payrollRunRowsSql.lastDayRowSql, which the
 * pay-frequency guard shares.
 */
export async function getEmployeeComponents(
  employeeId: string,
  companyId: string,
  asOf: string,
  /**
   * The run's first day (wave 6 FQc): a once-off dated from it to `asOf` is the run's. Absent = the first of `asOf`'s
   * month, which is a monthly run's first day, so a monthly run reads as it always did. A weekly or fortnightly run
   * passes its own start, so each run of a month pays only the once-offs dated in its own period, each once.
   */
  periodStart?: string,
  /** False: also the rows a weekly or fortnightly run leaves out (payrollPaidAtOldFrequency asks what a past run's rows come to). */
  leavesOut = periodStart !== undefined,
): Promise<EmployeeComponent[]> {
  const rows = (await sql`
    SELECT
      pec.id AS assignment_id, pec.amount, pec.is_recurring, pec.quantity, pec.quantity_unit, pec.rate_multiplier, pec.percent_of_rfi, pec.employer_fund_as_cash, pec.db_member_category_factor, pec.db_member_retired, pec.db_fund_member_contribution,
      pec.effective_from, pec.effective_to,
      pc.id, pc.name, pc.sars_source_code, pc.component_type,
      pc.is_taxable, pc.is_uif_applicable, pc.is_sdl_applicable, pc.paid_outside_payroll, pc.counts_as_rfi
    FROM payroll_employee_components pec
    JOIN payroll_components pc ON pc.id = pec.component_id
    JOIN payroll_employees pe ON pe.id = pec.employee_id
    WHERE pec.employee_id = ${employeeId}::uuid
      AND pe.company_id = ${companyId}::uuid
      AND ${sql.unsafe(lastDayRowSql(periodStart ?? `${asOf.slice(0, 8)}01`, asOf, leavesOut))}
    ORDER BY pc.component_type, pc.name
  `) as Row[];

  return rows.map(mapEmployeeComponent);
}

/**
 * W29 (wave 7 PRA): the recurring earnings of the employee (in this company) with a plain amount that ended in the
 * period [periodStart, asOf), including one that ends after the employee's last day (apportioned to that day by
 * apportionRecurringRows; review #1901 R5: it was paid R0). A leaver's own row (ending ON the employee's end date) is read here only
 * on a weekly or fortnightly run (`leaverRowAnyDay`; review #1901 R3-L3: paid whole), unless it is replaced the next day
 * (LEAVER_ROW_HAS_SUCCESSOR_SQL, the same predicate the last-day reader applies). Such a run reads no row a final run at the employee's
 * old frequency already paid to its last day (paidAtOldFrequencySql, wave 7 FW2). On a monthly run a leaver's row is never read here
 * (coordinator ruling on #1901, 2026-11-26, option B; ruling 19 "own rows keep today's behaviour"; Hein 2026-11-02): in the
 * 27th-to-month-end band the last-day reader pays it in full; before the band it is not paid, as on master, and the user
 * enters the part month by hand (review R2-M1, which paid it whole on any day, is reverted: it paid that hand pro-rata twice). The last-day reader (above) also reads a leaver row in the band: the run keeps
 * one reading of each row (payrollRecurringShareRead). A row a package cut is read too (review R2-M2): its days are paid
 * by its share, and a package once-off beside it is a share beside a once-off, refused until acknowledged. The predicate is
 * payrollRunRowsSql.endedRowSql, shared with the pay-frequency guard.
 */
export async function recurringEarningsEndedInPeriod(
  employeeId: string, companyId: string, periodStart: string, asOf: string, leaverRowAnyDay: boolean, leavesOut = leaverRowAnyDay,
): Promise<EmployeeComponent[]> {
  const rows = (await sql`
    SELECT
      pec.id AS assignment_id, pec.amount, pec.is_recurring, pec.quantity, pec.quantity_unit, pec.rate_multiplier, pec.percent_of_rfi, pec.employer_fund_as_cash, pec.db_member_category_factor, pec.db_member_retired, pec.db_fund_member_contribution,
      pec.effective_from, pec.effective_to,
      pc.id, pc.name, pc.sars_source_code, pc.component_type,
      pc.is_taxable, pc.is_uif_applicable, pc.is_sdl_applicable, pc.paid_outside_payroll, pc.counts_as_rfi
    FROM payroll_employee_components pec
    JOIN payroll_components pc ON pc.id = pec.component_id AND pc.company_id = ${companyId}::uuid
    JOIN payroll_employees pe ON pe.id = pec.employee_id AND pe.company_id = ${companyId}::uuid
    WHERE pec.employee_id = ${employeeId}::uuid
      AND ${sql.unsafe(endedRowSql(periodStart, asOf, leaverRowAnyDay, leavesOut))}
    ORDER BY pc.name, pec.effective_from
  `) as Row[];
  return rows.map(mapEmployeeComponent);
}

/** One payroll_employee_components row joined to its component, as the run reads it (getEmployeeComponents, W29's ending rows). */
export function mapEmployeeComponent(r: Row): EmployeeComponent {
  return {
    component: mapComponent(r),
    amount: Number(r.amount),
    isRecurring: r.is_recurring !== false,
    assignmentId: String(r.assignment_id),
    quantity: r.quantity == null ? null : Number(r.quantity),
    quantityUnit: r.quantity_unit == null ? null : (String(r.quantity_unit) as QuantityUnit),
    rateMultiplier: r.rate_multiplier == null ? null : Number(r.rate_multiplier),
    // A percent row's amount is 0 in the table: the run costs it on the line's RFI (payrollRunComponents.withRfiCosted).
    percentOfRfi: r.percent_of_rfi == null ? null : Number(r.percent_of_rfi),
    // DBF: amount is what the employer pays the fund; the run values the fringe X per para 12D(3) (definedBenefitFund.ts).
    ...(r.db_member_category_factor == null ? {} : { dbMemberCategoryFactor: Number(r.db_member_category_factor) }),
    ...(r.db_member_retired === true ? { dbMemberRetired: true } : {}),
    ...(r.db_fund_member_contribution === true ? { dbFundMemberContribution: true } : {}),
    // RF opt-out: an assignment migration 975 found keeps the cash treatment (employerContributions.ts).
    ...(r.employer_fund_as_cash === true ? { employerFundAsCash: true } : {}),
    // W29: the window, so the run can apportion a row starting or ending inside employment (payrollRecurringShare).
    ...(r.effective_from == null ? {} : { effectiveFrom: fmtDate(r.effective_from), effectiveTo: r.effective_to == null ? null : fmtDate(r.effective_to) }),
  };
}

/** `paid_outside_payroll` on a component that cannot carry it (the route answers 400 with the message). */
export class PaidOutsidePayrollRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PaidOutsidePayrollRefusedError';
  }
}

/** A new component: earnings and deductions only, the types the calculator processes (employer contributions are refused). */
export async function createComponent(
  companyId: string,
  // DBF: fundType is stored (fund_type, 1014) for an employer fund contribution, as componentRfiRefusal judged it.
  data: Omit<PayrollComponent, 'id' | 'componentType'> & { componentType: 'earning' | 'deduction'; fundType?: 'defined_contribution' | 'defined_benefit' },
): Promise<PayrollComponent> {
  // A boolean or absent: anything else ("true", 1) would read as false and the contribution come out of net pay.
  const flag: unknown = data.paidOutsidePayroll;
  if (flag !== undefined && typeof flag !== 'boolean') throw new PaidOutsidePayrollRefusedError('paidOutsidePayroll must be true or false.');
  const paidOutsidePayroll = flag === true;
  const refused = paidOutsidePayroll ? paidOutsidePayrollRefusal(data.componentType, data.sarsSourceCode) : null;
  if (refused) throw new PaidOutsidePayrollRefusedError(refused);
  log.info('Creating payroll component', { companyId, name: data.name }, 'payrollComponentService');
  const rows = (await sql`
    INSERT INTO payroll_components (
      company_id, name, sars_source_code, component_type,
      is_taxable, is_uif_applicable, is_sdl_applicable, paid_outside_payroll, counts_as_rfi, fund_type
    ) VALUES (
      ${companyId}::uuid, ${data.name}, ${data.sarsSourceCode}, ${data.componentType},
      ${data.isTaxable}, ${data.isUifApplicable}, ${data.isSdlApplicable}, ${paidOutsidePayroll}, ${data.countsAsRfi === true}, ${data.fundType ?? null}
    )
    RETURNING *
  `) as Row[];
  if (!rows[0]) throw new Error('INSERT returned no row');
  return mapComponent(rows[0]);
}
