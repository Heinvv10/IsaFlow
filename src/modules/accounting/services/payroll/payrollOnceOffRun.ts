/**
 * The writers' refusal for a weekly or fortnightly employee: a once-off is refused only when no run can still pay it
 * (payrollOnceOffOwner), so it is never accepted and then dropped.
 */
import type { DbRow, TxSql } from '@/lib/neon';
import { EmployeeComponentRefused } from './payrollEmployeeComponentRefused';
import { dateColumnOf } from './payrollFrequency';
import { onceOffPayingPeriod, type OnceOffTerms, type OnceOffWindow } from './payrollOnceOffOwner';
import { formatDay, type PeriodFrequency } from './payrollPayWeek';
import { readPayWeekSettings } from './payrollPayWeekSettings';
import type { PaidPeriod } from './payrollComponentPaidMonths';

export interface PeriodEmployee { frequency: PeriodFrequency; startDate: string | null; endDate: string | null }

/** The employee as a weekly or fortnightly one, or null (monthly, or not this company's). */
export async function periodEmployeeOf(db: TxSql, companyId: string, employeeId: string): Promise<PeriodEmployee | null> {
  const row = ((await db`
    SELECT pay_frequency, start_date, end_date FROM payroll_employees WHERE id = ${employeeId}::uuid AND company_id = ${companyId}::uuid
  `) as DbRow[])[0];
  const frequency = row?.pay_frequency;
  if (frequency !== 'weekly' && frequency !== 'fortnightly') return null;
  return { frequency, startDate: dateColumnOf(row!.start_date), endDate: dateColumnOf(row!.end_date) };
}

/**
 * Refuses a once-off no run of the employee's frequency can still pay. `before`: the window it has now (Edit dates); one
 * that no run could pay already is not held to this. A reopened run is open again: it does not count as paid.
 */
export async function refuseOnceOffNoRunPays(
  db: TxSql, companyId: string, employee: PeriodEmployee, after: OnceOffWindow, before: OnceOffWindow | null, paid: PaidPeriod[],
): Promise<void> {
  const { frequency, startDate, endDate } = employee;
  const payWeek = await readPayWeekSettings(companyId, db);
  // No first fortnight set: there are no fortnightly periods, so no run has been paid and none can be named.
  if (frequency === 'fortnightly' && !payWeek.fortnightAnchor) return;
  const paidThrough = paid.filter((p) => p.frequency === frequency && !p.reopened)
    .reduce<string | null>((last, p) => (last === null || p.runEnd! > last ? p.runEnd! : last), null);
  const terms: OnceOffTerms = { paidThrough, startDate, endDate };
  const pays = (w: OnceOffWindow, t: OnceOffTerms) => onceOffPayingPeriod(w, frequency, payWeek, t) !== null;
  if (pays(after, terms) || (before !== null && !pays(before, terms))) return;
  if (!pays(after, { paidThrough: null, startDate, endDate: null })) {
    throw new EmployeeComponentRefused(`The employee starts on ${formatDay(startDate!)}, after the last run that could pay `
      + 'this once-off. Date it from the start date.');
  }
  if (!pays(after, { paidThrough: null, startDate, endDate })) {
    throw new EmployeeComponentRefused(`The employee left on ${formatDay(endDate!)}: no run pays a once-off dated after that.`);
  }
  throw new EmployeeComponentRefused(`Every ${frequency} run that could pay this once-off is already paid (paid up to `
    + `${formatDay(paidThrough!)}). Date it after that, or reopen the paid run first.`);
}
