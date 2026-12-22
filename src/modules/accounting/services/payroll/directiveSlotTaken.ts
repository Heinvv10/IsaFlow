/**
 * The part of the year an IRP3(c) fixed amount is withheld for on a weekly or fortnightly line (wave 7 FW2, coordinator
 * ruling, review rounds 1 and 2). Pure; directiveSlotLoad reads the lines and directives.
 *
 * The year is counted in 52nds ("units"): weekly pay-day slot k is unit k, fortnightly slot f is units 2f - 1 and 2f. Units
 * belong to the EMPLOYEE and the tax year, whichever directive, and whichever of the two frequencies, a line was under:
 *  - a line may cover its own pay date's slot, and the units after p when the employee has a line in the immediately
 *    preceding pay period (it ends the day before this one starts), whatever taxed that line; p is the last unit of that
 *    line's slot. So what the pay day jumped over is withheld by the next period paid;
 *  - at the start of the tax year p is 0 when the employee's last regular line before this one, at ANY frequency (monthly
 *    included), was paid in the previous tax year and no whole period of this line's frequency lies between the two;
 *  - without such a line its own slot alone (a joiner too): a period that paid nothing has nothing to withhold from;
 *  - a unit is withheld at the monthly amount of the IRP3(c) in force on that slot's own pay date (this pay date less a
 *    period for each slot back), and not covered when none was. A line not under an IRP3(c) itself covers nothing;
 *  - less every unit another non-cancelled line holds, so none is withheld twice; none left is nil. Unit 53 does not exist.
 *
 * What another line HOLDS is what it stored (`directive.units` on its PAYE_OUTSIDE_TABLES result, also when it withheld
 * less: no regular pay, or capped at the cash). A final run's line holds all of it. A run still open holds only what it
 * could still cover: the rest it gives up when it is recalculated, which its approval requires (directiveSlotLoad). So one
 * recalculation of each open run, in any order, settles them. A line that stored none (no released engine writes one) is
 * taken to hold every unit after the line paid before it, up to its own, and the line that goes without says so (`assumed`).
 */
import { payDaySlot } from './fringeBenefits';
import { dayNumber, isoOfDay, PERIOD_DAYS, taxYearStartOf } from './payFrequencyPeriods';
import type { PayFrequency } from './payrollTypes';

export type SlotFrequency = 'weekly' | 'fortnightly';
/** The units in a year, and in one pay-day slot. */
const UNITS = 52;
export const unitsPerSlot = (frequency: SlotFrequency): number => (frequency === 'weekly' ? 1 : 2);

/** A regular run as one employee is paid by it. */
interface RegularRun { runId: string; frequency: PayFrequency; periodStart: string; periodEnd: string; payDate: string }
/** A weekly or fortnightly one, which has a pay-day slot; a monthly one counts only as the last line before a year's first. */
export interface PaidRun extends RegularRun { frequency: SlotFrequency }
export interface MonthlyLine extends RegularRun { frequency: 'monthly' }
/** An employee's line on it: `fixed` when an IRP3(c) taxed it, `units` those it stored (null: none stored), `final` when the run is. */
export interface PaidLine extends PaidRun { final: boolean; fixed: boolean; units: readonly number[] | null }
export type EmployeeLine = PaidLine | MonthlyLine;

/** The monthly amount of the one IRP3(c) in force on a day, or null. */
export type AmountOn = (day: string) => number | null;
export interface CoveredUnit { unit: number; monthly: number }
/** What a line covers, ascending, and the units left to a line that stored none (taken as withheld there). */
export interface SlotsCovered { units: CoveredUnit[]; assumed: number[]; /** The directives other than the pay date's own that they fall under (directiveSlotLoad). */ earlier?: AppliedDirective[] }
/** A directive a line applies, and the last pay day it applies it for (its last slot's, or the line's own pay date). */
export interface AppliedDirective { id: string; number: string | null; on: string }

const upTo = (from: number, to: number): number[] => Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => from + i);
const lastUnit = (r: PaidRun): number => payDaySlot(r.frequency, r.payDate) * unitsPerSlot(r.frequency);
/** The pay day of the slot holding `unit`: the run's own less a period for each slot back. */
export function slotDayOf(run: PaidRun, unit: number): string {
  const back = payDaySlot(run.frequency, run.payDate) - Math.ceil(unit / unitsPerSlot(run.frequency));
  return isoOfDay(dayNumber(run.payDate) - back * PERIOD_DAYS[run.frequency]);
}
const yearOf = (r: RegularRun): string => taxYearStartOf(r.payDate);
const hasSlot = <T extends RegularRun>(l: T): l is T & { frequency: SlotFrequency } => l.frequency !== 'monthly';

/** Whether the employee's last regular line before `run` was paid in the previous tax year, less than one of `run`'s periods before it. */
function followsLastYear(run: PaidRun, lines: readonly RegularRun[]): boolean {
  const earlier = lines.filter((l) => dayNumber(l.periodStart) < dayNumber(run.periodStart));
  if (earlier.length === 0) return false;
  const last = earlier.reduce((a, b) => (dayNumber(b.periodEnd) > dayNumber(a.periodEnd) ? b : a));
  return yearOf(last) < yearOf(run) && dayNumber(run.periodStart) - dayNumber(last.periodEnd) - 1 < PERIOD_DAYS[run.frequency];
}

/** What `run`'s line could cover if no other line held anything, given the employee's `lines`. */
function candidates(run: PaidRun, lines: readonly RegularRun[], amountOn: AmountOn): CoveredUnit[] {
  if (amountOn(run.payDate) === null) return [];
  const size = unitsPerSlot(run.frequency);
  const ownFirst = lastUnit(run) - size + 1;
  const thisYear = lines.filter(hasSlot).filter((l) => dayNumber(l.periodEnd) === dayNumber(run.periodStart) - 1 && yearOf(l) === yearOf(run)).map(lastUnit);
  let first = ownFirst;
  if (thisYear.length > 0) first = Math.min(Math.max(...thisYear) + 1, ownFirst);
  else if (followsLastYear(run, lines)) first = 1;
  return upTo(first, Math.min(lastUnit(run), UNITS)).flatMap((unit) => {
    const monthly = amountOn(slotDayOf(run, unit));
    return monthly === null ? [] : [{ unit, monthly }];
  });
}

/** What the line of `run` covers, given the employee's `lines` (one of `run` itself among them is ignored). */
export function slotsToCover(run: PaidRun, lines: readonly EmployeeLine[], amountOn: AmountOn): SlotsCovered {
  const others = lines.filter((l) => l.runId !== run.runId);
  const everyone: RegularRun[] = [...others, run];
  const fixed = others.filter(hasSlot).filter((l) => l.fixed && yearOf(l) === yearOf(run));
  const held = (l: PaidLine): number[] => {
    let units = l.units;
    if (!units) {
      const before = fixed.filter((o) => o.payDate < l.payDate).map(lastUnit);
      const own = lastUnit(l) - unitsPerSlot(l.frequency) + 1;
      units = upTo(before.length > 0 ? Math.min(Math.max(...before) + 1, own) : own, lastUnit(l));
    }
    if (l.final) return [...units];
    const could = new Set(candidates(l, everyone, amountOn).map((u) => u.unit));
    return units.filter((u) => could.has(u));
  };
  const stored = new Set(fixed.filter((l) => l.units).flatMap(held));
  const unstored = new Set(fixed.filter((l) => !l.units).flatMap(held));
  const free = candidates(run, everyone, amountOn).filter((u) => !stored.has(u.unit));
  return { units: free.filter((u) => !unstored.has(u.unit)), assumed: free.filter((u) => unstored.has(u.unit)).map((u) => u.unit) };
}

/** The units of a pay date's own slot at one monthly amount: a line judged on its own (the oracle, a preview). */
export function ownSlot(frequency: SlotFrequency, payDate: string, monthly: number): SlotsCovered {
  const run = { runId: '', frequency, periodStart: payDate, periodEnd: payDate, payDate };
  return { units: candidates(run, [], () => monthly), assumed: [] };
}

/** The PAYE of the covered units: C(u) - C(u - 1) each, C(x) = round2(12 x monthly x x / 52), so all 52 units add up to 12 x monthly. */
export function amountOfUnits(units: readonly CoveredUnit[]): number {
  const round2 = (n: number): number => Math.round(n * 100) / 100;
  const C = (monthly: number, x: number): number => round2((monthly * 12 * x) / UNITS);
  return round2(units.reduce((sum, { unit, monthly }) => sum + C(monthly, unit) - C(monthly, unit - 1), 0));
}

/**
 * The next period's line, when its run is already final and `run` having a line (covering `units`) would let it cover more
 * than it stored: those units stay unwithheld unless that run is reopened and recalculated. Null when there is none.
 */
export function leftToFinalLine(
  run: PaidRun, own: { fixed: boolean; units: readonly number[] }, lines: readonly EmployeeLine[], amountOn: AmountOn,
): { line: PaidLine; units: CoveredUnit[] } | null {
  const line = lines.filter(hasSlot).find((l) => l.runId !== run.runId && l.final && l.fixed && l.units !== null && dayNumber(l.periodStart) === dayNumber(run.periodEnd) + 1);
  if (!line) return null;
  const withRun: EmployeeLine[] = [...lines.filter((l) => l.runId !== run.runId), { ...run, ...own, final: false }];
  const units = slotsToCover(line, withRun, amountOn).units.filter((u) => !line.units!.includes(u.unit));
  return units.length > 0 ? { line, units } : null;
}

const listed = (parts: string[]): string => (parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`);

/** Units as the user knows them, the pay-day slots of `frequency`: 'slot 15', 'slots 12, 15 and 16', 'half of slot 6 and slot 7'. */
export function slotWords(units: readonly number[], frequency: SlotFrequency): string {
  const size = unitsPerSlot(frequency);
  const slots = [...new Set(units.map((u) => Math.ceil(u / size)))];
  const whole = (s: number): boolean => units.filter((u) => Math.ceil(u / size) === s).length === size;
  if (slots.every(whole)) return slots.length === 1 ? `slot ${slots[0]}` : `slots ${listed(slots.map(String))}`;
  return listed(slots.map((s) => (whole(s) ? `slot ${s}` : `half of slot ${s}`)));
}
