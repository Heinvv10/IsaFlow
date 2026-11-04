import { sql } from '@/lib/neon';
import type { DbRow, TxSql } from '@/lib/neon';
import { logAuditOrThrow } from '@/modules/accounting/services/core/auditTrailService';
import { isPayrollRunLocked, lockCompanyPayrollApprovals, lockPayrollRunHeader, PayrollRunLockedError } from './payrollRunLock';
import { fringeBenefitOf, type ApplyLoanResult } from './payrollLoanService';
import { loanReviewCalculationDigest } from './payrollLoanReviewDigest';
import { runOfficialRate } from './payrollLoanWithholding';

export const LOAN_REVIEW_ENTITY = 'payroll_loan_review';
export type LoanReviewResolution = 'defer_instalment';

export interface ReviewedLoanDeferral extends ApplyLoanResult {
  reviewId: string;
  companyId: string;
  calculationDigest: string;
  fromYear: number;
  fromMonth: number;
  toYear: number;
  toMonth: number;
  carriedForward: boolean;
}

export class PayrollLoanReviewRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PayrollLoanReviewRefusedError';
  }
}

const mapReview = (row: DbRow): ReviewedLoanDeferral => ({
  reviewId: String(row.id), companyId: String(row.company_id), loanId: String(row.loan_id),
  loanNumber: String(row.loan_number), employeeId: String(row.employee_id), scheduleRowId: String(row.schedule_row_id),
  installment: Number(row.installment), interest: Number(row.interest), principal: Number(row.principal),
  fringeBenefit: Number(row.fringe_benefit), openingBalance: Number(row.opening_balance),
  closingBalance: Number(row.closing_balance), calculationDigest: String(row.calculation_digest),
  fromYear: Number(row.deferred_from_year), fromMonth: Number(row.deferred_from_month),
  toYear: Number(row.deferred_to_year), toMonth: Number(row.deferred_to_month),
  carriedForward: row.carried_forward_at != null,
});

export async function reviewedLoanDeferrals(companyId: string, runId: string): Promise<ReviewedLoanDeferral[]> {
  const rows = (await sql`
    SELECT * FROM payroll_loan_instalment_reviews
     WHERE company_id = ${companyId}::uuid AND run_id = ${runId}::uuid
       AND resolution = 'defer_instalment'
     ORDER BY reviewed_at DESC, id
  `) as DbRow[];
  return rows.map(mapReview);
}

export async function carryForwardReviewedInstalment(review: ReviewedLoanDeferral, db: TxSql): Promise<void> {
  if (review.carriedForward) return;
  const rows = (await db`
    SELECT sequence, due_period_year, due_period_month, paid_flag
      FROM payroll_loan_schedule
     WHERE id = ${review.scheduleRowId}::uuid AND loan_id = ${review.loanId}::uuid
     FOR UPDATE
  `) as DbRow[];
  const schedule = rows[0];
  if (!schedule || schedule.paid_flag === true
      || Number(schedule.due_period_year) !== review.fromYear
      || Number(schedule.due_period_month) !== review.fromMonth) {
    throw new PayrollLoanReviewRefusedError('The reviewed loan schedule changed. Review the blocked instalment again.');
  }
  await db`
    UPDATE payroll_loan_schedule
       SET due_period_year = FLOOR((due_period_year * 12 + due_period_month)::numeric / 12)::integer,
           due_period_month = ((due_period_year * 12 + due_period_month) % 12) + 1
     WHERE loan_id = ${review.loanId}::uuid
       AND sequence >= ${Number(schedule.sequence)} AND paid_flag = false
  `;
  await db`
    UPDATE payroll_loan_instalment_reviews SET carried_forward_at = clock_timestamp()
     WHERE id = ${review.reviewId}::uuid AND company_id = ${review.companyId}::uuid
  `;
}

function nextPeriod(year: number, month: number): { year: number; month: number } {
  return month === 12 ? { year: year + 1, month: 1 } : { year, month: month + 1 };
}

export async function reviewBlockedLoanInstalment(input: {
  companyId: string; runId: string; employeeId: string; resolution: LoanReviewResolution;
  note: string; userId: string; userEmail?: string;
}): Promise<{ created: boolean }> {
  await lockCompanyPayrollApprovals(input.runId, input.companyId);
  const run = await lockPayrollRunHeader(input.runId, input.companyId);
  if (!run) throw new PayrollLoanReviewRefusedError('Payroll run not found');
  if (isPayrollRunLocked(String(run.status))) throw new PayrollRunLockedError(String(run.status));

  const lines = (await sql`
    SELECT pe.employee_number, l.gross_pay, l.taxable_income, l.paye, l.uif_employee,
           l.uif_employer, l.net_pay, l.component_breakdown
      FROM payroll_run_lines l
      JOIN payroll_run_headers h ON h.id = l.run_id
      JOIN payroll_employees pe ON pe.id = l.employee_id AND pe.company_id = h.company_id
     WHERE l.run_id = ${input.runId}::uuid AND l.employee_id = ${input.employeeId}::uuid
       AND h.company_id = ${input.companyId}::uuid
       AND l.validation_results @> '[{"code":"LOAN_INSTALMENT_EXCEEDS_PAY"}]'::jsonb
  `) as DbRow[];
  const line = lines[0];
  if (!line) throw new PayrollLoanReviewRefusedError('This employee has no loan instalment block to review on this run');

  const candidates = (await sql`
    SELECT l.id, l.loan_number, l.employee_id, l.annual_interest_rate,
           s.id AS schedule_row_id, s.interest, s.principal, s.installment,
           s.opening_balance, s.closing_balance
      FROM payroll_loans l
      JOIN LATERAL (
        SELECT schedule.* FROM payroll_loan_schedule schedule
         WHERE schedule.loan_id = l.id AND schedule.due_period_year = ${Number(run.period_year)}
           AND schedule.due_period_month = ${Number(run.period_month)} AND schedule.paid_flag = false
         ORDER BY schedule.sequence LIMIT 1
      ) s ON true
     WHERE l.company_id = ${input.companyId}::uuid AND l.employee_id = ${input.employeeId}::uuid
       AND l.status = 'active'
     ORDER BY s.id
  `) as DbRow[];
  if (candidates.length === 0) throw new PayrollLoanReviewRefusedError('The blocked loan schedule changed. Recalculate and review it again.');
  const applications: ApplyLoanResult[] = candidates.map((row) => ({
    loanId: String(row.id), loanNumber: String(row.loan_number), employeeId: String(row.employee_id),
    scheduleRowId: String(row.schedule_row_id), interest: Number(row.interest), principal: Number(row.principal),
    installment: Number(row.installment), openingBalance: Number(row.opening_balance),
    closingBalance: Number(row.closing_balance),
    fringeBenefit: fringeBenefitOf(runOfficialRate(), Number(row.annual_interest_rate), Number(row.opening_balance)),
  }));
  const digest = loanReviewCalculationDigest(input.employeeId, applications, {
    grossPay: Number(line.gross_pay), taxableIncome: Number(line.taxable_income), paye: Number(line.paye),
    uifEmployee: Number(line.uif_employee), uifEmployer: Number(line.uif_employer), netPay: Number(line.net_pay),
    componentBreakdown: line.component_breakdown,
  });
  const to = nextPeriod(Number(run.period_year), Number(run.period_month));
  const inserted: string[] = [];
  for (const app of applications) {
    const rows = (await sql`
      INSERT INTO payroll_loan_instalment_reviews (
        company_id, run_id, employee_id, loan_id, schedule_row_id, loan_number,
        installment, interest, principal, fringe_benefit, opening_balance, closing_balance,
        calculation_digest, resolution, note, reviewed_by,
        deferred_from_year, deferred_from_month, deferred_to_year, deferred_to_month
      ) VALUES (
        ${input.companyId}::uuid, ${input.runId}::uuid, ${input.employeeId}::uuid,
        ${app.loanId}::uuid, ${app.scheduleRowId}::uuid, ${app.loanNumber}, ${app.installment},
        ${app.interest}, ${app.principal}, ${app.fringeBenefit}, ${app.openingBalance}, ${app.closingBalance},
        ${digest}, ${input.resolution}, ${input.note}, ${input.userId},
        ${Number(run.period_year)}, ${Number(run.period_month)}, ${to.year}, ${to.month}
      )
      ON CONFLICT (company_id, run_id, schedule_row_id, calculation_digest) DO NOTHING
      RETURNING schedule_row_id
    `) as DbRow[];
    if (rows[0]) inserted.push(String(rows[0].schedule_row_id));
  }

  if (inserted.length > 0) {
    await logAuditOrThrow({
      companyId: input.companyId, userId: input.userId, userEmail: input.userEmail,
      action: 'update', entityType: LOAN_REVIEW_ENTITY, entityId: input.runId,
      entityRef: String(line.employee_number), atClockTime: true,
      changes: {
        fields: [{ field: 'resolution', old: 'blocked', new: input.resolution, label: 'Loan instalment review' }],
        metadata: {
          employeeId: input.employeeId, resolution: input.resolution, note: input.note,
          calculationDigest: digest, scheduleRows: inserted.join(','),
        },
      },
    });
  }
  return { created: inserted.length > 0 };
}
