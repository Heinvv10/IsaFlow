/**
 * Which pay run a FibreFlow day lands in: the employee's own pay frequency's REGULAR run whose dates hold the day (an
 * off-cycle run pays only what it was created with). A cancelled run is no run. Reads only.
 */
import { sql } from '@/lib/neon';
import type { DbRow } from '@/lib/neon';
import { fmtDate } from '@/lib/fmtDate';
import { ExternalHoursRefused } from './externalHoursTypes';

export interface RunSlot {
  runId: string;
  status: string;
  payFrequency: string;
  periodStart: string;
  periodEnd: string;
}

/** Statuses the pay-run grid may still write (payrollRunPeriodInputs EDITABLE_STATUSES): before approval. */
export const OPEN_STATUSES: ReadonlySet<string> = new Set(['draft', 'calculated']);

/** The cell a contribution sits on: one employee's pay period of one frequency. */
export const periodKey = (payFrequency: string, periodStart: string) => `${payFrequency}|${periodStart}`;

/** Every non-cancelled regular run overlapping [from, to], or starting on one of `starts` (a period an earlier version wrote). */
export async function regularRuns(companyId: string, from: string, to: string, starts: readonly string[] = []): Promise<RunSlot[]> {
  const rows = (await sql`
    SELECT id::text AS id, status, pay_frequency, period_start, period_end FROM payroll_run_headers
     WHERE company_id = ${companyId}::uuid AND run_kind = 'regular' AND status <> 'cancelled'
       AND ((period_start <= ${to}::date AND period_end >= ${from}::date) OR period_start = ANY(${starts}::date[]))
  `) as DbRow[];
  return rows.map((r) => ({
    runId: String(r.id), status: String(r.status), payFrequency: String(r.pay_frequency),
    periodStart: fmtDate(r.period_start as Date | string), periodEnd: fmtDate(r.period_end as Date | string),
  }));
}

/** The run of this frequency holding `date`. None open yet is retryable (payroll opens the month after FF locks the week). */
export function runFor(runs: readonly RunSlot[], payFrequency: string, date: string): RunSlot {
  const found = runs.filter((r) => r.payFrequency === payFrequency && r.periodStart <= date && r.periodEnd >= date);
  if (found.length > 1) {
    throw new ExternalHoursRefused(409, 'RUN_AMBIGUOUS', `More than one ${payFrequency} pay run covers ${date}: cancel the extra run, then FibreFlow sends again.`);
  }
  if (found.length === 0) {
    throw new ExternalHoursRefused(409, 'RUN_NOT_OPEN', `No ${payFrequency} pay run covers ${date} yet. Open it in IsaFlow; FibreFlow tries again.`);
  }
  return found[0]!;
}

/** The run on a stored contribution's cell, by frequency and period start. */
export function runOfPeriod(runs: readonly RunSlot[], payFrequency: string, periodStart: string): RunSlot {
  const found = runs.filter((r) => r.payFrequency === payFrequency && r.periodStart === periodStart);
  if (found.length !== 1) {
    throw new ExternalHoursRefused(409, 'RUN_NOT_OPEN',
      `The ${payFrequency} pay run from ${periodStart} that FibreFlow wrote to earlier is not open: open it again so this week's change can replace those hours.`);
  }
  return found[0]!;
}

/** A run past draft refuses the whole push: after approval a correction goes into the next run as an adjustment (ruling 4). */
export function assertOpen(run: RunSlot): void {
  if (OPEN_STATUSES.has(run.status)) return;
  throw new ExternalHoursRefused(409, 'RUN_NOT_DRAFT',
    `The ${run.payFrequency} pay run ${run.periodStart} to ${run.periodEnd} is ${run.status}: FibreFlow's hours change only a run that is not yet approved. `
    + 'Put the correction on the next run as an adjustment.');
}
