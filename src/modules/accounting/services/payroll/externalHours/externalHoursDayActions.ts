/**
 * Payroll's two buttons on a day held at a month end (#1662, B4): "Add to this run" writes exactly that day through the writer
 * a FibreFlow push uses (writeCell), and records it as FibreFlow's on that cell; "Dismiss" takes it off the list with a
 * reason, undone on the same run while it is open. Each acts only on the version and hours the banner showed, checked under
 * the company lock a push also takes, and leaves an audit row. Every refusal comes before the first write or
 * rolls the savepoint back (a 4xx commits).
 */
import { sql, withSavepoint } from '@/lib/neon';
import type { DbRow } from '@/lib/neon';
import { fmtDate } from '@/lib/fmtDate';
import { assertNotImpersonating } from '@/lib/auth/impersonationGuard';
import { logAuditOrThrow } from '@/modules/accounting/services/core/auditTrailService';
import { formatDisplayDate } from '@/utils/dateFormat';
import type { ComponentChangeActor } from '../payrollComponentAudit';
import { getEmployeeComponents } from '../payrollComponentService';
import { getPayrollEmployee } from '../payrollEmployeeService';
import { isRunInputUnitRow } from '../payrollRunInputUnits';
import { PayrollRunInputRefusedError } from '../payrollRunInputRefused';
import { lockCompanyPayrollApprovals, lockPayrollRunHeader } from '../payrollRunLock';
import { listEditableComponents } from '../payrollRunPeriodInputs';
import type { RunPeriod } from '../payrollRunPeriodInputsRead';
import { payrollRunReadDate } from '../payrollRunReadDate';
import { unitRows } from '../payrollRunUnitsRead';
import { writeCell } from './externalHoursApply';
import { dayKey, dayStates, monthEndDays, type MonthEndDay, type SeenDay } from './externalHoursHeldDays';
import { hasNumberRun } from './externalHoursIdentity';
import { monthName } from './externalHoursMonthEnd';
import { notOnRunReason, OPEN_STATUSES, regularRuns, type RunSlot } from './externalHoursRuns';
import { latestContributions, type Contribution } from './externalHoursStore';
import { EXTERNAL_HOURS_SOURCE, type ContributionKind } from './externalHoursTypes';

const refuse = (message: string, status: 400 | 404 | 409 = 409) => new PayrollRunInputRefusedError(status, message);
const hrs = (hundredths: number) => (hundredths / 100).toFixed(2);
const KIND_LABEL: Record<ContributionKind, string> = { ordinary: 'hours', day: 'days', overtime_1_5: 'overtime at 1.5x', overtime_2: 'overtime at 2x' };
const periodOf = (r: Pick<RunSlot, 'periodStart' | 'periodEnd'>): RunPeriod =>
  ({ year: Number(r.periodStart.slice(0, 4)), month: Number(r.periodStart.slice(5, 7)), start: r.periodStart, end: r.periodEnd });

/** The open monthly run the button was pressed on, under the locks the pay-run grid takes. */
async function openMonthlyRun(companyId: string, runId: string): Promise<RunSlot> {
  await assertNotImpersonating();
  await lockCompanyPayrollApprovals(runId, companyId);
  const run = await lockPayrollRunHeader(runId, companyId);
  if (!run) throw refuse('Payroll run not found', 404);
  if (run.run_kind !== 'regular' || run.pay_frequency !== 'monthly') throw refuse('Held days are dealt with on a regular monthly pay run.');
  if (!OPEN_STATUSES.has(String(run.status))) throw refuse(`This run is ${String(run.status)}: its held days can no longer be changed here. Open the next run.`);
  return {
    runId, status: String(run.status), payFrequency: 'monthly',
    periodStart: fmtDate(run.period_start as Date | string), periodEnd: fmtDate(run.period_end as Date | string),
  };
}

/** Call only after openMonthlyRun: its company lock keeps a push from changing the day between this read and the write. */
async function heldDay(companyId: string, seen: SeenDay, run: RunSlot): Promise<MonthEndDay> {
  const day = (await monthEndDays(companyId)).find((d) => dayKey(d) === dayKey(seen));
  if (!day) throw refuse('That day is no longer held: reload the run.');
  if (day.version !== seen.version || day.hundredths !== Math.round(seen.hours * 100)) {
    throw refuse('FibreFlow sent this week again after the page was loaded: reload the run and check the day.');
  }
  if (day.workDate > run.periodEnd) throw refuse('That day is after this run\'s pay period: deal with it on its own month\'s run.');
  return day;
}

/** What the cell shows now, in hundredths (of a day for `day`). */
async function cellHundredths(companyId: string, period: RunPeriod, employeeId: string, kind: ContributionKind): Promise<number> {
  const sum = (rows: Array<{ quantity?: unknown }>) => rows.reduce((t, r) => t + Math.round(Number(r.quantity) * 100), 0);
  if (kind === 'overtime_1_5' || kind === 'overtime_2') {
    const multiplier = kind === 'overtime_1_5' ? 1.5 : 2;
    return sum((await unitRows(sql, companyId, period, [employeeId], false)).filter((r) => Number(r.rate_multiplier) === multiplier));
  }
  const editable = await listEditableComponents(companyId);
  return sum((await getEmployeeComponents(employeeId, companyId, payrollRunReadDate(period), period.start))
    .filter((c) => c.quantity != null && !isRunInputUnitRow(c) && editable.some((e) => e.id === c.component.id)));
}

const onCell = (prior: readonly Contribution[], employeeId: string, periodStart: string, kind: ContributionKind) =>
  prior.filter((c) => c.employeeId === employeeId && c.payFrequency === 'monthly' && c.periodStart === periodStart && c.kind === kind);

/**
 * A day of an earlier month is refused where it may already have been paid there: its own month's run is still open (it is
 * added there instead), or that run pays more of this kind than FibreFlow wrote, which someone may have typed for this day.
 */
async function assertNotPaidInItsOwnMonth(companyId: string, run: RunSlot, day: MonthEndDay, prior: readonly Contribution[]): Promise<void> {
  if (day.workDate >= run.periodStart) return;
  const month = monthName(day.workDate);
  for (const own of (await regularRuns(companyId, day.workDate, day.workDate)).filter((r) => r.payFrequency === 'monthly')) {
    if (OPEN_STATUSES.has(own.status)) throw refuse(`The ${month} pay run is still open: add this day there.`);
    const written = onCell(prior, day.employeeId, own.periodStart, day.kind).reduce((t, c) => t + c.quantity, 0);
    const paid = await cellHundredths(companyId, periodOf(own), day.employeeId, day.kind);
    if (paid > written) {
      throw refuse(`Not added: the ${month} run already pays ${hrs(paid)} of ${KIND_LABEL[day.kind]} for ${day.workerName}, of which FibreFlow wrote `
        + `${hrs(written)}, so this day may have been paid there. If it was not, enter it on this run yourself. Then dismiss this line.`);
    }
  }
}

async function audit(companyId: string, actor: ComponentChangeActor, day: MonthEndDay, what: string, run: RunSlot, reason: string | null): Promise<void> {
  await logAuditOrThrow({
    companyId, userId: actor.userId, userEmail: actor.userEmail, action: what === 'added to the run' ? 'create' : 'update',
    entityType: 'payroll_external_held_day', entityId: day.employeeId, entityRef: `${day.workDate} ${day.hourType}`,
    changes: { fields: [
      { field: 'held_day', old: null, new: what, label: `FibreFlow day of ${formatDisplayDate(day.workDate)}` },
      { field: 'hours', old: null, new: hrs(day.hundredths), label: 'Hours' },
      { field: 'run', old: null, new: `${run.periodStart} to ${run.periodEnd}`, label: 'Pay run' },
      ...(reason ? [{ field: 'reason', old: null, new: reason, label: 'Reason' }] : []),
    ] },
  });
}

export async function addHeldDay(companyId: string, runId: string, ref: SeenDay, actor: ComponentChangeActor): Promise<void> {
  const run = await openMonthlyRun(companyId, runId);
  const day = await heldDay(companyId, ref, run);
  const state = (await dayStates(companyId)).get(dayKey(ref));
  if (state?.added != null) {
    throw refuse(`${hrs(state.added)} hours of this day were already added.`
      + (state.added === day.hundredths ? '' : ` FibreFlow now sends ${hrs(day.hundredths)}: correct the difference on the run by hand, then dismiss this line.`));
  }
  if (state?.dismissed.has(day.hundredths)) throw refuse('This day was dismissed: undo the dismissal first.');
  const employee = await getPayrollEmployee(ref.employeeId, companyId);
  if (!employee || employee.payFrequency !== 'monthly') throw refuse(`${day.workerName} is no longer paid monthly: enter this day by hand, then dismiss it.`);
  const off = await notOnRunReason(companyId, {
    id: employee.id, payFrequency: 'monthly', endDate: employee.endDate ? fmtDate(employee.endDate) : null,
  }, [run], [run.periodStart], new Map());
  if (off) throw refuse(`Not added. ${off}`);

  const prior = await latestContributions(companyId, ref.lockId, [ref.employeeId]);
  await assertNotPaidInItsOwnMonth(companyId, run, day, prior);
  const cell = onCell(prior, day.employeeId, run.periodStart, day.kind);
  const expected = cell.reduce((t, c) => t + c.quantity, 0);
  const quantity = day.kind === 'day' ? 100 : day.hundredths;
  const current = await cellHundredths(companyId, periodOf(run), day.employeeId, day.kind);
  if (current !== expected) {
    throw refuse(`Not added: ${day.workerName}'s ${KIND_LABEL[day.kind]} on this run was changed by hand. It shows ${hrs(current)}, and FibreFlow `
      + `has ${hrs(expected)} there (adding ${hrs(quantity)} would make ${hrs(expected + quantity)}). Correct the run by hand, then dismiss this line.`);
  }
  const days: Record<string, number> = {};
  if (day.kind === 'overtime_1_5' || day.kind === 'overtime_2') {
    for (const c of cell) for (const [date, h] of Object.entries(c.days)) days[date] = (days[date] ?? 0) + h;
    days[day.workDate] = (days[day.workDate] ?? 0) + quantity;
  }

  await withSavepoint('ext_hours_add_day', async () => {
    await writeCell(companyId, {
      runId, employeeId: day.employeeId, payFrequency: 'monthly', periodStart: run.periodStart, periodEnd: run.periodEnd,
      kind: day.kind, expected, target: expected + quantity, days,
    }, actor);
    // The unique index is what makes a day addable once, whatever else is running: a second row undoes its write. Written
    // after the calculation the write ran, so approval asks for one more (heldDayRecalculateRefusal).
    const added = (await sql`
      INSERT INTO payroll_external_hours_resolutions (company_id, source, external_lock_id, employee_id, work_date, hour_type, hours,
        action, run_id, pay_frequency, period_start, period_end, kind, quantity, created_by)
      VALUES (${companyId}::uuid, ${EXTERNAL_HOURS_SOURCE}, ${ref.lockId}, ${ref.employeeId}::uuid, ${day.workDate}::date, ${day.hourType},
        ${day.hundredths / 100}, 'added', ${runId}::uuid, 'monthly', ${run.periodStart}::date, ${run.periodEnd}::date, ${day.kind},
        ${quantity / 100}, ${actor.userId})
      ON CONFLICT (company_id, source, external_lock_id, employee_id, work_date, hour_type) WHERE action = 'added' DO NOTHING
      RETURNING seq
    `) as DbRow[];
    if (added.length === 0) throw refuse('This day was already added.');
    await audit(companyId, actor, day, 'added to the run', run, null);
  });
}

async function recordDismissal(
  companyId: string, runId: string, day: MonthEndDay, hundredths: number, action: 'dismissed' | 'restored', reason: string | null, userId: string,
): Promise<void> {
  await sql`
    INSERT INTO payroll_external_hours_resolutions (company_id, source, external_lock_id, employee_id, work_date, hour_type, hours, action, reason, run_id, created_by)
    VALUES (${companyId}::uuid, ${EXTERNAL_HOURS_SOURCE}, ${day.lockId}, ${day.employeeId}::uuid, ${day.workDate}::date, ${day.hourType},
      ${hundredths / 100}, ${action}, ${reason}, ${runId}::uuid, ${userId})
  `;
}

export async function dismissHeldDay(companyId: string, runId: string, ref: SeenDay, reason: string, actor: ComponentChangeActor): Promise<void> {
  const why = reason.trim();
  if (why.length === 0 || why.length > 300) throw refuse('Say why this day is dismissed, in up to 300 characters.', 400);
  if (hasNumberRun(why)) throw refuse('Leave ID and passport numbers out of the reason.', 400);
  const run = await openMonthlyRun(companyId, runId);
  const day = await heldDay(companyId, ref, run);
  const state = (await dayStates(companyId)).get(dayKey(ref));
  if (state?.added === day.hundredths) throw refuse('This day was already added.');
  if (state?.dismissed.has(day.hundredths)) throw refuse('This day is already dismissed.');
  await recordDismissal(companyId, runId, day, day.hundredths, 'dismissed', why, actor.userId);
  await audit(companyId, actor, day, 'dismissed', run, why);
}

/** Undo the dismissals made on this run, while it is open. */
export async function restoreHeldDay(companyId: string, runId: string, ref: SeenDay, actor: ComponentChangeActor): Promise<void> {
  const run = await openMonthlyRun(companyId, runId);
  const day = await heldDay(companyId, ref, run);
  const here = [...((await dayStates(companyId)).get(dayKey(ref))?.dismissed ?? [])].filter(([, d]) => d.runId === runId);
  if (here.length === 0) throw refuse('Nothing to undo: a dismissal is undone on the run it was made on, while that run is open.');
  for (const [hundredths] of here) await recordDismissal(companyId, runId, day, hundredths, 'restored', null, actor.userId);
  await audit(companyId, actor, day, 'dismissal undone', run, null);
}
