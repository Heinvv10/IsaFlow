import type { TxSql } from '@/lib/neon';
import { applyLoanToRun, type ApplyLoanResult } from './payrollLoanService';
import { previewLoanToRun } from './payrollLoanPreview';
import { withholdingFor, type LoanComponentsPresent, type WithheldLoan } from './payrollLoanWithholding';
import {
  carryForwardReviewedInstalment, type ReviewedLoanDeferral,
} from './payrollLoanReview';
import { fringeOnlyLoanApplications } from './payrollRunLoanComponents';

export interface RunLoanPayInput {
  companyId: string; runId: string; periodYear: number; periodMonth: number; officialRate: number;
  employeeIds: ReadonlySet<string>;
  components: LoanComponentsPresent;
  deferredReviews?: readonly ReviewedLoanDeferral[];
  onWithheld?: (withheld: WithheldLoan) => void;
  judgePay?: (employeeId: string, applications: ApplyLoanResult[]) => { allowed: boolean; rawNet: number; reviewDigest: string };
  onPayBlocked?: (
    employeeId: string, applications: ApplyLoanResult[], rawNet: number, reviewDigest: string,
  ) => void;
}

export async function applyPayableLoanCandidates(
  input: RunLoanPayInput,
  active: Array<{ loanId: string; employeeId: string }>,
  tx: TxSql,
): Promise<{ byEmployee: Map<string, ApplyLoanResult[]>; candidates: Map<string, ApplyLoanResult[]>; withheld: Map<string, WithheldLoan> }> {
  const candidates = new Map<string, ApplyLoanResult[]>();
  const withheld = new Map<string, WithheldLoan>();
  for (const row of active) {
    if (!input.employeeIds.has(row.employeeId)) continue;
    const loan = {
      loanId: row.loanId, companyId: input.companyId, runId: input.runId,
      periodYear: input.periodYear, periodMonth: input.periodMonth, officialRate: input.officialRate,
    };
    const held = await withholdingFor(loan, input.components, tx);
    if (held) {
      withheld.set(held.loanId, held);
      input.onWithheld?.(held);
      continue;
    }
    const candidate = await previewLoanToRun(loan, tx);
    if (candidate) candidates.set(candidate.employeeId, [...(candidates.get(candidate.employeeId) ?? []), candidate]);
  }

  const byEmployee = new Map<string, ApplyLoanResult[]>();
  const reviewsByEmployee = new Map<string, ReviewedLoanDeferral[]>();
  for (const review of input.deferredReviews ?? []) {
    reviewsByEmployee.set(review.employeeId, [...(reviewsByEmployee.get(review.employeeId) ?? []), review]);
  }
  for (const [employeeId, applications] of candidates) {
    const reviews = reviewsByEmployee.get(employeeId) ?? [];
    const decision = input.judgePay?.(employeeId, applications)
      ?? { allowed: true, rawNet: 0, reviewDigest: '' };
    const matching = reviews.filter((review) => review.calculationDigest === decision.reviewDigest);
    const reviewMatches = matching.length === applications.length && applications.every((app) => matching.some((review) => (
      review.loanId === app.loanId && review.scheduleRowId === app.scheduleRowId
      && review.installment === app.installment
    )));
    if (reviewMatches && !decision.allowed) {
      for (const review of matching) await carryForwardReviewedInstalment(review, tx);
      byEmployee.set(employeeId, fringeOnlyLoanApplications(applications));
      continue;
    }
    if (!decision.allowed) {
      input.onPayBlocked?.(employeeId, applications, decision.rawNet, decision.reviewDigest);
      byEmployee.set(employeeId, fringeOnlyLoanApplications(applications));
      continue;
    }
    for (const candidate of applications) {
      const applied = await applyLoanToRun({
        loanId: candidate.loanId, companyId: input.companyId, runId: input.runId,
        periodYear: input.periodYear, periodMonth: input.periodMonth, officialRate: input.officialRate,
      }, tx);
      if (applied) byEmployee.set(employeeId, [...(byEmployee.get(employeeId) ?? []), applied]);
    }
  }
  // Once the first reviewed recalculation carries the schedule row forward, it is no longer a
  // current-period candidate. Keep its persisted non-cash benefit on every later recalculation so
  // the reviewed run's PAYE/UIF/SDL figures cannot drift merely because it was recalculated twice.
  for (const review of input.deferredReviews ?? []) {
    if (!review.carriedForward || !input.employeeIds.has(review.employeeId)) continue;
    const existing = byEmployee.get(review.employeeId) ?? [];
    if (existing.some((application) => application.scheduleRowId === review.scheduleRowId)) continue;
    byEmployee.set(review.employeeId, [...existing, ...fringeOnlyLoanApplications([review])]);
  }
  return { byEmployee, candidates, withheld };
}
