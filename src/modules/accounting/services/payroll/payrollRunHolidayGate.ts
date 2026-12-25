/**
 * The ONE check on public holiday work, for the calculation and the approval alike: each live holiday row against what
 * today's data gives (how the employee is paid and employed, the earning's flags, the length of the day, the rate on the
 * holiday's own date). The calculation puts what it finds on the line as a blocking error (holidayResults); the approval
 * refuses on it, and also unless the stored lines hold exactly the live rows' amounts (holidayRefusal). Nothing changed
 * since capture is judged by a rule of its own.
 */
import { sql } from '@/lib/neon';
import type { DbRow } from '@/lib/neon';
import { fmtDate } from '@/lib/fmtDate';
import { formatMoney } from '@/lib/money/formatMoney';
import { formatDisplayDate } from '@/utils/dateFormat';
import { getPayrollEmployee } from './payrollEmployeeService';
import { HOLIDAY_TERMS_CHANGED, salaryEarningWarning } from './payrollHolidayLine';
import { salariedHolidayPay } from './payrollHolidayPay';
import type { PayrollJournalNote } from './payrollJournalBuilder';
import { holidayRateOn } from './payrollRunHolidayRead';
import { monthBounds, type RunPeriod } from './payrollRunPeriodInputsRead';
import type { PayrollEmployee, ValidationResult } from './payrollTypes';

export interface HolidayRowCheck {
  employeeId: string;
  employeeNumber: string;
  date: string;
  cents: number;
  /** Why the row cannot be paid as stored; null when today's data gives exactly its amount. */
  message: string | null;
  /** The earning the day is priced on as the salary, where it is not called "Basic Salary". */
  standIn: string | null;
}

async function judge(
  companyId: string, period: RunPeriod, employee: PayrollEmployee, row: DbRow,
): Promise<{ message: string | null; standIn: string | null }> {
  const said = (message: string | null, standIn: string | null = null) => ({ message, standIn });
  const date = fmtDate(row.holiday_date as Date | string);
  const flags = [['Taxable', row.is_taxable], ['UIF', row.is_uif_applicable], ['SDL', row.is_sdl_applicable]];
  const off = flags.filter(([, on]) => on !== true).map(([name]) => name);
  const why = [
    employee.payBasis !== 'monthly' && 'they are no longer on a fixed salary',
    (employee.payFrequency ?? 'monthly') !== 'monthly' && 'they are no longer paid monthly',
    (date < fmtDate(employee.startDate) || (employee.endDate != null && date > fmtDate(employee.endDate))) && 'they were not employed on that day',
    row.is_active !== true && `switch the earning "${String(row.name)}" (code 3607) on again`,
    off.length > 0 && `switch on ${off.join(', ')} on the earning "${String(row.name)}" (code 3607) again`,
  ].filter(Boolean);
  const day = `Public holiday work on ${formatDisplayDate(date)}`;
  if (why.length > 0) {
    return said(`${day} no longer fits: ${why.join('; ')}. Remove it under Public holiday work on the pay run, or correct what changed, then recalculate.`);
  }
  const dayHours = Number(employee.hoursPerDay ?? 0);
  const unpriced = `Public holiday work for ${employee.firstName} ${employee.lastName} on ${formatDisplayDate(date)} cannot be priced now:`;
  if (!(dayHours > 0)) return said(`${unpriced} set the employee's hours a day on the employee page, then recalculate.`);
  const priced = await holidayRateOn(companyId, employee, period, date);
  if (!('rate' in priced)) return said(`${unpriced} ${priced.problem} Then recalculate, or remove the entry.`);
  const standIn = priced.standIn ?? null;
  const now = salariedHolidayPay({ hoursWorked: Number(row.holiday_hours_worked), dayHours, ordinaryDay: row.holiday_ordinary_day === true }, priced.rate).amountCents;
  const held = Math.round(Number(row.amount) * 100);
  if (now === held && dayHours === Number(row.holiday_day_hours)) return said(null, standIn);
  const figures = `${day} was captured at ${formatMoney(held / 100)} and today's figures give ${formatMoney(now / 100)}`;
  const update = 'under Public holiday work on the pay run, choose this employee and date and press "Update holiday work", then recalculate.';
  // "Update" takes today's figure: where that one is priced on an earning that may not be the salary, the salary is checked first.
  if (standIn) {
    return said(`${figures}, priced on "${standIn}", which is not called "Basic Salary". Check the salary on the employee page before anything `
      + `else: if "${standIn}" is not the salary, put the salary under "Basic Salary". Only if the figures still differ then, ${update}`, standIn);
  }
  // "Update" rewrites the row in place. Remove-then-record is refused once a weekly run of the month is approved.
  return said(`${figures}: ${update}`);
}

/**
 * The live holiday rows to judge: every one dated in the period's month on a monthly run (where they are captured, whether or
 * not its employee is still on the run), and any other row a line reads (`readRowIds`).
 */
export async function holidayRowChecks(companyId: string, period: RunPeriod, monthly: boolean, readRowIds: string[]): Promise<HolidayRowCheck[]> {
  const { from, to } = monthBounds(period);
  const rows = (await sql`
    SELECT pec.employee_id, pec.amount, pec.holiday_date, pec.holiday_hours_worked, pec.holiday_day_hours, pec.holiday_ordinary_day,
           e.employee_number, pc.name, pc.is_active, pc.is_taxable, pc.is_uif_applicable, pc.is_sdl_applicable
      FROM payroll_employees e
      JOIN payroll_employee_components pec ON pec.employee_id = e.id AND pec.superseded_at IS NULL AND pec.holiday_date IS NOT NULL
       AND (pec.effective_to IS NULL OR pec.effective_to >= pec.effective_from) -- live
      JOIN payroll_components pc ON pc.id = pec.component_id AND pc.company_id = e.company_id
     WHERE e.company_id = ${companyId}::uuid
       AND (pec.id = ANY(${readRowIds}::uuid[]) OR (${monthly}::boolean AND pec.effective_from >= ${from}::date AND pec.effective_from <= ${to}::date))
     ORDER BY e.employee_number, pec.holiday_date
  `) as DbRow[];
  const out: HolidayRowCheck[] = [];
  // One after another: under withAuth these share the request's one connection.
  for (const row of rows) {
    const employeeId = String(row.employee_id);
    const employee = (await getPayrollEmployee(employeeId, companyId))!;
    out.push({
      employeeId, employeeNumber: String(row.employee_number), date: fmtDate(row.holiday_date as Date | string),
      cents: Math.round(Number(row.amount) * 100), ...await judge(companyId, period, employee, row),
    });
  }
  return out;
}

/**
 * One employee's line results: the blocking errors (never paid silently, never dropped silently: the line cannot be approved)
 * and a warning for each earning priced on as the salary that is not called "Basic Salary".
 */
export function holidayResults(checks: HolidayRowCheck[], employeeId: string): ValidationResult[] {
  const own = checks.filter((c) => c.employeeId === employeeId);
  const errors = own.flatMap((c): ValidationResult[] => (c.message ? [{ code: HOLIDAY_TERMS_CHANGED, severity: 'error', message: c.message }] : []));
  const earnings = [...new Set(own.flatMap((c) => (c.standIn ? [c.standIn] : [])))];
  return [...errors, ...earnings.map((name) => salaryEarningWarning(own.filter((c) => c.standIn === name).map((c) => c.date), name))];
}

export async function holidayRefusal(companyId: string, runId: string): Promise<PayrollJournalNote | null> {
  const run = ((await sql`
    SELECT period_year, period_month, pay_frequency, run_kind FROM payroll_run_headers WHERE id = ${runId}::uuid AND company_id = ${companyId}::uuid
  `) as DbRow[])[0];
  if (!run) return null;
  const monthly = run.pay_frequency === 'monthly' && run.run_kind !== 'off_cycle';
  const lines = (await sql`
    SELECT l.employee_id, e.employee_number,
           jsonb_path_exists(l.validation_results, ${`$[*] ? (@.code == "${HOLIDAY_TERMS_CHANGED}")`}::jsonpath) AS flagged,
           ARRAY(SELECT (i->'holiday'->>'date') || '|' || round((i->>'amount')::numeric * 100)::bigint
                   FROM jsonb_array_elements(CASE WHEN jsonb_typeof(l.component_breakdown) = 'array' THEN l.component_breakdown ELSE '[]'::jsonb END) i
                  WHERE i ? 'holiday' ORDER BY 1) AS paid
      FROM payroll_run_lines l
      JOIN payroll_run_headers h ON h.id = l.run_id
      JOIN payroll_employees e ON e.id = l.employee_id AND e.company_id = h.company_id
     WHERE h.id = ${runId}::uuid AND h.company_id = ${companyId}::uuid
     ORDER BY e.employee_number
  `) as DbRow[];
  const period = { year: Number(run.period_year), month: Number(run.period_month) };
  const checks = monthly ? await holidayRowChecks(companyId, period, true, []) : [];
  const said = checks.filter((c) => c.message).map((c) => `${c.employeeNumber}: ${c.message}`);
  const named = new Set(checks.filter((c) => c.message).map((c) => c.employeeId));
  const onRun = new Set(lines.map((l) => String(l.employee_id)));
  for (const c of checks) {
    if (!onRun.has(c.employeeId) && !named.has(c.employeeId)) {
      said.push(`${c.employeeNumber}: public holiday work is recorded but they are not on this run. Remove it under Public holiday work on this run.`);
      named.add(c.employeeId);
    }
  }
  // The stored lines against the live rows: an amount added, removed or changed since the calculation, or an error it left.
  for (const l of lines) {
    const id = String(l.employee_id);
    const due = checks.filter((c) => c.employeeId === id).map((c) => `${c.date}|${c.cents}`).sort();
    if (!named.has(id) && (l.flagged === true || (monthly && due.join() !== (l.paid as string[]).join()))) {
      said.push(`${String(l.employee_number)}: the pay line does not hold the public holiday work as it stands now: recalculate this run.`);
    }
  }
  return said.length === 0 ? null : { code: 'holiday_terms_changed', detail: said.join(' ') };
}
