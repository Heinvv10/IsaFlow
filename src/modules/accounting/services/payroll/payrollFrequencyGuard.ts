/**
 * What a weekly or fortnightly run refuses this wave (wave 6 FQc), judged at calculate before any write (and, for the
 * terms, where they are assigned: assertFrequencyTermsAssignable).
 *  - Loans (an active loan, or a 3801 low-interest loan benefit component) on a weekly or fortnightly employee: §0a.11
 *    (Hein 2026-11-16) and ruling C (Hein 2026-12-14, wave 7 FW2): a loan's schedule is monthly; a per-pay-period
 *    schedule is a wave 8 item. 400, naming the employees. Fringe benefits (a vehicle or travel record, a 3810, a 3817 /
 *    3825 / 3828, a 3701, a percent-of-RFI fund row) are costed per period since wave 7 FW1 (engine 23;
 *    fringeBenefits.ts), regular-pay directives (IRP3(b)/(c)) since FW2 (engine 24; directiveRegularPay.ts).
 *  - Any other 38xx earning assigned by hand (a 3802 included: the vehicle belongs on the employee profile): the engine
 *    marks only NON_CASH_WHEN_ASSIGNED non-cash, so the line would pay the benefit out as cash (wave 7 FW2). 400.
 *  - An off-cycle run at a weekly or fortnightly frequency: off-cycle runs are monthly only (coordinator ruling, review
 *    #1575 M1; OC). 400. payrollRunOrder's key relies on it: a monthly off-cycle run never sits among a month's weeks.
 *  - A run whose EMP201 month is not its pay date's month: employees' tax is declared for the month it is deducted in
 *    (Fourth Schedule para 2(1)); the run's period_year/month must be its pay date's. 409.
 *  - An employee whose tax year already has a final line at another frequency: n and F would mix two frequencies, so
 *    the frequency changes at the start of a tax year (spec §4 FQc). 409. Every frequency, monthly included: an
 *    employee moved from weekly to monthly mid-year is refused on the monthly run too.
 * Each is a PayFrequencyRefusedError, answered beside the run-kind refusal (apiRunKindUnsupported: 400 or 409 by
 * `status`, code PAY_FREQUENCY_REFUSED; MCP: payrollRefusalCodes), before any write.
 */
import { sql } from '@/lib/neon';
import { EmployeeComponentRefused } from './payrollEmployeeComponentRefused';
import type { DbRow, TxSql } from '@/lib/neon';
import { payRunFinalSql } from './payRunFinalSql';
import type { RunKindReason } from './payrollRunKindGuard';
import { NON_CASH_WHEN_ASSIGNED } from './employerContributions';
import { VEHICLE_CODE } from './fringeBenefits';
import { emp201MonthOf, payDateOf } from './payFrequencyPeriods';
import { PAYE_TAX_YEAR_START_MONTH } from '@/modules/accounting/utils/payeTaxYear';
import { getTaxYear } from './taxTables';
import type { PayFrequency, PayrollPeriod } from './payrollTypes';
import { dateColumnOf, payFrequencyOf, runPeriodOf } from './payrollFrequency';
import { payrollRunReadDate } from './payrollRunReadDate';
import { employeeName, frequencyStraddles, straddleReasons } from './payrollFrequencyStraddle';
import { formatDay, formatDayRange } from './payrollPayWeek';
import { anyRunRowSql, weeklyRunRowSql } from './payrollRunRowsSql';

export class PayFrequencyRefusedError extends Error {
  constructor(
    readonly status: 400 | 409, readonly reasons: RunKindReason[],
    /** PAY_PERIOD_OVERLAP: the run's dates overlap another regular run of its frequency (review #1575 G6).
     *  FREQUENCY_CHANGE_STRADDLE: an employee's first run at a new frequency pays days twice or leaves days unpaid (FQd). */
    readonly code: 'PAY_FREQUENCY_REFUSED' | 'PAY_PERIOD_OVERLAP' | 'FREQUENCY_CHANGE_STRADDLE' = 'PAY_FREQUENCY_REFUSED',
    /** Each reason is already a sentence for the user (FQd's writer and straddle copy): no "Refused:" frame. */
    plain = false,
  ) {
    super(plain ? reasons.map((r) => r.detail).join(' ') : `Refused: ${reasons.map((r) => r.detail).join('; ')}.`);
    this.name = 'PayFrequencyRefusedError';
  }
}

export function isPayFrequencyRefused(err: unknown): err is PayFrequencyRefusedError {
  return err instanceof PayFrequencyRefusedError;
}

/** The low-interest loan benefit (3801): costed with loans, on monthly rules only until a per-pay-period loan schedule (wave 8). */
const LOAN_BENEFIT_CODE = '3801';

const names = (v: unknown): string => (Array.isArray(v) ? v.map(String).join(', ') : '');

/** The rows judged: those a run for [from, readDate] reads, or (no readDate) those any run starting on or after `from` can. */
export interface TermsWindow { from: string; readDate?: string }

/**
 * The employees (of `employeeIds`, this company's) with terms a weekly or fortnightly run cannot cost, in the window:
 * by kind, their employee numbers. Also the pay-frequency writer's terms check (wave 6 FQd, coordinator ruling: the
 * writer refuses exactly what calculate refuses). The rows are the run's own (payrollRunRowsSql, its readers' predicate).
 */
export async function unsupportedTerms(companyId: string, employeeIds: string[], window: TermsWindow): Promise<DbRow> {
  const read = window.readDate ? weeklyRunRowSql(window.from, window.readDate) : anyRunRowSql(window.from);
  const rows = (await sql`
    WITH people AS (
      SELECT e.id, e.employee_number FROM payroll_employees e
       WHERE e.company_id = ${companyId}::uuid AND e.id = ANY(${employeeIds}::uuid[])
    ), held AS (
      SELECT p.employee_number, pc.component_type, regexp_replace(pc.sars_source_code, '\\s', '', 'g') AS code
        FROM people p
        JOIN payroll_employees pe ON pe.id = p.id AND pe.company_id = ${companyId}::uuid
        JOIN payroll_employee_components pec ON pec.employee_id = p.id
        JOIN payroll_components pc ON pc.id = pec.component_id AND pc.company_id = ${companyId}::uuid
       WHERE ${sql.unsafe(read)}
    )
    SELECT
      -- FW1 lifted the fringe clause, FW2 the directives clause; a 3801 component is the loan benefit, refused with loans.
      (SELECT array_agg(DISTINCT employee_number) FROM held WHERE code = '3801') AS loan_benefit,
      -- FW2: a 38xx earning the engine does not mark non-cash would be paid out as cash (isCashFringeEarning, the same rule).
      (SELECT array_agg(DISTINCT employee_number) FROM held
        WHERE component_type = 'earning' AND code ~ '^38[0-9]{2}$' AND code <> ALL(${[LOAN_BENEFIT_CODE, ...NON_CASH_WHEN_ASSIGNED]}::text[])
      ) AS cash_benefit,
      (SELECT array_agg(DISTINCT employee_number) FROM held WHERE component_type = 'earning' AND code = ${VEHICLE_CODE}) AS vehicle_benefit,
      (SELECT array_agg(DISTINCT p.employee_number) FROM people p JOIN payroll_loans pl
          ON pl.employee_id = p.id AND pl.company_id = ${companyId}::uuid AND pl.status = 'active') AS loans
  `) as DbRow[];
  return rows[0] ?? {};
}

/** Every refusal of a loan term for a weekly or fortnightly employee says this (Hein ruling C, wave 7 FW2). */
export const LOANS_NOT_SUPPORTED = "loans aren't supported for weekly or fortnightly pay yet";
/** Every refusal of a hand-entered 38xx the engine would pay out as cash says this (wave 7 FW2). */
export const CASH_BENEFIT_NOT_SUPPORTED = "would be paid out as cash, so it can't be given on weekly or fortnightly pay yet";

function termsReasons(row: DbRow, periodStart: string): RunKindReason[] {
  const reasons: RunKindReason[] = [];
  const say = (what: string, v: unknown) => {
    if (names(v)) reasons.push({ clause: 'frequency_terms', detail: `employees ${names(v)} have ${what}, and ${LOANS_NOT_SUPPORTED}` });
  };
  say('a 3801 low-interest loan benefit component', row.loan_benefit);
  say('an active loan', row.loans);
  if (names(row.cash_benefit)) {
    reasons.push({ clause: 'frequency_terms', detail: `employees ${names(row.cash_benefit)} have a hand-entered fringe benefit (a 38xx code) that `
      + `${CASH_BENEFIT_NOT_SUPPORTED}: end it before this pay period starts on ${formatDay(periodStart)}`
      + (names(row.vehicle_benefit) ? `, and record the company vehicle (${VEHICLE_CODE}) of ${names(row.vehicle_benefit)} on the employee profile` : '') });
  }
  return reasons;
}

/** What the guard reads of a run. `runKind` absent: regular. */
export interface FrequencyRun { frequency: PayFrequency; period: PayrollPeriod; runDate: string | null; runKind?: string; runId?: string }

/** A payroll_run_headers row (SELECT * shape) as the guard reads it: the one mapping calculate and its MCP dry run share. */
export function frequencyRunOf(row: Record<string, unknown>): FrequencyRun | null {
  const frequency = payFrequencyOf(row.pay_frequency);
  if (frequency === 'unsupported') return null;
  return {
    frequency, period: runPeriodOf(row), runDate: dateColumnOf(row.run_date), runKind: String(row.run_kind ?? 'regular'),
    ...(row.id == null ? {} : { runId: String(row.id) }),
  };
}

/**
 * A regular weekly or fortnightly run whose dates overlap another calculated, non-cancelled regular run of the company at
 * the same frequency would pay the overlap twice, and no run can be removed once calculated (review #1575 G6). 409. The
 * first of two overlapping runs to be calculated is costed; the other is refused.
 */
async function refuseOverlappingRun(companyId: string, run: FrequencyRun, start: string, end: string): Promise<void> {
  if ((run.runKind ?? 'regular') !== 'regular') return;
  const rows = (await sql`
    SELECT to_char(h.period_start, 'YYYY-MM-DD') AS start, to_char(h.period_end, 'YYYY-MM-DD') AS stop
      FROM payroll_run_headers h
     WHERE h.company_id = ${companyId}::uuid AND h.pay_frequency = ${run.frequency} AND h.run_kind = 'regular'
       AND h.status <> 'cancelled' AND h.id IS DISTINCT FROM ${run.runId ?? null}::uuid
       AND daterange(h.period_start, h.period_end, '[]') && daterange(${start}::date, ${end}::date, '[]')
       -- Calculated runs only: a draft never calculated pays nobody and, with no cancel path, must not block (as G1).
       AND EXISTS (SELECT 1 FROM payroll_run_lines l WHERE l.run_id = h.id)
     ORDER BY h.period_start
  `) as DbRow[];
  if (rows.length === 0) return;
  throw new PayFrequencyRefusedError(409, [{ clause: 'pay_period_overlap', detail: `its dates ${start} to ${end} overlap the ${run.frequency} `
    + `run${rows.length > 1 ? 's' : ''} for ${rows.map((r) => `${String(r.start)} to ${String(r.stop)}`).join(', ')}: the overlap would be paid twice, `
    + 'so this run is not calculated' }], 'PAY_PERIOD_OVERLAP');
}

/** A run's dates: its own, or (monthly) its calendar month. */
function runDatesOf(period: PayrollPeriod): { start: string; end: string } {
  return { start: period.start ?? `${period.year}-${String(period.month).padStart(2, '0')}-01`, end: period.end ?? payrollRunReadDate(period) };
}

/**
 * An employee already paid, on a non-cancelled run of ANOTHER frequency, for days this run also pays: refused (409
 * PAY_PERIOD_OVERLAP), naming the employee and that run's dates. The mid-year frequency check sees one tax year only, so a
 * move from weekly to fortnightly at a tax-year boundary could otherwise pay the overlapping days twice (review #1575 r4).
 * A monthly run's dates are its calendar month.
 */
async function refuseOtherFrequencyOverlap(companyId: string, run: FrequencyRun, employeeIds: string[]): Promise<void> {
  if (employeeIds.length === 0) return;
  const { start, end } = runDatesOf(run.period);
  // An employee's frequency change (payrollFrequencyStraddle): judged first, on the employee's first run at this frequency.
  const settled = new Map<string, { from: string; to: string }>();
  if (run.runKind === undefined || run.runKind === 'regular') {
    const straddles = await frequencyStraddles(companyId, { id: run.runId ?? null, frequency: run.frequency, start, end }, employeeIds);
    const reasons = straddleReasons(straddles);
    if (reasons.length > 0) throw new PayFrequencyRefusedError(409, reasons, 'FREQUENCY_CHANGE_STRADDLE', true);
    // Exactly the days acknowledged (breaker #1622 M-C): an old-frequency run overlapping this one inside them passes.
    for (const x of straddles) if (x.kind === 'straddle' && x.acknowledged && x.overlap) settled.set(x.employeeId, x.overlap);
  }
  const rows = ((await sql`
    SELECT l.employee_id, e.first_name, e.last_name, h.pay_frequency, to_char(h.period_start, 'YYYY-MM-DD') AS start,
           to_char(h.period_end, 'YYYY-MM-DD') AS stop, to_char(GREATEST(h.period_start, ${start}::date), 'YYYY-MM-DD') AS o_from,
           to_char(LEAST(h.period_end, ${end}::date), 'YYYY-MM-DD') AS o_to
      FROM payroll_run_lines l
      JOIN payroll_run_headers h ON h.id = l.run_id
      JOIN payroll_employees e ON e.id = l.employee_id AND e.company_id = h.company_id
     WHERE h.company_id = ${companyId}::uuid AND h.pay_frequency <> ${run.frequency} AND h.status <> 'cancelled'
       AND h.id IS DISTINCT FROM ${run.runId ?? null}::uuid
       AND daterange(h.period_start, h.period_end, '[]') && daterange(${start}::date, ${end}::date, '[]')
       AND l.employee_id = ANY(${employeeIds}::uuid[])
     ORDER BY e.employee_number, h.period_start
  `) as DbRow[]).filter((r) => {
    const ok = settled.get(String(r.employee_id));
    return !(ok && String(r.o_from) >= ok.from && String(r.o_to) <= ok.to);
  });
  if (rows.length === 0) return;
  throw new PayFrequencyRefusedError(409, rows.map((r) => ({ clause: 'pay_period_overlap' as const,
    detail: `${employeeName(r)} is already paid for ${formatDayRange(String(r.start), String(r.stop))} on the ${String(r.pay_frequency)} run, `
      + `and this ${run.frequency} run pays ${formatDayRange(start, end)}: the days in both would be paid twice.` })), 'PAY_PERIOD_OVERLAP', true);
}

/** At calculate, before any write. `employeeIds`: the run's population. */
export async function assertFrequencyCostable(
  companyId: string,
  run: FrequencyRun,
  employeeIds: string[],
): Promise<void> {
  const { frequency, period } = run;
  if (frequency !== 'monthly' && run.runKind === 'off_cycle') {
    throw new PayFrequencyRefusedError(400, [{ clause: 'frequency_terms', detail: `it is an off-cycle run at a ${frequency} frequency: `
      + 'bonus and termination runs are monthly only' }]);
  }
  if (frequency !== 'monthly' && period.start && period.end) {
    await refuseOverlappingRun(companyId, run, period.start, period.end);
    const payDate = payDateOf(period, run.runDate) ?? period.end;
    const due = emp201MonthOf(payDate);
    if (due.year !== period.year || due.month !== period.month) {
      throw new PayFrequencyRefusedError(409, [{ clause: 'emp201_month', detail: `its pay date ${payDate} is not in its EMP201 month `
        + `${period.year}-${String(period.month).padStart(2, '0')}: a ${frequency} run is declared in the month it is paid (Fourth Schedule para 2(1))` }]);
    }
    const reasons = termsReasons(await unsupportedTerms(companyId, employeeIds, { from: period.start, readDate: payrollRunReadDate(period) }), period.start);
    if (reasons.length > 0) throw new PayFrequencyRefusedError(400, reasons);
  }
  // A mid-year change first: no acknowledgement of a straddle can make it payable (payrollFrequencyStraddle).
  await refuseMixedFrequencyYear(companyId, frequency, getTaxYear(period.month, period.year), employeeIds);
  await refuseOtherFrequencyOverlap(companyId, run, employeeIds);
}

/** A final line this tax year (by the run's EMP201 month) at another frequency: 409, change at the start of a tax year. */
export async function refuseMixedFrequencyYear(companyId: string, frequency: PayFrequency, taxYear: number, employeeIds: string[]): Promise<void> {
  const mixed = (await sql`
    SELECT array_agg(DISTINCT e.employee_number) AS numbers
      FROM payroll_run_lines l
      JOIN payroll_run_headers h ON h.id = l.run_id
      JOIN payroll_employees e ON e.id = l.employee_id AND e.company_id = h.company_id
     WHERE h.company_id = ${companyId}::uuid
       AND ${sql.unsafe(payRunFinalSql('h'))}
       AND h.pay_frequency <> ${frequency}
       AND make_date(h.period_year, h.period_month, 1) >= make_date(${taxYear - 1}::int, ${PAYE_TAX_YEAR_START_MONTH}::int, 1)
       AND make_date(h.period_year, h.period_month, 1) <= make_date(${taxYear}::int, 2, 1)
       AND l.employee_id = ANY(${employeeIds}::uuid[])
  `) as DbRow[];
  if (names(mixed[0]?.numbers)) {
    throw new PayFrequencyRefusedError(409, [{ clause: 'frequency_change', detail: `employees ${names(mixed[0]?.numbers)} were paid at `
      + `another frequency earlier in this tax year: change an employee's pay frequency at the start of a tax year` }]);
  }
}

/**
 * Where a term a weekly or fortnightly run cannot cost is written (a loan, a 3801 component, a 38xx paid as cash; FW2 lifted
 * directives): refused before the write, `why` completing the sentence, when the employee is not monthly. No-op for a monthly employee.
 */
export async function assertFrequencyTermsAssignable(companyId: string, employeeId: string, why: string, db: TxSql = sql): Promise<void> {
  const rows = (await db`
    SELECT employee_number, pay_frequency FROM payroll_employees WHERE id = ${employeeId}::uuid AND company_id = ${companyId}::uuid
  `) as DbRow[];
  const e = rows[0];
  if (!e || (e.pay_frequency !== 'weekly' && e.pay_frequency !== 'fortnightly')) return;
  throw new PayFrequencyRefusedError(400, [{ clause: 'frequency_terms', detail: `Employee ${String(e.employee_number)} is paid `
    + `${String(e.pay_frequency)}, and ${why}` }], 'PAY_FREQUENCY_REFUSED', true);
}

/** Whether a hand-assigned component is a fringe benefit the engine would pay out as cash (unsupportedTerms.cash_benefit, the same rule). */
const isCashFringeEarning = (code: string, componentType: string): boolean =>
  componentType === 'earning' && /^38\d\d$/.test(code) && !NON_CASH_WHEN_ASSIGNED.includes(code);

/**
 * A component assignment, by any writer (assignComponentToEmployee, applyPackageToEmployee, the batch post, the pay-run
 * grid, the date edit; review #1575 M5): a 3801 and any other 38xx earning the engine would pay out as cash are refused.
 * A 3810, a 3817 / 3825 / 3828, a 3701 and a percent-of-RFI row are costed per period since FW1 (W22 part 1).
 */
export async function assertComponentAssignableAtFrequency(
  companyId: string, employeeId: string, componentId: string, db: TxSql = sql,
): Promise<void> {
  const rows = (await db`
    SELECT regexp_replace(sars_source_code, '\\s', '', 'g') AS code, component_type FROM payroll_components
     WHERE id = ${componentId}::uuid AND company_id = ${companyId}::uuid
  `) as DbRow[];
  const code = String(rows[0]?.code ?? '');
  if (code === LOAN_BENEFIT_CODE) {
    await assertFrequencyTermsAssignable(companyId, employeeId, `${LOANS_NOT_SUPPORTED}, a 3801 low-interest loan benefit included.`, db);
  } else if (isCashFringeEarning(code, String(rows[0]?.component_type))) {
    await assertFrequencyTermsAssignable(companyId, employeeId, `a hand-entered fringe benefit (code ${code}) ${CASH_BENEFIT_NOT_SUPPORTED}.`
      + (code === VEHICLE_CODE ? ' Record the vehicle on the employee profile instead.' : ''), db);
  }
}

/**
 * assertComponentAssignableAtFrequency for the writers that answer EmployeeComponentRefused as a 400 (the package, batch
 * and date-edit routes; the pay-run grid maps it to its own 400): the same refusal, in that class.
 */
export async function refuseComponentAtFrequency(
  db: TxSql, companyId: string, employeeId: string, componentId: string,
): Promise<void> {
  try {
    await assertComponentAssignableAtFrequency(companyId, employeeId, componentId, db);
  } catch (err) {
    if (isPayFrequencyRefused(err)) throw new EmployeeComponentRefused(err.message);
    throw err;
  }
}
