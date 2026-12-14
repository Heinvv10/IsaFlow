/**
 * The company's pay week (wave 6 FQd; grill F17; Hein ruling §0a.13), stored in payroll_company_settings (999a).
 * No row means the defaults (Monday-Sunday, paid Friday, no fortnight anchor).
 *
 * THE LOCK. A final (payRunFinalSql) regular weekly or fortnightly run paid in this tax year or later fixes the week:
 *   - the start day and the pay day, once any such weekly or fortnightly run is final;
 *   - the fortnight anchor, once a fortnightly one is (a first anchor may still be set beside final weekly runs).
 * OPEN RUNS (FW1 review, #1973). A regular weekly or fortnightly run that is not final and not cancelled, of any tax
 * year, also holds the start day and pay day (and a fortnightly one the anchor): its pay date is already fixed, so a
 * one-day move of the pay weekday mixed with it repeats or skips a vehicle pay-day slot (fringeBenefits.payDaySlot).
 * That covers finishing last tax year's runs after 1 March. Approve or delete the run first.
 * A change to a fixed or held setting is 409 PAY_WEEK_LOCKED, judged under the company's payroll-approval lock (the one
 * approvePayrollRun takes) before any write, so no run is approved or created between the check and the write.
 * "This tax year" is the SA tax year (1 March - end February) of today in Johannesburg.
 *
 * Each change writes one audit_log `update` row (one field entry per setting that moved); an unchanged value writes
 * nothing. updated_by / updated_at are the table's stamp trigger's, never written here.
 */
import { sql, withTransaction } from '@/lib/neon';
import type { DbRow, TxSql } from '@/lib/neon';
import { todayInSast } from '@/lib/saDateParser';
import { logAuditOrThrow } from '@/modules/accounting/services/core/auditTrailService';
import { lockCompanyPayrollForComponentChange } from './payrollCompanyLock';
import { payRunFinalSql } from './payRunFinalSql';
import { dateColumnOf } from './payrollFrequency';
import { taxYearStartOf } from './payFrequencyPeriods';
import { DEFAULT_PAY_WEEK, dayName, type PayWeekSettings } from './payrollPayWeek';
import type { EmployeeEmailActor } from './payrollEmployeeEmail';

export interface PayWeekState extends PayWeekSettings {
  /** Fixed for the tax year: the start day and pay day (a final weekly or fortnightly run), the anchor (a final fortnightly run). */
  locked: { week: boolean; anchor: boolean };
}

export class PayWeekLockedError extends Error {
  readonly code = 'PAY_WEEK_LOCKED';
  constructor(what: string, open = false) {
    super(open
      ? `The ${what} cannot change while a weekly or fortnightly run is not yet approved: its pay date is already set. Approve or delete that run first.`
      : `The ${what} is locked for this tax year because an approved weekly or fortnightly run uses it. You can change it from 1 March.`);
    this.name = 'PayWeekLockedError';
  }
}

/** Today in Johannesburg, 'YYYY-MM-DD'. */
export const todaySast = (): string => todayInSast();

/** 1 March of the SA tax year that holds `day` ('YYYY-MM-DD'): payFrequencyPeriods' (pure, so fringeBenefits can share it). */
export { taxYearStartOf };

const settingsOf = (r: DbRow | undefined): PayWeekSettings => (r ? {
  payWeekStartDow: Number(r.pay_week_start_dow), payWeekday: Number(r.pay_weekday), fortnightAnchor: dateColumnOf(r.fortnight_anchor),
} : { ...DEFAULT_PAY_WEEK });

async function lockedFor(db: TxSql, companyId: string, today: string): Promise<PayWeekState['locked']> {
  const rows = (await db`
    SELECT bool_or(true) AS week, bool_or(h.pay_frequency = 'fortnightly') AS anchor
      FROM payroll_run_headers h
     WHERE h.company_id = ${companyId}::uuid AND h.run_kind = 'regular' AND h.pay_frequency IN ('weekly', 'fortnightly')
       AND ${sql.unsafe(payRunFinalSql('h'))}
       AND COALESCE(h.run_date::date, h.period_end) >= ${taxYearStartOf(today)}::date
  `) as DbRow[];
  return { week: rows[0]?.week === true, anchor: rows[0]?.anchor === true };
}

/** Held by an open (not final, not cancelled) regular weekly or fortnightly run of any tax year: see OPEN RUNS. */
async function heldByOpenRuns(db: TxSql, companyId: string): Promise<PayWeekState['locked']> {
  const rows = (await db`
    SELECT bool_or(true) AS week, bool_or(h.pay_frequency = 'fortnightly') AS anchor
      FROM payroll_run_headers h
     WHERE h.company_id = ${companyId}::uuid AND h.run_kind = 'regular' AND h.pay_frequency IN ('weekly', 'fortnightly')
       AND h.status <> 'cancelled' AND NOT ${sql.unsafe(payRunFinalSql('h'))}
  `) as DbRow[];
  return { week: rows[0]?.week === true, anchor: rows[0]?.anchor === true };
}

/** The company's pay week (the defaults when it has no settings row). */
export async function readPayWeekSettings(companyId: string, db: TxSql = sql): Promise<PayWeekSettings> {
  const rows = (await db`
    SELECT pay_week_start_dow, pay_weekday, fortnight_anchor FROM payroll_company_settings WHERE company_id = ${companyId}::uuid
  `) as DbRow[];
  return settingsOf(rows[0]);
}

export async function readPayWeekState(companyId: string, today = todaySast()): Promise<PayWeekState> {
  return { ...(await readPayWeekSettings(companyId)), locked: await lockedFor(sql, companyId, today) };
}

/** Store `next` (already judged by judgePayWeekSettings). Throws PayWeekLockedError before any write. */
export async function setPayWeekSettings(
  companyId: string, next: PayWeekSettings, actor: EmployeeEmailActor, today = todaySast(),
): Promise<PayWeekState> {
  await withTransaction(async (tx) => {
    await lockCompanyPayrollForComponentChange(tx, companyId);
    const before = settingsOf(((await tx`
      SELECT pay_week_start_dow, pay_weekday, fortnight_anchor FROM payroll_company_settings
       WHERE company_id = ${companyId}::uuid FOR UPDATE
    `) as DbRow[])[0]);
    const moved = ([
      ['payWeekStartDow', 'pay_week_start_dow', 'Pay week starts'],
      ['payWeekday', 'pay_weekday', 'Pay day'],
      ['fortnightAnchor', 'fortnight_anchor', 'Fortnight starts'],
    ] as const).filter(([k]) => before[k] !== next[k]);
    if (moved.length === 0) return;
    const locked = await lockedFor(tx, companyId, today);
    if (locked.week && moved.some(([k]) => k !== 'fortnightAnchor')) throw new PayWeekLockedError('pay week');
    if (locked.anchor && moved.some(([k]) => k === 'fortnightAnchor')) throw new PayWeekLockedError('fortnight start');
    const held = await heldByOpenRuns(tx, companyId);
    if (held.week && moved.some(([k]) => k !== 'fortnightAnchor')) throw new PayWeekLockedError('pay week', true);
    if (held.anchor && moved.some(([k]) => k === 'fortnightAnchor')) throw new PayWeekLockedError('fortnight start', true);
    await tx`
      INSERT INTO payroll_company_settings (company_id, pay_week_start_dow, pay_weekday, fortnight_anchor)
      VALUES (${companyId}::uuid, ${next.payWeekStartDow}, ${next.payWeekday}, ${next.fortnightAnchor}::date)
      ON CONFLICT (company_id) DO UPDATE SET pay_week_start_dow = EXCLUDED.pay_week_start_dow,
        pay_weekday = EXCLUDED.pay_weekday, fortnight_anchor = EXCLUDED.fortnight_anchor
    `;
    const shown = (k: keyof PayWeekSettings, s: PayWeekSettings): string | null =>
      k === 'fortnightAnchor' ? s.fortnightAnchor : dayName(s[k]);
    await logAuditOrThrow({
      companyId, userId: actor.userId, userEmail: actor.userEmail, action: 'update', entityType: 'payroll_company_settings',
      entityId: companyId,
      changes: { fields: moved.map(([k, field, label]) => ({ field, old: shown(k, before), new: shown(k, next), label })) },
      ip: actor.ip, userAgent: actor.userAgent, sessionId: actor.sessionId ?? undefined,
    });
  });
  return readPayWeekState(companyId, today);
}
