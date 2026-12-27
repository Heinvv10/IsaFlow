/**
 * What an employee's overtime of one pay period is priced on. One rate, as long as their basic is the same on every day of the
 * period they were employed; where the basic starts, ends or changes in it, the hours are entered for each stretch and each is
 * priced at that stretch's rate (the split, stored on the row: migration 1086). Pure apart from reading the basic.
 */
import { fmtDate } from '@/lib/fmtDate';
import { notInForce, periodBasicOf } from './payrollBasicSalary';
import { isBasicSalary } from './payrollBasicStandIn';
import { overtimeAmountCents, overtimeHourlyRate } from './payrollRunInputUnits';
import { monthBounds, type RunPeriod } from './payrollRunPeriodInputsRead';
import type { PayrollEmployee } from './payrollTypes';

/** One stretch of the period: `basic` (rands) null when the salary is not in force, so nothing worked in it can be priced. */
export interface OvertimeStretch { from: string; to: string; basic: number | null; hourlyRate: number | null }
/**
 * `blocks`: a stored figure cannot be trusted either. `wayOut`: what payroll does when it is not just a missing basic.
 * `standIn`: the name of the earning priced on as the salary, where it is not called "Basic Salary".
 */
export type OvertimeBasis =
  | { split: false; rate: number | null; problem: string | null; blocks: boolean; wayOut?: string; standIn?: string }
  | { split: true; stretches: OvertimeStretch[]; standIn?: string };

/** What the row keeps of each priced stretch. */
export interface SplitHours { from: string; to: string; basic: number; hours: number }

export const SET_RATE_FIRST = 'Set the employee\'s hourly rate, or their hours a week and their salary under an earning called '
  + '"Basic Salary", before entering overtime.';

/** After SEVERAL_BASICS, which names the way out: what is left to do with the hours. */
const THEN_THE_HOURS = 'Then recalculate. If the salary starts or ends inside this pay period, split the hours over its parts on the pay run.';

const one = (rate: number | null, problem: string | null = null, blocks = problem != null): OvertimeBasis =>
  ({ split: false, rate, problem, blocks });

export async function overtimeBasisOf(companyId: string, employee: PayrollEmployee, period: RunPeriod): Promise<OvertimeBasis> {
  if (employee.payBasis !== 'monthly') return one(overtimeHourlyRate(employee, 0));
  const basic = await periodBasicOf(companyId, employee.id, period);
  // Days they were not employed cannot have been worked, so they cut nothing.
  const { from, to } = monthBounds(period);
  const start = employee.startDate && fmtDate(employee.startDate) > from ? fmtDate(employee.startDate) : from;
  const end = employee.endDate && fmtDate(employee.endDate) < to ? fmtDate(employee.endDate) : to;
  if ('problem' in basic) {
    // Two earnings, neither named the salary, that both ran all the days worked: nothing changed in the period, so hours
    // already stored stay as entered (a new entry is still refused). One starting or ending inside them blocks.
    const unchanged = basic.candidates?.every((c) => c.from <= start && (c.to === null || c.to >= end));
    return { ...one(null, basic.problem, !unchanged), ...(basic.candidates ? { wayOut: THEN_THE_HOURS } : {}) };
  }
  if (!employee.hoursPerWeek) return one(null);
  const stretches = basic.stretches.filter((s) => s.from <= end && s.to >= start).map((s): OvertimeStretch => ({
    from: s.from > start ? s.from : start, to: s.to < end ? s.to : end, basic: s.cents == null ? null : s.cents / 100,
    hourlyRate: s.cents == null ? null : overtimeHourlyRate(employee, s.cents / 100),
  }));
  if (stretches.every((s) => s.hourlyRate == null)) {
    const none = stretches.find((s) => s.basic == null);
    return one(null, none ? notInForce(basic.name, none.from) : null);
  }
  const named = isBasicSalary(basic.name) ? {} : { standIn: basic.name };
  return stretches.length === 1 ? { ...one(stretches[0]!.hourlyRate), ...named } : { split: true, stretches, ...named };
}

export const pricedStretches = (stretches: OvertimeStretch[]) =>
  stretches.filter((s): s is OvertimeStretch & { basic: number; hourlyRate: number } => s.basic != null && s.hourlyRate != null);

const hundredths = (n: number) => Math.round(n * 100);

/** Whether these are the stretches of today's salary: the same days at the same basic, none missing and none extra. */
export function splitFits(basis: OvertimeBasis, split: ReadonlyArray<Pick<SplitHours, 'from' | 'to' | 'basic'>>): boolean {
  if (!basis.split) return false;
  const priced = pricedStretches(basis.stretches);
  return priced.length === split.length && priced.every((s, i) => {
    const held = split[i]!;
    return held.from === s.from && held.to === s.to && hundredths(held.basic) === hundredths(s.basic);
  });
}

export const splitHundredths = (split: ReadonlyArray<Pick<SplitHours, 'hours'>>) => split.reduce((t, s) => t + hundredths(s.hours), 0);

/** Cents for a split that fits: each stretch at its own rate, to the cent. */
export function splitAmountCents(stretches: OvertimeStretch[], split: ReadonlyArray<Pick<SplitHours, 'hours'>>, multiplier: number): number {
  return pricedStretches(stretches).reduce((t, s, i) => t + overtimeAmountCents(split[i]!.hours, s.hourlyRate, multiplier), 0);
}
