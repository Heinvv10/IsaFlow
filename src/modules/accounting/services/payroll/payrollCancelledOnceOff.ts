/**
 * What a cancelled once-off (migration 1084) means, in one place: the row is read for dates up to `cancelled_after`,
 * as before it was cancelled, and for none after. Every query that reads payroll_employee_components to decide what
 * is paid, held or standing applies it (census: tests/unit/guards/payrollCancelledReadCensus).
 */
import { sql } from '@/lib/neon';

/** The date of a question about runs still to come, or about the row as it stands: every cancellation applies. */
export const RUNS_TO_COME = '9999-12-31';

export const readableOn = (cancelledAfter: string | null, date: string): boolean =>
  cancelledAfter === null || date <= cancelledAfter;

/** The SQL twin of readableOn, over an alias of payroll_employee_components. One unsafe fragment, no nested template. */
export function stillReadAt(alias: 'pec' | 'c' | 'ec' | 'o', date: string) {
  return sql.unsafe(`(${alias}.cancelled_after IS NULL OR $1::date <= ${alias}.cancelled_after)`, [date]);
}
