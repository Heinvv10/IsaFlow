/**
 * Date anchor for the financial-year-end-change suites. Nothing is hardcoded: the route, the change record's
 * applied_at (the database's now()) and s27(4)(b) ("a new year end must be later than the filing date") all read
 * the real clock, so a fixed calendar goes stale. The scenario is anchored on the financial year that STARTS
 * 7 months before this month, so today is always that year's 8th month (the original fixture: a March start,
 * filed on 23 Oct). mo*(k) is the k-th month of that year, counted from 0.
 */
import { todayLocal } from '@/modules/accounting/services/gl/financialYearEndChangeService';

export const TODAY = todayLocal();
const [year, month] = TODAY.split('-').map(Number) as [number, number];
export const todayYear = year;
const idx0 = year * 12 + (month - 1) - 7;
const yearOf = (k: number) => Math.floor((idx0 + k) / 12);
/** Calendar month 1-12 of month k. */
export const moNo = (k: number) => ((idx0 + k) % 12) + 1;
const pad = (n: number) => String(n).padStart(2, '0');
export const moStart = (k: number) => `${yearOf(k)}-${pad(moNo(k))}-01`;
export const moEnd = (k: number) => `${yearOf(k)}-${pad(moNo(k))}-${pad(new Date(Date.UTC(yearOf(k), moNo(k), 0)).getUTCDate())}`;
/** The day before month k's last day. */
export const moEndMinus = (k: number, days: number) => {
  const d = new Date(`${moEnd(k)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
};
export const START = moStart(0);
/** The year of months 0-11 is numbered by its end year. */
export const FY_LABEL = yearOf(11);
