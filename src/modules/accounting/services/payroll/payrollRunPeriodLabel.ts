/**
 * How a pay run is named when a directive change or refusal speaks of it (wave 7 FW2): a month can hold several weekly
 * runs, so a weekly or fortnightly run goes by its own days. A monthly run keeps its 'YYYY-MM' in both, as every message
 * and leaver-exit audit row written before weekly directives has it.
 * The row carries pay_frequency, period_year, period_month, period_start and period_end.
 */
import type { DbRow } from '@/lib/neon';
import { dateColumnOf } from './payrollFrequency';
import { formatDayRange } from './payrollPayWeek';

const ownDays = (r: DbRow): { start: string; end: string } | null => {
  const [start, end] = [dateColumnOf(r.period_start), dateColumnOf(r.period_end)];
  return r.pay_frequency !== 'monthly' && start && end ? { start, end } : null;
};
const month = (r: DbRow): string => `${String(r.period_year)}-${String(r.period_month).padStart(2, '0')}`;

/** For people: '2026-06', or '8–14 Jun 2026'. */
export function runPeriodLabel(r: DbRow): string {
  const days = ownDays(r);
  return days ? formatDayRange(days.start, days.end) : month(r);
}

/** For the audit row: '2026-06', or the run's first day, '2026-06-08'. */
export const runPeriodKey = (r: DbRow): string => ownDays(r)?.start ?? month(r);
