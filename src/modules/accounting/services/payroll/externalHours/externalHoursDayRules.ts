/**
 * The rules that turn on the DAY rather than the hour type (#1662), pure: whether a day is one of the worker's ordinary working
 * days, whether a day-paid day is full, and the BCEA s18 minimum for a public holiday worked. A reason holds the line.
 *
 * BCEA s18(2): on a day the employee would ordinarily work, not working it pays the ordinary wage for the day (a); working it
 * pays at least double that, or, if greater, that plus the amount earned for the time worked (b). s18(3): working a holiday on
 * a day they would not ordinarily work pays the ordinary daily wage plus the amount earned for the work. IsaFlow writes 2x the
 * hours worked, so the line is held, never topped up, where 2x the hours is under that minimum.
 */
import type { MappingTerms } from './externalHoursMapping';
import type { ExternalHoursLine, OrdinaryDay } from './externalHoursTypes';

const NOT_ORDINARY: Record<Exclude<OrdinaryDay, 'yes'>, string> = {
  saturday: 'Saturday is not an ordinary working day of the company schedule',
  sunday: 'Sunday is not an ordinary working day of the company schedule',
  part_time: 'Part-time: the company schedule does not set their working days',
  short_hours: 'Their weekly hours in FibreFlow are under the full company week, so the company schedule does not set their working days',
  hours_unknown: 'FibreFlow records no weekly hours for them and their contract is not permanent, so the company schedule does not set their working days',
  contract_unknown: 'FibreFlow records no contract type that shows full-time work, so the company schedule does not set their working days',
  not_employed: 'FibreFlow does not record them as employed on this date',
  unknown: 'FibreFlow did not say this is an ordinary working day',
};

const hrs = (hundredths: number) => (hundredths / 100).toFixed(2);

/** Why a line whose pay turns on the day being an ordinary (and, for day-paid, a full) one is held, or null. */
export function dayHoldReason({ hourType, workDate, ordinaryDay, dayFraction }: ExternalHoursLine, terms: MappingTerms): string | null {
  const daily = terms.payBasis === 'daily';
  if (!(daily ? hourType === 'ordinary' || hourType === 'public_holiday_off' : terms.payBasis === 'hourly' && hourType === 'public_holiday_off')) return null;
  const byHand = daily ? 'capture the day on the run by hand if it is owed.' : 'capture the holiday hours by hand if they are owed.';
  if (hourType === 'public_holiday_off' && terms.startDate !== null && workDate < terms.startDate) {
    return `Dated before their start date in IsaFlow (${terms.startDate}): check the date, or ${byHand}`;
  }
  if (ordinaryDay !== 'yes') return `${NOT_ORDINARY[ordinaryDay]}: ${byHand}`;
  if (!daily || dayFraction === 1) return null;
  return dayFraction === null
    ? `FibreFlow did not say this is a full day: ${byHand}`
    : `Part of a day: a day-paid worker is not paid pro rata from FibreFlow, so ${byHand}`;
}

/** Why a public holiday WORKED is not written at 2x, naming the least payroll must pay (BCEA s18), or null. */
export function workedHolidayReason({ hours, ordinaryDay, dayHours }: ExternalHoursLine, terms: MappingTerms): string | null {
  const ordinary = ordinaryDay === 'yes';
  const settled = ordinary || ordinaryDay === 'saturday' || ordinaryDay === 'sunday';
  if (!settled || dayHours === null) {
    const why = settled ? 'FibreFlow did not send the length of an ordinary day' : NOT_ORDINARY[ordinaryDay as Exclude<OrdinaryDay, 'yes'>];
    return `Worked public holiday. ${why}, so IsaFlow cannot tell the BCEA s18 minimum. Work it out and enter it by hand: on a day they ordinarily work, `
      + 'at least double the day\'s wage (or the day\'s wage plus the hours worked, if more); otherwise the day\'s wage plus the hours worked.';
  }
  // A day-paid worker's rate is their daily rate over THEIR hours a day, so a longer day than the company's sets the bar.
  const day = Math.round(Math.max(dayHours, terms.payBasis === 'daily' ? terms.hoursPerDay ?? 0 : 0) * 100);
  const worked = Math.round(hours * 100);
  const minimum = ordinary ? Math.max(2 * day, day + worked) : day + worked;
  if (terms.payBasis === 'monthly') {
    return `Worked public holiday on a monthly salary: the salary already pays an ordinary day, so IsaFlow does not add 2x on top. BCEA s18 needs `
      + `at least ${hrs(ordinary ? minimum - day : minimum)} hours' pay on top of the salary: record it under Public holiday work on a monthly pay `
      + 'run (on a weekly or fortnightly run, work it out and enter it by hand).';
  }
  if (2 * worked >= minimum) return null;
  const made = ordinary ? `double an ordinary day of ${hrs(day)} hours` : `an ordinary day of ${hrs(day)} hours plus the ${hrs(worked)} worked`;
  return `Worked public holiday: BCEA s18(${ordinary ? '2)(b' : '3'}) needs at least ${hrs(minimum)} hours' pay (${made}), and 2x the hours worked gives `
    + `${hrs(2 * worked)}. Enter at least the minimum by hand.`;
}
