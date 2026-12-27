/**
 * What an employee's overtime of one pay period is priced on. One rate, as long as their basic is the same on every day of the
 * period they were employed; where the basic starts, ends or changes in it, the hours are entered for each stretch and each is
 * priced at that stretch's rate (the split, stored on the row: migration 1086). Pure apart from reading the basic.
 * A day is priced on the salary in force on THAT day, also when a later run pays it (a held FibreFlow day, #1662): each day of
 * an earlier period paid on the row is a stretch of its own.
 */
import { fmtDate } from '@/lib/fmtDate';
import { notInForce, periodBasicOf, type PeriodBasic } from './payrollBasicSalary';
import { isBasicSalary } from './payrollBasicStandIn';
import { overtimeAmountCents, overtimeHourlyRate } from './payrollRunInputUnits';
import { monthBounds, type RunPeriod } from './payrollRunPeriodInputsRead';
import type { PayrollEmployee } from './payrollTypes';

/**
 * One stretch of the period, or (`earlier`) one day before it: `basic` (rands) null when the salary is not in force, so nothing
 * worked in it can be priced.
 */
export interface OvertimeStretch { from: string; to: string; basic: number | null; hourlyRate: number | null; earlier?: true }
/**
 * `blocks`: a stored figure cannot be trusted either. `wayOut`: what payroll does when it is not just a missing basic.
 * `standIn`: the name of the earning priced on as the salary, where it is not called "Basic Salary".
 */
export type OvertimeBasis =
  | { split: false; rate: number | null; problem: string | null; blocks: boolean; wayOut?: string; standIn?: string }
  | { split: true; name: string; stretches: OvertimeStretch[]; standIn?: string };

/** What the row keeps of each priced stretch. */
export interface SplitHours { from: string; to: string; basic: number; hours: number }

export const SET_RATE_FIRST = 'Set the employee\'s hourly rate, or their hours a week and their salary under an earning called '
  + '"Basic Salary", before entering overtime.';

/** After SEVERAL_BASICS, which names the way out: what is left to do with the hours. */
const THEN_THE_HOURS = 'Then recalculate. If the salary starts or ends inside this pay period, split the hours over its parts on the pay run.';

const one = (rate: number | null, problem: string | null = null, blocks = problem != null): Extract<OvertimeBasis, { split: false }> =>
  ({ split: false, rate, problem, blocks });

const stretchOf = (employee: PayrollEmployee, from: string, to: string, cents: number | null): OvertimeStretch => ({
  from, to, basic: cents == null ? null : cents / 100, hourlyRate: cents == null ? null : overtimeHourlyRate(employee, cents / 100),
});

/** `paidDates`: the dates of the hours being paid, or stored, on the row. Only those before the period change the answer. */
export async function overtimeBasisOf(
  companyId: string, employee: PayrollEmployee, period: RunPeriod, paidDates: readonly string[] = [],
): Promise<OvertimeBasis> {
  // An hourly or daily rate has no dated history: the employee record's rate prices every day.
  if (employee.payBasis !== 'monthly') return one(overtimeHourlyRate(employee, 0));
  const basic = await periodBasicOf(companyId, employee.id, period);
  // Days they were not employed cannot have been worked, so they cut nothing.
  const { from, to } = monthBounds(period);
  const start = employee.startDate && fmtDate(employee.startDate) > from ? fmtDate(employee.startDate) : from;
  const end = employee.endDate && fmtDate(employee.endDate) < to ? fmtDate(employee.endDate) : to;
  const earlier = [...new Set(paidDates.filter((d) => d < from))].sort();
  // Two earnings and neither named the salary: which one is the basic has to be said first.
  if ('problem' in basic && (basic.candidates || earlier.length === 0)) {
    // Both ran all the days worked: nothing changed in the period, so hours already stored stay as entered (a new entry is
    // still refused). One starting or ending inside them blocks.
    const unchanged = earlier.length === 0 && basic.candidates?.every((c) => c.from <= start && (c.to === null || c.to >= end));
    return { ...one(null, basic.problem, !unchanged), ...(basic.candidates ? { wayOut: THEN_THE_HOURS } : {}) };
  }
  if (!employee.hoursPerWeek) return one(null);
  const own = 'problem' in basic ? [stretchOf(employee, start, end, null)]
    : basic.stretches.filter((s) => s.from <= end && s.to >= start)
      .map((s) => stretchOf(employee, s.from > start ? s.from : start, s.to < end ? s.to : end, s.cents));
  const name = 'problem' in basic ? 'Basic Salary' : basic.name;
  const named = 'problem' in basic || isBasicSalary(basic.name) ? {} : { standIn: basic.name };
  if (earlier.length > 0) return withEarlierDays(companyId, employee, earlier, { name, stretches: own, ...named });
  if (own.every((s) => s.hourlyRate == null)) {
    const none = own.find((s) => s.basic == null);
    return one(null, none ? notInForce(name, none.from) : null);
  }
  return own.length === 1 ? { ...one(own[0]!.hourlyRate), ...named } : { split: true, name, stretches: own, ...named };
}

/** Each day before the period in front of its stretches, at the salary of that day, read by the same lookup. */
async function withEarlierDays(
  companyId: string, employee: PayrollEmployee, dates: readonly string[],
  own: { name: string; stretches: OvertimeStretch[]; standIn?: string },
): Promise<OvertimeBasis> {
  const before: OvertimeStretch[] = [];
  let standIn = own.standIn;
  // One after another: under withAuth these share the request's one connection.
  for (const date of dates) {
    const month: PeriodBasic = await periodBasicOf(companyId, employee.id, { year: Number(date.slice(0, 4)), month: Number(date.slice(5, 7)) });
    if ('problem' in month && month.candidates) return { ...one(null, month.problem), wayOut: THEN_THE_HOURS };
    const cents = 'problem' in month ? null : month.stretches.find((s) => s.from <= date && date <= s.to)?.cents ?? null;
    if (!('problem' in month) && cents != null && !isBasicSalary(month.name)) standIn ??= month.name;
    before.push({ ...stretchOf(employee, date, date, cents), earlier: true });
  }
  return { split: true, name: own.name, stretches: [...before, ...own.stretches], ...(standIn ? { standIn } : {}) };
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
