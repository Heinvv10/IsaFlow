/**
 * Price the overtime hours of one write (payrollRunUnitsInput), and say what it keeps of them. A period with one basic takes
 * a total; one whose basic starts, ends or changes takes the hours of every priced stretch, as the salary stands now.
 * Refusals only, before the first write.
 */
import { notInForce } from './payrollBasicSalary';
import {
  overtimeBasisOf, pricedStretches, SET_RATE_FIRST, splitAmountCents, splitFits, splitHundredths, type OvertimeBasis, type SplitHours,
} from './payrollOvertimeBasis';
import { overtimeAmountCents } from './payrollRunInputUnits';
import { PayrollRunInputRefusedError } from './payrollRunInputRefused';
import type { RunPeriod } from './payrollRunPeriodInputsRead';
import type { PayrollEmployee } from './payrollTypes';
import { formatDisplayDate } from '@/utils/dateFormat';

export const SALARY_CHANGED = 'The salary changed, so these parts of the pay period no longer fit: reload the run and enter the hours for each part again.';

/** Hours by date as hours by priced stretch. A date with no basic is refused, never priced on another stretch. */
export function splitByDates(basis: Extract<OvertimeBasis, { split: true }>, employee: PayrollEmployee, dates: Record<string, number>): SplitHours[] {
  const priced = pricedStretches(basis.stretches);
  const stray = Object.keys(dates).sort().find((d) => !priced.some((s) => s.from <= d && d <= s.to));
  if (stray && basis.stretches[0] && stray < basis.stretches[0].from) {
    // An earlier month's day (FibreFlow's month end): no part of this period holds it, and none is picked for payroll.
    throw new PayrollRunInputRefusedError(400, `Overtime for ${employee.firstName} ${employee.lastName} on ${formatDisplayDate(stray)} is before this pay `
      + 'period, in which the basic salary changes, so IsaFlow cannot tell which part to price it in: enter it on the pay run yourself, part by part.');
  }
  if (stray) {
    throw new PayrollRunInputRefusedError(400, `Overtime for ${employee.firstName} ${employee.lastName} on ${formatDisplayDate(stray)} cannot be `
      + `priced: ${notInForce(basis.name, stray)}`);
  }
  return priced.map((s) => ({
    from: s.from, to: s.to, basic: s.basic,
    hours: Object.entries(dates).reduce((t, [d, h]) => (s.from <= d && d <= s.to ? t + h : t), 0) / 100,
  }));
}

export async function priceOvertime(
  companyId: string, employee: PayrollEmployee, period: RunPeriod,
  entry: { quantity: number; multiplier: number; split?: SplitHours[]; dates?: Record<string, number> },
): Promise<{ cents: number; split: SplitHours[] | null }> {
  const { quantity, multiplier } = entry;
  const basis = await overtimeBasisOf(companyId, employee, period);
  // Dated hours (FibreFlow) fill the stretches themselves; with one basic the dates change nothing.
  const split = basis.split && !entry.split && entry.dates ? splitByDates(basis, employee, entry.dates) : entry.split;
  if (!basis.split) {
    if (split) throw new PayrollRunInputRefusedError(409, SALARY_CHANGED);
    if (basis.rate != null) return { cents: overtimeAmountCents(quantity, basis.rate, multiplier), split: null };
    throw new PayrollRunInputRefusedError(400, basis.problem
      ? `Overtime for ${employee.firstName} ${employee.lastName} cannot be priced: ${basis.problem}` : SET_RATE_FIRST);
  }
  if (!split) {
    const parts = pricedStretches(basis.stretches).map((s) => `${formatDisplayDate(s.from)} to ${formatDisplayDate(s.to)}`).join(', ');
    throw new PayrollRunInputRefusedError(400, `The basic salary of ${employee.firstName} ${employee.lastName} starts, ends or changes in this `
      + `pay period: enter the overtime hours for each part of it (${parts}).`);
  }
  if (!splitFits(basis, split)) throw new PayrollRunInputRefusedError(409, SALARY_CHANGED);
  if (split.some((s) => !(s.hours >= 0) || Math.abs(s.hours * 100 - Math.round(s.hours * 100)) > 1e-6) || splitHundredths(split) !== Math.round(quantity * 100)) {
    throw new PayrollRunInputRefusedError(400, 'Enter the hours of each part to two decimals; together they are the total.');
  }
  return {
    cents: splitAmountCents(basis.stretches, split, multiplier),
    split: split.map(({ from, to, basic, hours }) => ({ from, to, basic, hours })),
  };
}
