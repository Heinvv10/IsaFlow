/**
 * Choosing that a loan carries no fringe benefit (Seventh Schedule para 11(4); SARS PAYE-GEN-01-G02 §4.8). The user
 * chooses, never the code. Casual loans: what one employee owes on them may not pass R3 000 at any time. A new loan is
 * judged on what is still owed on the active casual loans; marking an existing loan is judged on the principals of the
 * casual loans whose terms overlap it (the stricter sum), because past balances are not easily known. A per-employee advisory lock makes two requests at
 * once see each other.
 */
import { sql } from '@/lib/neon';
import type { DbRow, TxSql } from '@/lib/neon';
import { logAuditOrThrow } from '@/modules/accounting/services/core/auditTrailService';
import { formatMoney } from '@/lib/money/formatMoney';
import { CASUAL_LOAN_LIMIT, type LoanExemption } from './payrollLoanExemptionText';
import { LoanClosedError, LoanNotFoundError, type LoanStatus } from './payrollLoanSchedule';

export class LoanExemptionRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LoanExemptionRefusedError';
  }
}

const cents = (n: number) => Math.round(n * 100);

export async function lockCasualLoans(companyId: string, employeeId: string, db: TxSql = sql): Promise<void> {
  await db`SELECT pg_advisory_xact_lock(hashtextextended(${`payroll_loan_casual:${companyId}:${employeeId}`}, 0))`;
}

/** Refuse a NEW casual loan that would take what the employee owes on casual loans past the limit. Caller holds the lock. */
export async function assertCasualRoomForNewLoan(companyId: string, employeeId: string, principal: number): Promise<void> {
  const rows = (await sql`
    SELECT COALESCE(SUM(outstanding_balance), 0) AS total FROM payroll_loans
     WHERE company_id = ${companyId}::uuid AND employee_id = ${employeeId}::uuid
       AND status = 'active' AND fringe_exemption = 'casual_small'
  `) as DbRow[];
  const owed = Number(rows[0]?.total ?? 0);
  if (cents(owed) + cents(principal) <= cents(CASUAL_LOAN_LIMIT)) return;
  throw new LoanExemptionRefusedError(
    cents(owed) === 0
      ? `A casual loan is exempt only up to ${formatMoney(CASUAL_LOAN_LIMIT)} owed at any time. `
        + `This loan of ${formatMoney(principal)} is more than that.`
      : `A casual loan is exempt only while the employee owes no more than ${formatMoney(CASUAL_LOAN_LIMIT)} on such loans. `
        + `${formatMoney(owed)} is still owed, so this loan of ${formatMoney(principal)} is too much.`,
  );
}

/** A loan's term in months (year x 12 + month), from its start to its settlement; no end while it is still owed. */
interface Term { starts: number; ends: number | null }

const overlaps = (a: Term, b: Term) => a.starts <= (b.ends ?? Infinity) && b.starts <= (a.ends ?? Infinity);

/**
 * Marking an existing loan: its amount lent plus that of every other casual loan whose term overlaps its own. A settled
 * loan ends in the later of the month it was stamped settled and the period of its last repayment (a run can be
 * calculated before its month); a shared month counts as overlapping.
 */
async function assertCasualRoomForExistingLoan(companyId: string, employeeId: string, loanId: string): Promise<void> {
  const rows = (await sql`
    SELECT l.id, l.principal,
           (EXTRACT(YEAR FROM l.start_date) * 12 + EXTRACT(MONTH FROM l.start_date))::int AS starts,
           CASE WHEN l.status = 'settled' THEN GREATEST(
             (EXTRACT(YEAR FROM l.settled_at) * 12 + EXTRACT(MONTH FROM l.settled_at))::int,
             (SELECT MAX(p.period_year * 12 + p.period_month) FROM payroll_loan_payments p WHERE p.loan_id = l.id)
           ) END AS ends
      FROM payroll_loans l
     WHERE l.company_id = ${companyId}::uuid AND l.employee_id = ${employeeId}::uuid
       AND l.status IN ('active', 'settled') AND (l.id = ${loanId}::uuid OR l.fringe_exemption = 'casual_small')
  `) as DbRow[];
  const loans = rows.map((r) => ({
    id: String(r.id), principal: Number(r.principal), starts: Number(r.starts), ends: r.ends === null ? null : Number(r.ends),
  }));
  const own = loans.find((l) => l.id === loanId)!;
  const together = loans.filter((l) => l === own || overlaps(own, l)).reduce((sum, l) => sum + l.principal, 0);
  if (cents(together) <= cents(CASUAL_LOAN_LIMIT)) return;
  throw new LoanExemptionRefusedError(
    `This loan cannot be marked casual: the amounts lent on casual loans running at the same time would be ${formatMoney(together)}, `
    + `over ${formatMoney(CASUAL_LOAN_LIMIT)}. An existing loan is judged on the amounts lent, not the balances still owed, `
    + 'because what was owed at earlier times is not known.',
  );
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
  companyId: string, loanId: string, exemption: LoanExemption | null, userId: string,
): Promise<void> {
  const owner = (await sql`
    SELECT employee_id FROM payroll_loans WHERE id = ${loanId}::uuid AND company_id = ${companyId}::uuid
  `) as DbRow[];
  if (!owner[0]) throw new LoanNotFoundError(loanId);
  const employeeId = String(owner[0].employee_id);
  await lockCasualLoans(companyId, employeeId);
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
