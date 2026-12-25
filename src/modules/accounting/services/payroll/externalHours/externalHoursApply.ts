/**
 * Apply one FibreFlow lock version to the draft pay runs (#1662 Phase 1). Order, so that every whole-push refusal comes
 * before the first write (a 4xx commits):
 *   1. the company's payroll approval lock (lock 1 of payrollRunLock's order: every pay-run writer, and every other push,
 *      waits for this one; the grid services re-take it), then replay / version checks;
 *   2. match workers, map hours (externalHoursMapping), route each day to its run, plan the cell writes; a held worker
 *      plans none, so what an earlier version of this lock wrote for them comes off, and their reason says how much;
 *   3. refuse the whole push when a run is not open, ambiguous or past draft;
 *   4. store new links, then write each employee's cells through the pay-run grid's own services in ONE savepoint per
 *      employee: a refusal there (a hand edit, no rate, not on the run, ...) undoes that employee only and holds them;
 *   5. store the push, its workers and what it left on each cell.
 * Anything but a refusal is rethrown, and the 500 rolls the whole request back.
 */
import { randomUUID } from 'crypto';
import { withSavepoint } from '@/lib/neon';
import { log } from '@/lib/logger';
import type { ComponentChangeActor } from '../payrollComponentAudit';
import { lockCompanyPayrollApprovals } from '../payrollRunLock';
import { PayrollRunInputRefusedError } from '../payrollRunInputRefused';
import { setRunHours } from '../payrollRunHoursInput';
import { setRunUnits } from '../payrollRunUnitsInput';
import { mapWorker, totalsOf } from './externalHoursMapping';
import { matchWorkers, storeLinks, type MatchOutcome, type WorkerIdentity } from './externalHoursMatch';
import { carriedOf, cellKey, planWrites, type CellWrite } from './externalHoursPlan';
import { heldAtMonthEnd, monthEndHold } from './externalHoursMonthEnd';
import { needsRefill } from './externalHoursOvertime';
import { assertOpen, notOnRunReason, OPEN_STATUSES, periodKey, regularRuns, runFor, runOfPeriod, type RunSlot } from './externalHoursRuns';
import {
  insertPush, latestContributions, latestVersion, seeVersion, overlappingLocks, previousWorkers, storedPush,
  type Contribution, type NewContribution, type PreviousWorker, type StoredWorker,
} from './externalHoursStore';
import {
  CONTRIBUTION_KINDS, ExternalHoursRefused, type ContributionKind, type ExternalHoursLine, type ExternalHoursPush, type HeldLine, type PushResult,
} from './externalHoursTypes';

const KIND_LABEL: Record<ContributionKind, string> = { ordinary: 'hours', day: 'days', overtime_1_5: 'overtime at 1.5x', overtime_2: 'overtime at 2x' };
const hrs = (hundredths: number) => (hundredths / 100).toFixed(2);
const NOTHING_ASSUMED = { onCompanySchedule: 0, onAssumedFullTime: 0 };
const NOTHING_COMPARED = { idKind: null, idMatches: [] };
const NOTHING_SENT = 'None of their hours were sent: each line says why.';
const sumOf = (list: readonly { employeeId: string; quantity: number }[], employeeId: string) =>
  list.reduce((total, c) => total + (c.employeeId === employeeId ? c.quantity : 0), 0);

function groupByWorker(lines: readonly ExternalHoursLine[]): Map<string, { identity: WorkerIdentity; lines: ExternalHoursLine[] }> {
  const out = new Map<string, { identity: WorkerIdentity; lines: ExternalHoursLine[] }>();
  for (const l of lines) {
    const g = out.get(l.workerRef) ?? { identity: { workerRef: l.workerRef, workerName: l.workerName, payrollCode: l.payrollCode, idNumber: l.idNumber, idKind: l.idKind }, lines: [] };
    g.lines.push(l);
    out.set(l.workerRef, g);
  }
  return out;
}

/** The pay-run grid's own writers, for a push and for a held day added from the banner alike. */
export async function writeCell(companyId: string, w: CellWrite & { runId: string }, actor: ComponentChangeActor): Promise<void> {
  const quantity = w.target > 0 ? w.target / 100 : null;
  const expected = w.expected > 0 ? w.expected / 100 : null;
  if (w.kind === 'ordinary' || w.kind === 'day') { // the run's Basic Salary quantity: hours or days, by pay basis
    await setRunHours(companyId, w.runId, w.employeeId, quantity, { quantity: expected, amount: null }, actor, w.kind === 'day' ? 'day' : 'hour');
    return;
  }
  const multiplier = w.kind === 'overtime_1_5' ? 1.5 : 2;
  // The same total as before is written again only where the run's row no longer fits the salary (externalHoursOvertime).
  if (w.expected === w.target && !await needsRefill(companyId, w, multiplier)) return;
  await setRunUnits(companyId, w.runId, w.employeeId, {
    kind: 'overtime', multiplier, quantity, ratePerKm: null, expectedQuantity: expected, dates: w.days,
  }, actor);
}

export async function applyExternalHours(push: ExternalHoursPush, companyId: string, actor: ComponentChangeActor): Promise<PushResult> {
  if (push.companyId !== companyId) {
    throw new ExternalHoursRefused(403, 'COMPANY_MISMATCH', 'The push names a different IsaFlow company from the one this token belongs to. Nothing was sent.');
  }
  await lockCompanyPayrollApprovals(null, companyId);
  const newest = await seeVersion(companyId, push.lockId, push.version, actor.userId);
  if (newest > push.version) {
    const applied = await latestVersion(companyId, push.lockId);
    throw new ExternalHoursRefused(409, 'STALE_VERSION', `Version ${newest} of ${push.lockId} counts: IsaFlow has received it, so the older `
      + `version ${push.version} was not taken. ${applied === null ? 'No version of this week has been applied.' : `IsaFlow last applied version ${applied}.`}`);
  }
  const stored = await storedPush(companyId, push.lockId, push.version);
  if (stored) {
    if (stored.sha256 === push.sha256) return { ...stored.result, replayed: true };
    throw new ExternalHoursRefused(409, 'VERSION_CONFLICT', `Version ${push.version} of ${push.lockId} was already received with different hours. Lock the week again to send a new version.`);
  }
  const overlap = await overlappingLocks(companyId, push.lockId, push.periodStart, push.periodEnd);
  if (overlap.length > 0) {
    throw new ExternalHoursRefused(409, 'LOCK_OVERLAP', `${push.periodStart} to ${push.periodEnd} overlaps ${overlap.join(', ')}, already received: `
      + 'the same days under two FibreFlow locks would be paid twice. Nothing was sent.');
  }

  const groups = groupByWorker(push.lines);
  const matches = await matchWorkers(companyId, [...groups.values()].map((g) => g.identity));
  const prior = await latestContributions(companyId, push.lockId, matches.flatMap((m) => (m.employee ? [m.employee.id] : [])));
  const runs = await regularRuns(companyId, push.periodStart, push.periodEnd, [...new Set(prior.map((c) => c.periodStart))]);
  const monthEnd = {
    lockId: push.lockId, periodStart: push.periodStart, periodEnd: push.periodEnd, runs, prior, before: await heldAtMonthEnd(companyId, push.lockId),
  };

  const next = new Map<string, NewContribution>();
  const ruleHeld = new Map<string, string>(); // workerRef -> reason
  const linesHeld = new Map<string, HeldLine[]>(); // workerRef -> the lines not written
  const onRun = new Map<string, ReadonlySet<string>>();
  const assumed = new Map<string, { onCompanySchedule: number; onAssumedFullTime: number }>(); // workerRef -> written lines resting on each
  for (const m of matches) {
    if (m.held || !m.employee) continue;
    const e = m.employee;
    const lines = groups.get(m.worker.workerRef)!.lines;
    const monthEndOf = e.payFrequency === 'monthly' ? monthEndHold(monthEnd, e.id) : () => null;
    const employed = lines.filter((l) => (e.endDate === null || l.workDate <= e.endDate) && !monthEndOf(l.workDate)).map((l) => l.workDate);
    const off = await notOnRunReason(companyId, e, runs, employed, onRun);
    if (off) {
      ruleHeld.set(m.worker.workerRef, off);
      // Days already held at a month end stay listed, so payroll still sees them. Only those: periodOf is never asked.
      const kept = lines.filter((l) => monthEnd.before.has(`${e.id}|${l.workDate}`));
      linesHeld.set(m.worker.workerRef, mapWorker(kept, e, () => '', monthEndOf).heldLines.filter((l) => l.monthEnd));
      continue;
    }
    const slots = new Map<string, RunSlot>();
    const mapping = mapWorker(lines, e, (date) => {
      const run = runFor(runs, e.payFrequency, date);
      const key = periodKey(run.payFrequency, run.periodStart);
      slots.set(key, run);
      return key;
    }, monthEndOf);
    linesHeld.set(m.worker.workerRef, mapping.heldLines);
    assumed.set(m.worker.workerRef, { onCompanySchedule: mapping.onCompanySchedule, onAssumedFullTime: mapping.onAssumedFullTime });
    for (const [key, quantities] of mapping.contributions) {
      const run = slots.get(key)!;
      for (const kind of CONTRIBUTION_KINDS) {
        if (quantities[kind] <= 0) continue;
        const c: NewContribution = { employeeId: e.id, payFrequency: run.payFrequency, periodStart: run.periodStart, periodEnd: run.periodEnd, runId: run.runId, kind, quantity: quantities[kind], days: mapping.dates.get(`${key}|${kind}`) ?? {}, carried: false };
        next.set(cellKey(c), c);
      }
    }
  }

  const writes = planWrites(push.lockId, prior, next);
  const located = new Map<string, Array<CellWrite & { runId: string }>>();
  for (const [employeeId, list] of writes) {
    const found = list.flatMap((w) => {
      // An unchanged cell asks for no run: one that is approved or gone is left as it is.
      if (w.expected === w.target) {
        const open = runs.filter((r) => r.payFrequency === w.payFrequency && r.periodStart === w.periodStart && OPEN_STATUSES.has(r.status));
        return open.length === 1 ? [{ ...w, runId: open[0]!.runId }] : [];
      }
      const run = runOfPeriod(runs, w.payFrequency, w.periodStart);
      assertOpen(run);
      return [{ ...w, runId: run.runId }];
    });
    if (found.length > 0) located.set(employeeId, found);
  }

  // Every whole-push refusal is behind us: from here on, rows are written.
  await storeLinks(companyId, matches, actor.userId);
  const refusedOf = new Map<string, string>(); // employeeId -> why the grid refused
  let n = 0;
  for (const [employeeId, list] of located) {
    n += 1;
    try {
      await withSavepoint(`ext_hours_${n}`, async () => { for (const w of list) await writeCell(companyId, w, actor); });
    } catch (err) {
      if (!(err instanceof PayrollRunInputRefusedError)) throw err;
      const first = list[0]!;
      refusedOf.set(employeeId, `IsaFlow did not take the change to ${KIND_LABEL[first.kind]} (${hrs(first.expected)} on the run, ${hrs(first.target)} sent) `
        + `for ${first.payFrequency} ${first.periodStart} to ${first.periodEnd}: ${err.message}`);
    }
  }

  const contributions: NewContribution[] = [];
  const employeesInPush = new Set([...next.values()].map((c) => c.employeeId));
  for (const id of new Set([...employeesInPush, ...prior.filter((c) => c.lockId === push.lockId).map((c) => c.employeeId)])) {
    if (refusedOf.has(id)) contributions.push(...carriedOf(push.lockId, prior, id));
    else contributions.push(...[...next.values()].filter((c) => c.employeeId === id));
  }

  const workers = buildWorkers(matches, groups, ruleHeld, linesHeld, refusedOf)
    .map((w) => ({ ...w, ...((w.status === 'sent' ? assumed.get(w.workerRef) : undefined) ?? NOTHING_ASSUMED) }));
  // A worker this version dropped (or no longer matches) whose earlier hours could not be taken back: named, so it is seen.
  const before = await previousWorkers(companyId, push.lockId);
  const previous = new Map(before.flatMap((p) => (p.employeeId ? [[p.employeeId, p] as const] : [])));
  for (const [employeeId, why] of refusedOf) {
    if (workers.some((w) => w.employeeId === employeeId)) continue;
    const p = previous.get(employeeId);
    const kept = `FibreFlow's earlier hours for this worker are still on the run. ${why}`;
    const same = p ? workers.find((w) => w.workerRef === p.workerRef) : undefined;
    if (same) same.reason = `${same.reason} ${kept}`;
    else workers.push({ workerRef: p?.workerRef ?? employeeId, workerName: p?.workerName ?? 'Previously sent worker', payrollCode: p?.payrollCode ?? null, employeeId, employeeNumber: null, status: 'held', reason: kept, heldLines: [], totals: null, removedHours: 0, removedDays: 0, ...NOTHING_ASSUMED, ...NOTHING_COMPARED });
  }
  noteRemoved(workers, before, prior.filter((c) => c.lockId === push.lockId), [...next.values()], refusedOf);
  workers.sort((a, b) => a.workerName.localeCompare(b.workerName) || a.workerRef.localeCompare(b.workerRef));

  const result: PushResult = {
    pushId: randomUUID(), lockId: push.lockId, version: push.version, replayed: false,
    sent: workers.filter((w) => w.status === 'sent').length, held: workers.filter((w) => w.status === 'held').length,
    workers: workers.map(({ totals: _t, removedHours: _h, removedDays: _d, onCompanySchedule: _s, onAssumedFullTime: _f, idKind: _k, idMatches: _m, ...w }) => w),
  };
  await insertPush({ companyId, periodStart: push.periodStart, periodEnd: push.periodEnd, sha256: push.sha256, createdBy: actor.userId, result, workers, contributions });
  log.info('FibreFlow hours applied', { companyId, lockId: push.lockId, version: push.version, sent: result.sent, held: result.held }, 'payrollExternalHours');
  return result;
}

/**
 * What this push takes off the run for each held worker (from the employee the previous version wrote it to), added to what
 * came off while they were already held, and said in the reason so payroll sees the total went down. Days and hours apart.
 */
function noteRemoved(
  workers: StoredWorker[], before: readonly PreviousWorker[], prior: readonly Contribution[],
  next: readonly NewContribution[], refusedOf: ReadonlyMap<string, string>,
): void {
  const byRef = new Map(before.map((p) => [p.workerRef, p]));
  for (const w of workers) {
    const last = byRef.get(w.workerRef);
    if (w.status !== 'held' || !last) continue;
    const id = last.employeeId;
    const off = (days: boolean, already: number) => {
      const carried = last.status === 'held' ? Math.round(already * 100) : 0;
      if (!id || refusedOf.has(id)) return carried;
      const mine = (c: { kind: ContributionKind }) => (c.kind === 'day') === days;
      return carried + Math.max(0, sumOf(prior.filter(mine), id) - sumOf(next.filter(mine), id));
    };
    const days = off(true, last.removedDays);
    const hours = off(false, last.removedHours);
    if (days === 0 && hours === 0) continue;
    w.removedDays = days / 100;
    w.removedHours = hours / 100;
    const what = [days > 0 ? `${hrs(days)} days` : null, hours > 0 ? `${hrs(hours)} hours` : null].filter(Boolean).join(' and ');
    w.reason = `${w.reason} ${what} from the previous push were removed; enter them by hand or fix the link.`;
  }
}

function buildWorkers(
  matches: readonly MatchOutcome[], groups: ReadonlyMap<string, { lines: ExternalHoursLine[] }>,
  ruleHeld: ReadonlyMap<string, string>, linesHeld: ReadonlyMap<string, HeldLine[]>, refusedOf: ReadonlyMap<string, string>,
): Array<Omit<StoredWorker, keyof typeof NOTHING_ASSUMED>> {
  return matches.map((m) => {
    const totals = totalsOf(groups.get(m.worker.workerRef)!.lines);
    const e = m.employee;
    const base = { workerRef: m.worker.workerRef, workerName: m.worker.workerName, payrollCode: m.worker.payrollCode, employeeId: e?.id ?? null, employeeNumber: e?.employeeNumber ?? null, heldLines: linesHeld.get(m.worker.workerRef) ?? [], totals, removedHours: 0, removedDays: 0, idKind: m.idKind, idMatches: m.idMatches };
    // Every line held is a held worker: nothing of theirs is on the run.
    const all = base.heldLines.length > 0 && base.heldLines.length === groups.get(m.worker.workerRef)!.lines.length;
    const rule = m.held ?? ruleHeld.get(m.worker.workerRef) ?? (all ? NOTHING_SENT : null);
    const refused = e ? refusedOf.get(e.id) : undefined;
    if (rule) return { ...base, status: 'held' as const, reason: refused ? `${rule} FibreFlow's earlier hours for this worker are still on the run. ${refused}` : rule };
    if (refused) return { ...base, status: 'held' as const, reason: refused };
    return { ...base, status: 'sent' as const, reason: null };
  });
}
