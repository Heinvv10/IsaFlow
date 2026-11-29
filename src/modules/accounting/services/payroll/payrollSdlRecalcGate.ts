/**
 * SDL at recalculation (IL-10 ruling 2, Hein 2026-11-29): a recalculation never silently rewrites a run's stored SDL.
 *
 * EMP201 reads the stored payroll_run_headers.total_sdl (emp201Service). A line costed before migration 957 (its
 * sdl_applicable / sdl_leviable / sdl_exempt NULL) carried no para 2(4) reduction; recalculating it costs SDL under
 * today's basis (sdlLeviableCumulative) and so can move the run off the figures already declared. Judged in
 * calculatePayrollRun after the new lines are costed and before they are written:
 *   - the run's SDL total moves (cent tolerance), the month's EMP201 is filed or finalised (emp201FilingFor, the
 *     reopen's test), and this run feeds or fed that EMP201 (payRunIsFinal: approved or paid with an approval time,
 *     or wasApprovedBefore): refused, 409 SDL_EMP201_FILED, naming both amounts and the filing. A never-approved
 *     draft does not feed the EMP201 (emp201Service / payRunFinalSql), so it is allowed. Thrown, so the calculate
 *     route's savepoint and the MCP tool's (registry) undo the loan writes made before this point.
 *   - it moves, the month is not filed, and the run is pre-957 or was approved before: allowed, with a warning
 *     SDL_CHANGED_ON_RECALC on the lines whose SDL moved (the first line when none of the remaining lines did).
 *   - unchanged, or a first calculation: nothing.
 * Paid runs never reach here (isPayrollRunLocked). Read-only; every query scoped by company_id.
 */
import { sql } from '@/lib/neon';
import type { DbRow } from '@/lib/neon';
import { log } from '@/lib/logger';
import { formatMoney } from '@/lib/money/formatMoney';
import { emp201FilingFor, emp201FilingText, wasApprovedBefore } from './payrollOffCycleCorrection';
import { payRunIsFinal } from './payRunFinalSql';
import type { ValidationResult } from './payrollTypes';

export const SDL_CHANGED_ON_RECALC = 'SDL_CHANGED_ON_RECALC';

/** 409 SDL_EMP201_FILED, raised before any line or total is written. */
export class SdlEmp201FiledError extends Error {
  readonly code = 'SDL_EMP201_FILED';
  readonly status = 409;
  constructor(message: string) {
    super(message);
    this.name = 'SdlEmp201FiledError';
  }
}

/** The run's lines as stored before this calculation. */
export interface StoredRunSdl {
  hasLines: boolean;
  total: number;
  byEmployee: Map<string, number>;
  /** Any line with sdl_applicable or sdl_exempt NULL: costed before migration 957. */
  pre957: boolean;
}

/** The SDL the run stores now (sum of its lines), read before this calculation replaces them. */
export async function readStoredRunSdl(companyId: string, runId: string): Promise<StoredRunSdl> {
  const rows = (await sql`
    SELECT l.employee_id, COALESCE(l.sdl, 0)::float8 AS sdl, (l.sdl_applicable IS NULL OR l.sdl_exempt IS NULL) AS pre957
      FROM payroll_run_lines l
      JOIN payroll_run_headers h ON h.id = l.run_id AND h.company_id = ${companyId}::uuid
     WHERE l.run_id = ${runId}::uuid
  `) as DbRow[];
  const byEmployee = new Map<string, number>();
  for (const r of rows) byEmployee.set(String(r.employee_id), (byEmployee.get(String(r.employee_id)) ?? 0) + Number(r.sdl));
  return { hasLines: rows.length > 0, total: cents(rows.reduce((a, r) => a + Number(r.sdl), 0)), byEmployee, pre957: rows.some((r) => r.pre957 === true) };
}

const cents = (n: number) => Math.round(n * 100) / 100;
const label = (y: number, m: number) => `${y}-${String(m).padStart(2, '0')}`;

interface NewLine { employeeId: string; sdl: number; validationResults: string }

/**
 * Judge the new SDL against what the run stores: throws SdlEmp201FiledError when the month's EMP201 is filed and this
 * run feeds or fed that EMP201, adds SDL_CHANGED_ON_RECALC to the moved lines (mutating validationResults) when it
 * must be visible, else nothing.
 */
export async function judgeSdlRecalc(
  companyId: string, run: DbRow, stored: StoredRunSdl, lines: NewLine[], newTotal: number,
): Promise<void> {
  if (!stored.hasLines) return;
  const next = cents(newTotal);
  if (Math.abs(next - stored.total) < 0.005) return;
  const y = Number(run.period_year);
  const m = Number(run.period_month);
  const filing = await emp201FilingFor(companyId, y, m);
  const moved = `Recalculating would change this run's SDL from ${formatMoney(stored.total)} to ${formatMoney(next)}`;
  const feedsEmp201 = payRunIsFinal({
    status: String(run.status ?? ''),
    approvedAt: run.approved_at ?? run.approvedAt,
    approvalGrandfatheredAt: run.approval_grandfathered_at ?? run.approvalGrandfatheredAt,
  }) || wasApprovedBefore(run.approval_history);
  if (filing && feedsEmp201) {
    throw new SdlEmp201FiledError(`${moved}, which would move it off the EMP201 for ${label(y, m)}: that EMP201 ${emp201FilingText(filing)}. `
      + 'The run was not recalculated and keeps its stored SDL.');
  }
  const approvedBefore = wasApprovedBefore(run.approval_history);
  if (!stored.pre957 && !approvedBefore) return;
  const why = stored.pre957
    ? 'its stored SDL was costed before SDL-applicable pay less para 2(4) deductions was the basis'
    : 'it was approved before';
  log.warn('SDL changed on recalculation', { runId: String(run.id), previous: stored.total, next, pre957: stored.pre957, approvedBefore }, 'payrollSdlRecalcGate');
  const changed = lines.filter((l) => Math.abs(cents(l.sdl) - cents(stored.byEmployee.get(l.employeeId) ?? 0)) >= 0.005);
  const targets = changed.length > 0 ? changed : lines.slice(0, 1);
  for (const l of targets) {
    const was = cents(stored.byEmployee.get(l.employeeId) ?? 0);
    const warning: ValidationResult = {
      code: SDL_CHANGED_ON_RECALC,
      severity: 'warning',
      message: `Recalculating changed this run's SDL from ${formatMoney(stored.total)} to ${formatMoney(next)} `
        + `(this line: ${formatMoney(was)} to ${formatMoney(cents(l.sdl))}), because ${why}. `
        + `Check the EMP201 for ${label(y, m)} declares the new figure.`,
    };
    l.validationResults = JSON.stringify([...(JSON.parse(l.validationResults) as ValidationResult[]), warning]);
  }
}
