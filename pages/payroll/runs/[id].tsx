/**
 * Payroll Run Detail — Phase 2.
 * Route: /payroll/runs/[id]
 */
import { useRef, useState } from 'react';
import { useRouter } from 'next/router';
import Link from 'next/link';
import { formatDisplayDate } from '@/utils/dateFormat';
import { CancelOffCycleRun } from '@/components/payroll/offCycle/CancelOffCycleRun';
import { CancelRegularRun } from '@/components/payroll/CancelRegularRun';
import { OffCycleBonusAmounts } from '@/components/payroll/offCycle/OffCycleBonusAmounts';
import { AppLayout } from '@/components/layout/AppLayout';
import { Loader2, AlertCircle, CheckCircle2 } from 'lucide-react';
import { PayrollApproveDialog } from '@/components/payroll/PayrollApproveDialog';
import { useCompany } from '@/contexts/CompanyContext';
import { isLocked } from '@/components/payroll/PayrollRunStatusBadge';
import { canWrite } from '@/lib/auth/writeRoles';
import { PayrollRunWarnings } from '@/components/payroll/PayrollRunWarnings';
import { PayrollRunLinesTable, PayrollRunTotals } from '@/components/payroll/PayrollRunLinesTable';
import { DocumentApprovalPanel, isApprovalHeld } from '@/components/accounting/approvals/DocumentApprovalPanel';
import { RunHolidayFinalNote, RunHolidayPanel } from '@/components/payroll/RunHolidayPanel';
import { PayRunReviewGrid } from '@/components/payroll/PayRunReviewGrid';
import { SelfApprovedNote } from '@/components/payroll/SelfApprovedNote';
import { RunHeaderActions } from '@/components/payroll/RunHeaderActions';
import { useRunDetail } from '@/components/payroll/useRunDetail';
import { useRunInputs } from '@/components/payroll/useRunInputs';
import { PayslipDrawer, payslipUrl, type PayslipTarget } from '@/components/payroll/PayslipDrawer';
import type { OnExplain, RunLineAmounts } from '@/components/payroll/PayrollRunLinesTable';
import { useLineExplain } from '@/components/payroll/LineExplain';
import { PayslipEmailCard } from '@/components/payroll/PayslipEmailCard';
import { SalaryBankFileCard } from '@/components/payroll/SalaryBankFileCard';
import { runPeriodTitle } from '@/components/payroll/RunCards';
import { emptyLinesMessage } from '@/components/payroll/runEmptyLines';
import { FrequencyChangeCard } from '@/components/payroll/FrequencyChangeCard';
import { RecurringShareCard, sharePairsKey } from '@/components/payroll/RecurringShareCard';
import { RunPaidNote } from '@/components/payroll/MarkRunPaid';
import { ExternalHoursBanner, type RunRowMarks } from '@/components/payroll/ExternalHoursBanner';


export default function PayrollRunDetailPage() {
  const router = useRouter();
  const { id } = router.query;
  const runId = typeof id === 'string' ? id : '';

  const { companyRole } = useCompany(); // the active company's role — who may approve
  const {
    run, setRun, isLoading, error, calculating, reopening, approveOpen, setApproveOpen, approvedNow, load, calculate, onApproved, reopen,
  } = useRunDetail(runId);
  // An off-cycle run pays only what it was created with (wave 6 OC): no input grid.
  // A calculated run with no lines still reads its inputs: a public holiday row on it must stay removable.
  const editable = canWrite(companyRole) && !!run && run.runKind !== 'off_cycle'
    && (run.status === 'calculated' || (run.status === 'draft' && run.lines.length > 0));
  const grid = useRunInputs(runId, editable, setRun);
  const [approvalHeld, setApprovalHeld] = useState('');
  const [found, setMarks] = useState<RunRowMarks | null>(null);
  const [payslip, setPayslip] = useState<PayslipTarget | null>(null);
  const { openExplain, explainDrawer } = useLineExplain();
  const explain: OnExplain = (l, figure) => openExplain({ runId, employeeId: l.employeeId, employeeName: l.employeeName, figure });
  const approveOpening = useRef(false);

  // The banner shows only for a regular run still open, and so do the marks on its rows.
  const open = (run?.status === 'draft' || run?.status === 'calculated') && run.runKind !== 'off_cycle' && canWrite(companyRole);
  const marks = open && found?.runId === runId ? found : undefined;

  if (isLoading && !run) {
    return (
      <AppLayout>
        <div className="min-h-screen flex items-center justify-center bg-[var(--ff-bg-primary)]">
          <Loader2 className="h-8 w-8 animate-spin text-teal-500" />
        </div>
      </AppLayout>
    );
  }
  if (error && !run) {
    return (
      <AppLayout>
        <div className="min-h-screen flex items-center justify-center bg-[var(--ff-bg-primary)] flex-col gap-2">
          <AlertCircle className="h-8 w-8 text-red-400" />
          <p className="text-red-400 text-sm">{error}</p>
          <Link href="/payroll/runs" className="text-teal-400 text-sm">Back</Link>
        </div>
      </AppLayout>
    );
  }
  if (!run) return null;

  const warningCount = run.lines.reduce((n, l) => n + (l.validationResults?.length ?? 0), 0);

  const period = runPeriodTitle(run);
  const openPayslip = (l: RunLineAmounts) => setPayslip({ runId, employeeId: l.employeeId, title: `${l.employeeName}, ${period}`, employeeName: l.employeeName });
  const locked = isLocked(run.status);
  const canCalculate = !locked && (run.status === 'draft' || run.status === 'calculated');
  const canReopen = run.status === 'approved'; // a paid run is never reopened (wave 7 MP)
  // approvePayrollRun's own states; an approved run without its journal was
  // stranded before K-079 and re-approving it posts the journal.
  const cleared = !isApprovalHeld(run.approval) && run.approval?.state === 'approved';
  const canApprove = canWrite(companyRole) && ((cleared && run.status === 'calculated')
    || (run.status === 'approved' && !run.journalEntryId));

  // Nothing reads a run the grid is still writing, and the preview must show what is stored.
  // One press at a time: settled() reports a failure once, so a second press would take it from the first.
  const openApprove = async () => {
    if (approveOpening.current) return;
    approveOpening.current = true;
    try {
      const held = await grid.settled();
      setApprovalHeld(held ?? '');
      if (!held) setApproveOpen(true);
    } finally {
      approveOpening.current = false;
    }
  };

  return (
    <AppLayout>
      <div className="min-h-screen bg-[var(--ff-bg-primary)]">
        <RunHeaderActions runId={runId} period={period} run={run} companyRole={companyRole} locked={locked}
          canCalculate={canCalculate} canReopen={canReopen} canApprove={canApprove} calculating={calculating} reopening={reopening}
          calculate={() => void grid.drained().then(calculate)} reopen={() => void grid.drained().then(reopen)} openApprove={() => void openApprove()}
          onPaid={() => void load()} />

        <div className="p-6 space-y-6">
          <OffCycleBonusAmounts runId={runId} run={run} companyRole={companyRole} onChanged={() => void load()} />
          <CancelOffCycleRun runId={runId} run={run} companyRole={companyRole} onCancelled={() => void load()} />
          <CancelRegularRun runId={runId} run={run} companyRole={companyRole} />
          <DocumentApprovalPanel documentType="pay_run" documentId={run.id} noun="pay run"
            approval={run.approval} onChanged={() => load()} />
          <SelfApprovedNote decision={run.approvalDecision} />
          <RunPaidNote run={run} />
          <RunHolidayFinalNote run={run} />
          {(run.status === 'draft' || run.status === 'calculated') && canWrite(companyRole) && (
            <FrequencyChangeCard runId={runId} canAcknowledge={companyRole === 'owner' || companyRole === 'admin'} />
          )}
          {open && (
            <ExternalHoursBanner runId={runId} onMarks={setMarks} onAdded={() => void grid.refresh()} />
          )}
          {(run.status === 'draft' || run.status === 'calculated') && canWrite(companyRole) && (
            <RecurringShareCard runId={runId} canAcknowledge={companyRole === 'owner' || companyRole === 'admin'} refreshKey={sharePairsKey(run.lines)} />
          )}
          {error && (
            <div className="px-4 py-2 rounded-lg bg-red-500/10 border border-red-500/30 text-red-400 text-sm">{error}</div>
          )}
          {approvalHeld && (
            <div role="alert" className="px-4 py-2 rounded-lg bg-red-500/10 border border-red-500/30 text-red-700 dark:text-red-400 text-sm">{approvalHeld}</div>
          )}
          {approvedNow && (
            <div className="px-4 py-2 rounded-lg bg-emerald-500/10 border border-emerald-500/30 text-emerald-400 text-sm">
              {approvedNow === 'posted' ? 'Payroll approved and journal posted.' : 'Payroll approved — no new journal posted.'}
              {' '}Next: declare it on the{' '}
              <Link href="/accounting/sars/emp201" className="underline">EMP201</Link>.
            </div>
          )}

          {run.payslipsFinal && (
            <div className="px-4 py-2 rounded-lg bg-emerald-500/10 border border-emerald-500/30 text-emerald-800 dark:text-emerald-300 text-sm">
              Payslips are ready.{' '}
              <a href={payslipUrl(runId, null, 'attachment')} download className="underline">Download all payslips (PDF)</a>
            </div>
          )}
          {run.payslipsFinal && canWrite(companyRole) && <PayslipEmailCard runId={runId} companyRole={companyRole} />}

          <PayrollRunTotals run={run} />

          {run.lines.length > 0 && <SalaryBankFileCard runId={runId} runStatus={run.status} canManage={companyRole === 'owner' || companyRole === 'admin'} />}

          <PayrollRunWarnings lines={run.lines} status={run.status} />

          <section className="rounded-lg border border-[var(--ff-border-primary)] bg-[var(--ff-surface-primary)] overflow-hidden">
            <div className="px-4 py-3 border-b border-[var(--ff-border-primary)] flex items-center justify-between">
              <h2 className="text-sm font-semibold text-[var(--ff-text-primary)]">Line items</h2>
              {run.status === 'calculated' && (
                <span className="flex items-center gap-1 text-xs text-teal-400">
                  <CheckCircle2 className="h-4 w-4" /> Calculated
                </span>
              )}
            </div>
            {run.status === 'cancelled' ? (
              <div className="p-8 text-center text-[var(--ff-text-secondary)] text-sm">
                This run was cancelled{run.cancelledAt ? ` on ${formatDisplayDate(run.cancelledAt)}` : ''}{run.cancelledByName ? ` by ${run.cancelledByName}` : ''}.
                {' '}Nothing was paid, posted or declared.
              </div>
            ) : run.lines.length === 0 ? (
              <>
                {editable && !!grid.inputs?.holiday?.rows.length && (
                  <RunHolidayPanel holiday={grid.inputs.holiday} names={new Map()} saves={grid.saves} resets={grid.resets} onCommit={grid.commitHoliday} />
                )}
                <div className="p-8 text-center text-[var(--ff-text-tertiary)] text-sm">
                  {emptyLinesMessage(run, canWrite(companyRole))}
                </div>
              </>
            ) : editable && grid.inputs ? (
              <>
                {grid.loadError && (
                  <p role="alert" className="px-4 py-2 text-sm text-amber-700 dark:text-amber-400">
                    This run could not be re-read after a failed save. Reload the page to see what is stored.
                  </p>
                )}
                <PayRunReviewGrid runId={runId} lines={run.lines} inputs={grid.inputs} saves={grid.saves} resets={grid.resets}
                  commit={grid.commit} commitHours={grid.commitHours} commitUnits={grid.commitUnits} commitHoliday={grid.commitHoliday} refuse={grid.refuse} forgetRefused={grid.forgetRefused} onPayslip={openPayslip} onExplain={explain} marks={marks} />
              </>
            ) : (
              <>
                {grid.loadError && (
                  <p role="alert" className="px-4 py-2 text-sm text-amber-700 dark:text-amber-400">
                    The once-off amounts cannot be edited right now. Reload the page to try again.
                  </p>
                )}
                <div className="overflow-x-auto" role="region" aria-label="Payroll run lines, scrolls sideways" tabIndex={0}><PayrollRunLinesTable lines={run.lines} onPayslip={openPayslip} onExplain={explain} marks={marks} /></div>
              </>
            )}
          </section>
        </div>
      </div>
      <PayrollApproveDialog runId={runId} period={period} warningCount={warningCount}
        open={approveOpen} onClose={() => setApproveOpen(false)} onApproved={onApproved} onUncertain={() => void load()} />
      <PayslipDrawer target={payslip} onClose={() => setPayslip(null)} />
      {explainDrawer}
    </AppLayout>
  );
}
