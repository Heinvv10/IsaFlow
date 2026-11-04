import { sql } from '@/lib/neon';
import type { DbRow } from '@/lib/neon';
import { logAuditOrThrow } from '@/modules/accounting/services/core/auditTrailService';
import { isPayrollRunLocked, lockCompanyPayrollApprovals, lockPayrollRunHeader, PayrollRunLockedError } from './payrollRunLock';

export const LOAN_REVIEW_ENTITY = 'payroll_loan_review';
export type LoanReviewResolution = 'defer_instalment';

export class PayrollLoanReviewRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PayrollLoanReviewRefusedError';
  }
}

export async function reviewedLoanDeferrals(companyId: string, runId: string): Promise<Set<string>> {
  const rows = (await sql`
    SELECT DISTINCT changes->'metadata'->>'employeeId' AS employee_id
      FROM audit_log
     WHERE company_id = ${companyId}::uuid
       AND entity_type = ${LOAN_REVIEW_ENTITY}
       AND entity_id = ${runId}::uuid
       AND changes->'metadata'->>'resolution' = 'defer_instalment'
  `) as DbRow[];
  return new Set(rows.flatMap((row) => typeof row.employee_id === 'string' ? [row.employee_id] : []));
}

export async function reviewBlockedLoanInstalment(input: {
  companyId: string;
  runId: string;
  employeeId: string;
  resolution: LoanReviewResolution;
  note: string;
  userId: string;
  userEmail?: string;
}): Promise<void> {
  await lockCompanyPayrollApprovals(input.runId, input.companyId);
  const run = await lockPayrollRunHeader(input.runId, input.companyId);
  if (!run) throw new PayrollLoanReviewRefusedError('Payroll run not found');
  if (isPayrollRunLocked(String(run.status))) throw new PayrollRunLockedError(String(run.status));

  const rows = (await sql`
    SELECT pe.employee_number
      FROM payroll_run_lines l
      JOIN payroll_run_headers h ON h.id = l.run_id
      JOIN payroll_employees pe ON pe.id = l.employee_id AND pe.company_id = h.company_id
     WHERE l.run_id = ${input.runId}::uuid
       AND l.employee_id = ${input.employeeId}::uuid
       AND h.company_id = ${input.companyId}::uuid
       AND l.validation_results @> '[{"code":"LOAN_INSTALMENT_EXCEEDS_PAY"}]'::jsonb
  `) as DbRow[];
  const line = rows[0];
  if (!line) throw new PayrollLoanReviewRefusedError('This employee has no loan instalment block to review on this run');

  await logAuditOrThrow({
    companyId: input.companyId,
    userId: input.userId,
    userEmail: input.userEmail,
    action: 'update',
    entityType: LOAN_REVIEW_ENTITY,
    entityId: input.runId,
    entityRef: String(line.employee_number),
    atClockTime: true,
    changes: {
      fields: [{ field: 'resolution', old: 'blocked', new: input.resolution, label: 'Loan instalment review' }],
      metadata: { employeeId: input.employeeId, resolution: input.resolution, note: input.note },
    },
  });
}
