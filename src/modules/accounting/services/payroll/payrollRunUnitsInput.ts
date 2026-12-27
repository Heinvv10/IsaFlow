/**
 * The pay-run grid's overtime hours and travel km (wave 6 RI, migration 1017). Each is a once-off row on the run month's key,
 * as the hours of HD (payrollRunHoursInput.ts), priced here in whole cents, never sent by the client:
 * Since FQc the key is the run's own dates (monthBounds of runPeriodOf), so a weekly run's overtime belongs to that run (F2).
 *   - overtime: the company's one overtime (3607) earning, `quantity` hours, `quantity_unit` 'hour', `rate_multiplier` 1.5 or 2,
 *     amount = hours x the employee's hourly rate x the multiplier (payrollRunInputUnits.overtimeAmountCents). One row per multiplier.
 *   - travel: the company's one reimbursive travel (3703, else 3702) earning, `quantity` km, `quantity_unit` 'km',
 *     amount = km x the rate a km the employer reimburses. The calculation splits it at the prescribed rate (splitTravelRows).
 * The grid's amount cells and the HD hours ignore these rows (isRunInputUnitRow). Everything that can refuse does so under the
 * locks and before the first write (a 4xx commits); the write is writeRunRow's savepoint, as for any amount of the grid,
 * whose refuseAssignmentWrite refuses travel km for a personal service provider (pspRefusedKind: 3702 / 3703; review of #1580 M1).
 */
import { assertNotImpersonating } from '@/lib/auth/impersonationGuard';
import { log } from '@/lib/logger';
import { formatMoney } from '@/lib/money/formatMoney';
import type { ComponentChangeActor } from './payrollComponentAudit';
import { listPayrollRunEmployees } from './payrollEmployeeService';
import { payFrequencyOf, runPeriodOf } from './payrollFrequency';
import { hoursAmountCents } from './payrollRunHours';
import { OVERTIME_MULTIPLIERS } from './payrollRunInputUnits';
import { priceOvertime } from './payrollRunOvertimePrice';
import { PayrollRunInputRefusedError } from './payrollRunInputRefused';
import { lockCompanyPayrollApprovals, lockPayrollRunHeader, withBoundedLockWait } from './payrollRunLock';
import { monthBounds } from './payrollRunPeriodInputsRead';
import { assertRunEditable, CHANGED, CONFLICTING_ROWS, getRunInputs, type RunInputsState } from './payrollRunPeriodInputs';
import { writeRunRow } from './payrollRunRowWrite';
import { kindOf, unitComponents, unitRows, type UnitKind } from './payrollRunUnitsRead';
import type { SplitHours } from './payrollOvertimeBasis';

const MAX_HOURS = 744;
const MAX_KM = 99_999.99; // NUMERIC(8,2)
const MAX_RATE_PER_KM = 100;
const refuse = (message: string) => new PayrollRunInputRefusedError(400, message);
const hundredths = (n: number) => Math.round(n * 100);
const twoDecimals = (n: number) => Number.isFinite(n) && n >= 0 && Math.abs(n * 100 - hundredths(n)) <= 1e-6;

/** What the cell last showed: the quantity (null: no row). */
export interface UnitEntry {
  kind: UnitKind; multiplier: number | null; quantity: number | null; ratePerKm: number | null; expectedQuantity: number | null;
  /** Overtime by stretch of the period, with what the cell showed for each (null: nothing). `quantity` is its total. */
  split?: Array<SplitHours & { expectedHours: number | null }>;
  /** Hundredths of an hour by date, from a caller that has them (FibreFlow): they make the split where one is needed. */
  dates?: Record<string, number>;
}

/** Set, change or clear (quantity null) one employee's overtime hours at a multiplier, or their travel km at a rate a km. */
export async function setRunUnits(companyId: string, runId: string, employeeId: string, entry: UnitEntry, actor: ComponentChangeActor): Promise<RunInputsState> {
  await assertNotImpersonating(); // R-032 L5: first, before any read or write
  const { kind, multiplier, quantity, ratePerKm } = entry;
  const travel = kind === 'travel';
  if (travel ? multiplier !== null : !OVERTIME_MULTIPLIERS.includes(multiplier ?? NaN)) throw refuse(travel ? 'Travel km take no multiplier.' : 'Overtime is paid at 1.5 or 2 times the hourly rate.');
  if (quantity !== null && (!twoDecimals(quantity) || quantity > (travel ? MAX_KM : MAX_HOURS))) {
    throw refuse(travel ? `Enter km of zero or more, to two decimals, at most ${MAX_KM}.` : `Enter overtime hours of zero or more, to two decimals, at most ${MAX_HOURS}.`);
  }
  if (travel && quantity !== null && (ratePerKm == null || !twoDecimals(ratePerKm) || ratePerKm <= 0 || ratePerKm > MAX_RATE_PER_KM)) {
    throw refuse(`Enter the rate a km the employee is reimbursed, above 0 and at most ${formatMoney(MAX_RATE_PER_KM)}, to the cent.`);
  }
  await lockCompanyPayrollApprovals(runId, companyId);
  const run = await lockPayrollRunHeader(runId, companyId);
  if (!run) throw new PayrollRunInputRefusedError(404, 'Payroll run not found');
  const period = runPeriodOf(run); // wave 6 FQc (F2): a once-off is keyed by its run's own dates
  await assertRunEditable(companyId, runId, run, period);
  const employee = (await listPayrollRunEmployees(companyId, period, payFrequencyOf(run.pay_frequency))).find((e) => e.id === employeeId);
  if (!employee) throw refuse('This employee is not on this run.');
  const componentId = (await unitComponents(companyId))[kind];
  if (!componentId) {
    throw refuse(travel ? 'Add one active reimbursive travel earning (code 3703, or 3702) to record km on.' : 'Add one active overtime earning (code 3607) to record overtime hours on.');
  }
  if (entry.split && (travel || quantity === null)) throw refuse('Only overtime hours are split by part of the period.');
  const priced = quantity === null ? null : travel ? { cents: hoursAmountCents(quantity, ratePerKm!), split: null }
    : await priceOvertime(companyId, employee, period, { quantity, multiplier: multiplier!, split: entry.split, dates: entry.dates });

  const rows = (await withBoundedLockWait(runId, (tx) => unitRows(tx, companyId, period, [employeeId], true)))
    .filter((r) => kindOf(r) === kind && (travel || Number(r.rate_multiplier) === multiplier));
  const row = rows[0];
  if (rows.length > 1 || (row && row.on_key !== true)) throw new PayrollRunInputRefusedError(409, CONFLICTING_ROWS);
  if ((row ? hundredths(Number(row.quantity)) : null) !== (entry.expectedQuantity == null ? null : hundredths(entry.expectedQuantity))) {
    throw new PayrollRunInputRefusedError(409, CHANGED);
  }
  // A stored split is compared stretch by stretch only while it is the one the cell showed: a stale one shows blank.
  const held = (row?.overtime_split ?? null) as SplitHours[] | null;
  // A day of an earlier period comes onto a row from its dates (FibreFlow) or stays on it: the grid cannot invent one.
  if (!entry.dates && entry.split?.some((s) => s.from < monthBounds(period).from && !held?.some((h) => h.from === s.from))) {
    throw new PayrollRunInputRefusedError(409, CHANGED);
  }
  if (held && entry.split?.some((s) => s.expectedHours !== null && held.find((h) => h.from === s.from)?.hours !== s.expectedHours)) {
    throw new PayrollRunInputRefusedError(409, CHANGED);
  }
  if (quantity === null && !row) return await stateOf(companyId, runId);
  await writeRunRow({
    companyId, runId, employeeId, componentId, componentType: 'earning', period, rowId: row ? String(row.id) : null, amount: (priced?.cents ?? 0) / 100, split: priced?.split ?? null,
    clear: quantity === null, quantity: quantity === null ? null : { value: quantity, unit: travel ? 'km' : 'hour' }, rateMultiplier: travel ? null : multiplier, actor,
  });
  log.info('Payroll run units set', { companyId, runId, employeeId, kind, multiplier }, 'payrollRunUnitsInput');
  return await stateOf(companyId, runId);
}

async function stateOf(companyId: string, runId: string): Promise<RunInputsState> {
  const state = await getRunInputs(companyId, runId);
  if (!state) throw new Error('Payroll run vanished under its own lock');
  return state;
}
