/**
 * Reopen an approved payroll run (split out of payrollRunLock.ts). The lock order and the
 * rule for what may be reopened are documented at the top of payrollRunLock.ts (its lock-order notes cover this function).
 */
import { sql } from '@/lib/neon';
import { log } from '@/lib/logger';
import {
  REOPENABLE_STATUSES,
  lockCompanyPayrollApprovals,
  lockPayrollRunHeader,
} from './payrollRunLock';
import { GRANDFATHERED_PLAN_HASH, recordPayRunApprovalAudit } from './payRunApprovalAudit';
import { lineRemunerationBeforeDeductionsSql } from './payrollLineRemuneration';
import type { DbRow } from '@/lib/neon';
import { laterEtiJournalRefusal } from './etiPeriodGuard';
import { rebookEtiAfterEvent } from './etiRebook';
import { assertRunKindSupported } from './payrollRunKindGuard';
import { laterOffCycleRefusal, offCyclePaidReopenRefusal } from './payrollOffCycleGates';
import { OffCycleRunRefusedError } from './payrollOffCycleRun';
import { laterMonthFinalRefusal } from './payrollOffCycleOrder';
import { bankFileReopenWarnings } from './payrollBankFileStatus';
import { clearPayslipDetails } from './payslipSnapshot';
import { restoreRunGarnishees } from './payrollGarnisheeRun';
import { Emp201FiledReopenError, regularReopenFiledRefusal } from './payrollReopenFiledMonth';
import { PAYROLL_REFUSAL } from './payrollRefusalCodes';

/**
 * A refusal raised before reopenPayrollRun writes anything. The route answers
 * only this as a 400; anything else is a 500 and rolls the request back.
 */
export class PayrollRunReopenRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PayrollRunReopenRefusedError';
  }
}

/** Wave 7 MP: the run is marked paid. A 409 RUN_PAID (the route answers it before the generic 400). */
export class PayrollRunPaidReopenError extends PayrollRunReopenRefusedError {
  readonly code = PAYROLL_REFUSAL.RUN_PAID;
  readonly status = 409;
  constructor(paidOn: string | null, offCycle = false) {
    super(`Paid runs cannot be reopened: this run was marked paid${paidOn ? ` on ${paidOn}` : ''} and its payments were issued. `
      + (offCycle
        ? 'Pay any difference with a new off-cycle run of its month.'
        : 'Correct it with an off-cycle run.'));
    this.name = 'PayrollRunPaidReopenError';
  }
}

/**
 * Wave 7 GC2 (blocker, review of #1929): the run has a GENERATED salary bank file that pays garnishee creditors. If the
 * bank already paid it, a reopen would hand the instalment back to the order's balance (a confirmed payment is only kept
 * once confirmed) and a later run could pay it a second time. 409 CREDITOR_FILE_UNSETTLED, before any write.
 */
export class PayrollRunCreditorFileReopenError extends PayrollRunReopenRefusedError {
  readonly code = PAYROLL_REFUSAL.CREDITOR_FILE_UNSETTLED;
  readonly status = 409;
  constructor(readonly fileIds: string[]) {
    super('This run has a salary bank file that pays garnishee creditors and is neither confirmed nor voided. If the bank has paid it, '
      + 'record that the bank accepted it (confirm); if it was never sent, void it saying so. Then reopen the run: reopening first '
      + 'could let the same instalment be paid to the creditor twice.');
    this.name = 'PayrollRunCreditorFileReopenError';
  }
}

export async function reopenPayrollRun(opts: {
  runId: string;
  companyId: string;
  userId: string;
  reason: string;
}): Promise<{ runId: string; previousStatus: string; newStatus: 'calculated' }> {
  const reason = opts.reason.trim();
  if (reason.length < 5) {
    throw new PayrollRunReopenRefusedError('Reopen reason is required (≥ 5 characters)');
  }

  // Locked with the 5s wait approve and calculate use (round 5): the bare read
  // and UPDATE here waited on a peer's hold of the row for as long as it lasted.
  // The company approval lock first, in their order (see the top of payrollRunLock.ts).
  await lockCompanyPayrollApprovals(opts.runId, opts.companyId);
  const run = await lockPayrollRunHeader(opts.runId, opts.companyId);
  if (!run) throw new PayrollRunReopenRefusedError('Payroll run not found');
  const previousStatus = String(run.status);
  // Wave 7 MP: a paid run of any kind is answered first (409 RUN_PAID, naming the correction path for its kind).
  if (previousStatus === 'paid') {
    throw new PayrollRunPaidReopenError(run.paid_on == null ? null : String(run.paid_on), run.run_kind === 'off_cycle'); // DATE reads as text (pgTypes)
  }
  // Wave 6 FQa: an off-cycle or non-monthly run is not reopened by this release (GA lifted the garnishee clause).
  await assertRunKindSupported(opts.companyId, opts.runId, 'reopen');

  if (!REOPENABLE_STATUSES.has(previousStatus)) {
    if (previousStatus === 'cancelled') {
      throw new PayrollRunReopenRefusedError('Cancelled runs cannot be reopened — create a new run for this period.');
    }
    throw new PayrollRunReopenRefusedError(`Cannot reopen run in status '${previousStatus}' — only 'approved' is reopenable.`);
  }
  // Wave 6 OC: an off-cycle run is reopened only while its month's EMP201 is not filed, before or after payday (409, #1679 M4).
  const paid = await offCyclePaidReopenRefusal(opts.companyId, run);
  if (paid) throw new OffCycleRunRefusedError(paid, 409, PAYROLL_REFUSAL.EMP201_FILED);
  // Wave 7 EL (W25): nor a regular run whose month's EMP201 is filed (409 EMP201_FILED, naming its reference). A plain
  // read under the approval lock taken above, which a filing takes before its drift check (lock order: payrollReopenFiledMonth).
  const filed = await regularReopenFiledRefusal(opts.companyId, run);
  if (filed) throw new Emp201FiledReopenError(filed);
  // Nor while a later month of its tax year is final (gate ruling 3 on 7630d9379f): the later-month guard would refuse
  // its recalculation and approval, stranding it outside the month's totals. Judged before any change.
  if (run.run_kind === 'off_cycle') {
    const later = await laterMonthFinalRefusal(opts.companyId, { year: Number(run.period_year), month: Number(run.period_month) });
    if (later) throw new OffCycleRunRefusedError(later, 409);
  }
  // Hein ruling R-A (wave 5 ET): a later month of the same ETI period has posted the carry this month feeds.
  const offCycleLater = await laterOffCycleRefusal(opts.companyId, opts.runId); // wave 6 OC
  if (offCycleLater) throw new PayrollRunReopenRefusedError(offCycleLater);
  const etiLater = await laterEtiJournalRefusal(opts.companyId, { year: Number(run.period_year), month: Number(run.period_month) });
  if (etiLater) throw new PayrollRunReopenRefusedError(etiLater);
  // Wave 7 GC2: nor while a generated file of the run pays garnishee creditors (the bank may have paid it already). Read under
  // the header lock taken above; generate, confirm and void hold the header FOR SHARE, so none interleaves with this read.
  const unsettled = (await sql`
    SELECT f.id::text AS id FROM payroll_bank_files f
     WHERE f.company_id = ${opts.companyId}::uuid AND f.run_id = ${opts.runId}::uuid AND f.status = 'generated'
       AND EXISTS (SELECT 1 FROM payroll_bank_file_items i WHERE i.file_id = f.id AND i.company_id = f.company_id
                    AND i.garnishee_order_id IS NOT NULL)
     ORDER BY f.created_at, f.id
  `) as DbRow[];
  if (unsettled.length > 0) throw new PayrollRunCreditorFileReopenError(unsettled.map((r) => String(r.id)));

  // Predicated on the status just judged: a run that left 'approved' between
  // the read above and this write (paid, say) must not be reopened by it.
  // The approval it ends is kept as [approved_at, reopened_at) in
  // approval_history (migration 925), one clock reading for both, for the stale
  // year-to-date gate (payrollYearToDateGate#judgeYearToDate). If the clock
  // has stepped back past approved_at, the range would be inverted (an error):
  // it is empty instead, so that approval is not kept and the gate refuses a
  // month calculated during it conservatively (a recalculation clears it). Not
  // LEAST(): it skips a NULL approved_at (pre-718), whose range is unbounded below.
  const reopened = (await sql`
    UPDATE payroll_run_headers h
       SET status = 'calculated',
           approved_by = NULL,          -- no longer approved; lines_confirmed_at stays (migration 718)
           approved_at = NULL,
           approval_grandfathered_at = NULL,
           approval_plan_hash = NULL,
           approval_revision = gen_random_uuid(),
           reopened_at = c.now,
           -- A run with neither stamp was never final (payRunFinalSql, wave 6 EF): no approval is kept, so the gate never
           -- believes a later month read it. A grandfathered run (no approved_at) keeps the range unbounded below.
           approval_history = COALESCE(h.approval_history, '{}'::tstzmultirange)
             + CASE WHEN h.approved_at IS NULL AND h.approval_grandfathered_at IS NULL THEN '{}'::tstzmultirange
                    ELSE tstzmultirange(tstzrange(CASE WHEN h.approved_at > c.now THEN c.now ELSE h.approved_at END, c.now, '[)')) END,
           -- Whom the approval it ends taxed from the tables, added to every earlier one's (migration 925).
           -- Unknown stays unknown: a history with no set was reopened before the column existed.
           approved_taxed_employees = CASE WHEN h.approval_history IS NOT NULL AND h.approved_taxed_employees IS NULL THEN NULL
             ELSE ARRAY(SELECT DISTINCT u FROM unnest(COALESCE(h.approved_taxed_employees, '{}'::uuid[]) || ARRAY(
               SELECT l.employee_id
               FROM payroll_run_lines l
               CROSS JOIN LATERAL (${lineRemunerationBeforeDeductionsSql()}) r
               WHERE l.run_id = h.id
                 AND r.had_table_remuneration)) u ORDER BY u) END,
           updated_at = NOW()
      FROM (SELECT clock_timestamp() AS now) c
     WHERE h.id = ${opts.runId}::uuid AND h.company_id = ${opts.companyId}::uuid
       AND h.status = 'approved'
     RETURNING h.id
  `) as DbRow[];
  if (!reopened[0]) throw new PayrollRunReopenRefusedError('Payroll run changed while it was being reopened — it is no longer approved.');
  await clearPayslipDetails(opts.companyId, opts.runId); // wave 6 PS3
  await restoreRunGarnishees(opts.companyId, opts.runId); // wave 6 GA: the approval's garnishee balance moves are undone

  const reviewedHash = run.approved_plan_hash == null ? GRANDFATHERED_PLAN_HASH : String(run.approved_plan_hash);
  await recordPayRunApprovalAudit({
    companyId: opts.companyId, runId: opts.runId, actorId: opts.userId,
    event: 'reopened', planHash: reviewedHash, metadata: { reason },
  });

  log.info(
    'Payroll run reopened',
    {
      companyId: opts.companyId,
      runId: opts.runId,
      userId: opts.userId,
      previousStatus,
      reason,
    },
    'payrollRunReopen',
  );

  // Wave 5 ET (round 3): the run no longer declares; the later run-less months of the ETI period follow (under lock 1).
  await rebookEtiAfterEvent(opts.companyId, { year: Number(run.period_year), month: Number(run.period_month) }, opts.userId);
  return { runId: opts.runId, previousStatus, newStatus: 'calculated', ...(await bankFileReopenWarnings(opts.companyId, opts.runId)) };
}
