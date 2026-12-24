import { sql } from '@/lib/neon';
import type { DbRow } from '@/lib/neon';
import { log } from '@/lib/logger';
import { fmtDate } from '@/lib/fmtDate';
import { LEAVER_ROW_HAS_SUCCESSOR_SQL, onceOffSuccessorApportionedSql } from './payrollLeaverSuccessor';
import type { PayrollComponent, EmployeeComponent, QuantityUnit } from './payrollTypes';
import { paidOutsidePayrollRefusal } from './retirementFund';
import { onceOffsHeldFromRun } from './payrollOnceOffHold';
import { stillReadAt } from './payrollCancelledOnceOff';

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
 * voided row (ends before it starts) is never read. On a weekly or fortnightly run (`periodStart`) a once-off is read
 * when its window overlaps the run's days and no other run holds it (payrollOnceOffOwner, payrollOnceOffHold).
 */
export async function getEmployeeComponents(
  employeeId: string,
  companyId: string,
  asOf: string,
  /** A weekly or fortnightly run's first day (wave 6 FQc). Absent: a monthly run, whose once-offs are read by its month. */
  periodStart?: string,
): Promise<EmployeeComponent[]> {
  const read = await componentsBeforeHolds(employeeId, companyId, asOf, periodStart);
  // A once-off another run holds is that run's (payrollOnceOffHold); a monthly run yields to weekly and fortnightly ones.
  const onceOffs = read.filter((c) => !c.isRecurring).map((c) => c.assignmentId!);
  const self = periodStart === undefined ? null : { start: periodStart, end: asOf };
  const held = await onceOffsHeldFromRun(companyId, employeeId, self, onceOffs, undefined, asOf);
  return read.filter((c) => !held.has(c.assignmentId!));
}

/** The same rows by their windows alone, the once-offs other runs hold included: what a run could read. */
export async function componentsBeforeHolds(
  employeeId: string, companyId: string, asOf: string, periodStart?: string,
): Promise<EmployeeComponent[]> {
  // The run's first day and read date: a replaced once-off is read only when its successor is apportioned in this run (R8).
  const replacedApportioned = onceOffSuccessorApportionedSql(periodStart ?? `${asOf.slice(0, 8)}01`, asOf);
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
      AND pec.effective_from <= ${asOf}::date
      AND ${stillReadAt('pec', asOf)}
      AND (pec.effective_to IS NULL OR pec.effective_to >= pec.effective_from)
      AND (
        pec.effective_to IS NULL OR pec.effective_to >= ${asOf}::date
        -- A leaver's recurring row ending on their end date INSIDE the band (the 27th to the month end) pays the whole
        -- last month, as before this release (Hein 2026-11-02), unless a live row of the same component replaces it
        -- from the next day: a recurring one, or any one when a package cut this row (superseded_at: the package's
        -- once-off is the replacement), or any one when both rows are pre-953 (the old neighbour rule; payPackageSupersede
        -- sets superseded_at here when it removes that successor). A hand-entered once-off after 953, a cancelled
        -- replacement or another component does not.
        -- A row this skips is flagged as ending by the pro-rata guard, which asks this reader what it paid.
        OR (
          pec.is_recurring AND pec.effective_to = pe.end_date
          AND pec.effective_to >= (date_trunc('month', ${asOf}::date) + INTERVAL '26 days')::date
          -- One predicate with the ended-rows reader (payrollLeaverSuccessor; review #1901 round 3).
          AND NOT ${sql.unsafe(LEAVER_ROW_HAS_SUCCESSOR_SQL)}
        )
        OR (
          pec.is_recurring = FALSE
          -- Monthly (no run start): dated in the month. Weekly and fortnightly: the window overlaps the run's days.
          AND ((${periodStart ?? null}::date IS NULL AND pec.effective_from >= date_trunc('month', ${asOf}::date)::date)
               OR pec.effective_to >= ${periodStart ?? null}::date)
          -- A once-off a recurring successor replaces is still read when that successor is apportioned (it pays only its share
          -- of the month; review #1901 R6-M2).
          AND (pec.superseded_at IS NULL OR ${sql.unsafe(replacedApportioned)})
          AND NOT (pec.supersede_inferred AND NOT ${sql.unsafe(replacedApportioned)} AND EXISTS (
            SELECT 1 FROM payroll_employee_components nxt
            WHERE nxt.id <> pec.id
              AND nxt.employee_id = pec.employee_id
              AND nxt.component_id = pec.component_id
              AND nxt.supersede_inferred
              AND nxt.effective_from = pec.effective_to + 1
              AND (nxt.effective_to IS NULL OR nxt.effective_to >= nxt.effective_from)
          ))
        )
      )
      AND pc.is_active = TRUE
    ORDER BY pc.component_type, pc.name
  `) as Row[];

  return rows.map(mapEmployeeComponent);
}

/**
 * W29 (wave 7 PRA): the recurring earnings of the employee (in this company) with a plain amount that ended in the
 * period [periodStart, asOf), including one that ends after the employee's last day (apportioned to that day by
 * apportionRecurringRows; review #1901 R5: it was paid R0). A leaver's own row (ending ON the employee's end date) is read here only
 * on a weekly or fortnightly run (`leaverRowAnyDay`; review #1901 R3-L3: paid whole), unless it is replaced the next day
 * (LEAVER_ROW_HAS_SUCCESSOR_SQL, the same predicate the last-day reader applies). On a monthly run it is never read here
 * (coordinator ruling on #1901, 2026-11-26, option B; ruling 19 "own rows keep today's behaviour"; Hein 2026-11-02): in the
 * 27th-to-month-end band the last-day reader pays it in full; before the band it is not paid, as on master, and the user
 * enters the part month by hand (review R2-M1, which paid it whole on any day, is reverted: it paid that hand pro-rata twice). The last-day reader (above) also reads a leaver row in the band: the run keeps
 * one reading of each row (payrollRecurringShareRead). A row a package cut is read too (review R2-M2): its days are paid
 * by its share, and a package once-off beside it is a share beside a once-off, refused until acknowledged.
 */
export async function recurringEarningsEndedInPeriod(
  employeeId: string, companyId: string, periodStart: string, asOf: string, leaverRowAnyDay: boolean,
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
      AND pec.is_recurring = TRUE
      AND pc.is_active = TRUE
      AND pc.component_type = 'earning'
      AND pec.quantity IS NULL AND pec.percent_of_rfi IS NULL AND pec.db_member_category_factor IS NULL
      AND pec.effective_to >= pec.effective_from
      AND pec.effective_to >= ${periodStart}::date
      AND pec.effective_to < ${asOf}::date
      -- A row ending AFTER the employee's last day (still inside the period) is read too and apportioned to the last day, as the
      -- same row left open-ended is by the last-day reader (review #1901 R5: it paid R0). A row starting after the last day is dropped
      -- by apportionRecurringRows and flagged by the guard.
      -- Ending before the employee started is outside employment (review #1901 M7): never read, never printed as 0 days.
      AND pec.effective_to >= pe.start_date
      -- A leaver's own row: never on a monthly run (option B, see above); on a weekly or fortnightly one unless it is
      -- replaced the next day, exactly as the last-day reader decides (payrollLeaverSuccessor).
      AND NOT (pe.end_date IS NOT NULL AND pec.effective_to = pe.end_date
               AND (NOT ${leaverRowAnyDay}::boolean OR ${sql.unsafe(LEAVER_ROW_HAS_SUCCESSOR_SQL)}))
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
