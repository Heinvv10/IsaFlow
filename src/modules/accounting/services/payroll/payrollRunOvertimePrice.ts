/**
 * Price the overtime hours of one write (payrollRunUnitsInput), and say what it keeps of them. A period with one basic takes
 * a total; one whose basic starts, ends or changes takes the hours of every priced stretch, as the salary stands now.
 * Refusals only, before the first write.
 */
import { overtimeBasisOf, pricedStretches, SET_RATE_FIRST, splitAmountCents, splitFits, splitHundredths, type SplitHours } from './payrollOvertimeBasis';
import { overtimeAmountCents } from './payrollRunInputUnits';
import { PayrollRunInputRefusedError } from './payrollRunInputRefused';
import type { RunPeriod } from './payrollRunPeriodInputsRead';
import type { PayrollEmployee } from './payrollTypes';
import { formatDisplayDate } from '@/utils/dateFormat';

export const SALARY_CHANGED = 'The salary changed, so these parts of the pay period no longer fit: reload the run and enter the hours for each part again.';

export async function priceOvertime(
  companyId: string, employee: PayrollEmployee, period: RunPeriod, entry: { quantity: number; multiplier: number; split?: SplitHours[] },
): Promise<{ cents: number; split: SplitHours[] | null }> {
  const { quantity, multiplier, split } = entry;
  const basis = await overtimeBasisOf(companyId, employee, period);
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
