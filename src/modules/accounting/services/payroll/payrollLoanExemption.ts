/**
 * Choosing that a loan carries no fringe benefit (Seventh Schedule para 11(4); SARS PAYE-GEN-01-G02 §4.8). The user
 * chooses, never the code. The casual-loan limit is payrollCasualLimit's. Creating a casual loan, and any change to the
 * reason, takes the company's payroll lock, so no run is calculated or approved on the old answer meanwhile.
 */
import { sql } from '@/lib/neon';
import type { DbRow } from '@/lib/neon';
import { logAuditOrThrow } from '@/modules/accounting/services/core/auditTrailService';
import { formatMoney } from '@/lib/money/formatMoney';
import { CASUAL_LOAN_LIMIT, type LoanExemption } from './payrollLoanExemptionText';
import { casualLoansOf, monthName, monthOverLimit, type CasualLoan } from './payrollCasualLimit';
import { lockCompanyPayrollApprovals } from './payrollRunLock';
import { LoanClosedError, LoanNotFoundError, type LoanStatus } from './payrollLoanSchedule';

export class LoanExemptionRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LoanExemptionRefusedError';
  }
}

const overLimit = (month: number, owed: number) =>
  `A casual loan is exempt only while the employee owes no more than ${formatMoney(CASUAL_LOAN_LIMIT)} on such loans. `
  + `In ${monthName(month)} that would be ${formatMoney(owed)}.`;

/** Refuse a NEW casual loan that, with the casual loans owed over its term, passes the limit. Caller holds the company lock. */
export async function assertCasualRoomForNewLoan(companyId: string, employeeId: string, principal: number, starts: number): Promise<void> {
  const loan: CasualLoan = { id: 'new', employeeId, principal, starts, ends: null, repaid: [] };
  const over = monthOverLimit(loan, await casualLoansOf(companyId, [employeeId]));
  if (!over) return;
  throw new LoanExemptionRefusedError(
    Math.round(over.owed * 100) === Math.round(principal * 100)
      ? `A casual loan is exempt only up to ${formatMoney(CASUAL_LOAN_LIMIT)} owed at any time. `
        + `This loan of ${formatMoney(principal)} is more than that.`
      : overLimit(over.month, over.owed),
  );
}

/** Marking an existing loan: the same check, over its own term. */
async function assertCasualRoomForExistingLoan(companyId: string, employeeId: string, loanId: string): Promise<void> {
  const loans = await casualLoansOf(companyId, [employeeId], loanId);
  const over = monthOverLimit(loans.find((l) => l.id === loanId)!, loans.filter((l) => l.id !== loanId));
  if (over) throw new LoanExemptionRefusedError(`This loan cannot be marked casual. ${overLimit(over.month, over.owed)}`);
}

export async function recordExemption(
  companyId: string, loanId: string, userId: string, action: 'create' | 'update',
  before: LoanExemption | null, after: LoanExemption | null,
): Promise<void> {
  await logAuditOrThrow({
    companyId, userId, action, entityType: 'payroll_loan', entityId: loanId, atClockTime: true,
    changes: { fields: [{ field: 'fringe_exemption', old: before, new: after, label: 'No fringe benefit because' }] },
  });
}

/** Set or remove (null) the reason on an active or settled loan. Changes no calculated, approved or paid run by itself. */
export async function setLoanExemption(
  companyId: string, givenLoanId: string, exemption: LoanExemption | null, userId: string,
): Promise<void> {
  const loanId = givenLoanId.toLowerCase(); // ids read back from the database are lower case, and are compared with this one
  const owner = (await sql`
    SELECT employee_id FROM payroll_loans WHERE id = ${loanId}::uuid AND company_id = ${companyId}::uuid
  `) as DbRow[];
  if (!owner[0]) throw new LoanNotFoundError(loanId);
  const employeeId = String(owner[0].employee_id);
  await lockCompanyPayrollApprovals(null, companyId);
  const loan = ((await sql`
    SELECT status, fringe_exemption FROM payroll_loans
     WHERE id = ${loanId}::uuid AND company_id = ${companyId}::uuid FOR UPDATE
  `) as DbRow[])[0]!;
  // A settled loan too: a calculated, unapproved run that took its last instalment settles it, and recalculating reopens it.
  if (loan.status !== 'active' && loan.status !== 'settled') throw new LoanClosedError(String(loan.status) as LoanStatus);
  const before = (loan.fringe_exemption ?? null) as LoanExemption | null;
  if (before === exemption) return;
  if (exemption === 'casual_small') await assertCasualRoomForExistingLoan(companyId, employeeId, loanId);
  await sql`
    UPDATE payroll_loans SET fringe_exemption = ${exemption}, updated_at = NOW()
     WHERE id = ${loanId}::uuid AND company_id = ${companyId}::uuid
  `;
  await recordExemption(companyId, loanId, userId, 'update', before, exemption);
}
