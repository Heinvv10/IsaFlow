/**
 * What the run's "Public holiday work" entry would add for a held holiday line of a salaried employee (#1662): the same
 * function (salariedHolidayPay, BCEA s18(2)(b), s18(3)), so the two never differ. It is only a proposal: the line stays held
 * until payroll records it. Worked out when the banner is read, on the salary as it stands. None where FibreFlow did not
 * settle whether the day is an ordinary one, or the day's length or the rate cannot be told.
 */
import type { DbRow } from '@/lib/neon';
import { fmtDate } from '@/lib/fmtDate';
import { listPayrollRunEmployees } from '../payrollEmployeeService';
import { payFrequencyOf, runPeriodOf } from '../payrollFrequency';
import { describeHolidayPay, publicHolidaysBetween, salariedHolidayPay } from '../payrollHolidayPay';
import { overtimeHourlyRate } from '../payrollRunInputUnits';
import { isSalaried } from '../payrollRunHolidayRead';
import { monthBounds } from '../payrollRunPeriodInputsRead';
import { monthlyBasicOf } from '../payrollRunUnitsRead';
import type { HeldLine } from './externalHoursTypes';

export interface HolidayProposal { amount: number; basis: string }
export type ProposedLine = HeldLine & { proposal?: HolidayProposal };

export interface ProposalTerms { dayHours: number; hourlyRate: number; startDate: string; endDate: string | null }

/** Pure: the proposal for one held line, `dates` being the public holidays of the run's period; none for any other line. */
export function holidayProposal(line: HeldLine, terms: ProposalTerms, dates: readonly string[]): HolidayProposal | undefined {
  const { hourType, workDate, hours, ordinaryDay } = line;
  if (hourType !== 'public_holiday' || !dates.includes(workDate)) return undefined;
  if (ordinaryDay !== 'yes' && ordinaryDay !== 'saturday' && ordinaryDay !== 'sunday') return undefined;
  if (workDate < terms.startDate || (terms.endDate !== null && workDate > terms.endDate)) return undefined;
  const work = { hoursWorked: hours, dayHours: terms.dayHours, ordinaryDay: ordinaryDay === 'yes' };
  return { amount: salariedHolidayPay(work, terms.hourlyRate).amountCents / 100, basis: describeHolidayPay(work) };
}

/** Adds the proposals to the held workers' lines; reads nothing when no line could have one. */
export async function withHolidayProposals<W extends { employeeId: string | null; lines: HeldLine[] }>(
  companyId: string, run: DbRow, held: W[],
): Promise<Array<W & { lines: ProposedLine[] }>> {
  if (!held.some((w) => w.employeeId && w.lines.some((l) => l.hourType === 'public_holiday'))) return held;
  const period = runPeriodOf(run);
  const { from, to } = monthBounds(period);
  const dates = publicHolidaysBetween(from, to);
  if (dates.length === 0) return held;
  const employees = await listPayrollRunEmployees(companyId, period, payFrequencyOf(run.pay_frequency));
  const out: Array<W & { lines: ProposedLine[] }> = [];
  // One after another: under withAuth these share the request's one connection.
  for (const w of held) {
    const e = employees.find((x) => x.id === w.employeeId);
    const dayHours = Number(e?.hoursPerDay ?? 0);
    const rate = e && isSalaried(e) && dayHours > 0 && w.lines.some((l) => l.hourType === 'public_holiday')
      ? overtimeHourlyRate(e, await monthlyBasicOf(companyId, e, period)) : null;
    if (!e || rate == null) { out.push(w); continue; }
    const terms = { dayHours, hourlyRate: rate, startDate: fmtDate(e.startDate), endDate: e.endDate ? fmtDate(e.endDate) : null };
    out.push({ ...w, lines: w.lines.map((l) => { const proposal = holidayProposal(l, terms, dates); return proposal ? { ...l, proposal } : l; }) });
  }
  return out;
}
