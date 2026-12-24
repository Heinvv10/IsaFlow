/**
 * What one employee owes on casual loans may not pass R3 000 in any month (Seventh Schedule para 11(4)). One rule for a new
 * loan, for marking an existing one and at approval: each loan's balance in a month, from its repayments where there are any.
 * A balance only falls after a loan starts, so the most owed is in some loan's start month.
 */
import { sql } from '@/lib/neon';
import type { DbRow } from '@/lib/neon';
import { formatMoney } from '@/lib/money/formatMoney';
import { CASUAL_LOAN_LIMIT } from './payrollLoanExemptionText';

/** Months are year x 12 + month. `ends` is when a settled loan ended; null while it is owed. */
export interface CasualLoan {
  id: string; employeeId: string; principal: number; starts: number; ends: number | null;
  repaid: { month: number; amount: number }[];
}

export const monthOf = (year: number, month: number): number => year * 12 + month;
const cents = (n: number) => Math.round(n * 100);
const LIMIT_CENTS = cents(CASUAL_LOAN_LIMIT);

/** Owed in a month, in cents: what was lent less what runs before that month repaid. A shared month still counts. */
export function owedIn(loan: CasualLoan, month: number): number {
  if (month < loan.starts || (loan.ends !== null && loan.ends < month)) return 0;
  const repaid = loan.repaid.filter((r) => r.month < month).reduce((sum, r) => sum + cents(r.amount), 0);
  return Math.max(0, cents(loan.principal) - repaid);
}

const owedByAll = (loans: CasualLoan[], month: number) => loans.reduce((sum, l) => sum + owedIn(l, month), 0);

/** The first month in which `subject` and the `others` together pass the limit while `subject` is owed, or null. */
export function monthOverLimit(subject: CasualLoan, others: CasualLoan[]): { month: number; owed: number } | null {
  const all = [subject, ...others];
  const months = [...new Set(all.map((l) => Math.max(l.starts, subject.starts)))].sort((a, b) => a - b);
  for (const month of months) {
    if (owedIn(subject, month) === 0) continue;
    const owed = owedByAll(all, month);
    if (owed > LIMIT_CENTS) return { month, owed: owed / 100 };
  }
  return null;
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export const monthName = (month: number): string => `${MONTHS[(month - 1) % 12]} ${Math.floor((month - 1) / 12)}`;

/**
 * The employee's active and settled casual loans, and `loanId` whatever it is marked. A settled loan ends in the later of the
 * month it was stamped settled and the period of its last repayment (a run can be calculated before its month).
 */
export async function casualLoansOf(companyId: string, employeeIds: string[], loanId: string | null = null): Promise<CasualLoan[]> {
  const rows = (await sql`
    SELECT l.id, l.employee_id, l.principal,
           (EXTRACT(YEAR FROM l.start_date) * 12 + EXTRACT(MONTH FROM l.start_date))::int AS starts,
           CASE WHEN l.status = 'settled' THEN GREATEST(
             (EXTRACT(YEAR FROM l.settled_at) * 12 + EXTRACT(MONTH FROM l.settled_at))::int,
             (SELECT MAX(p.period_year * 12 + p.period_month) FROM payroll_loan_payments p WHERE p.loan_id = l.id)
           ) END AS ends,
           COALESCE((SELECT jsonb_agg(jsonb_build_object('month', p.period_year * 12 + p.period_month, 'amount', p.principal_paid))
                       FROM payroll_loan_payments p WHERE p.loan_id = l.id), '[]'::jsonb) AS repaid
      FROM payroll_loans l
     WHERE l.company_id = ${companyId}::uuid AND l.employee_id = ANY(${employeeIds}::uuid[])
       AND l.status IN ('active', 'settled') AND (l.id = ${loanId}::uuid OR l.fringe_exemption = 'casual_small')
  `) as DbRow[];
  return rows.map((r) => ({
    id: String(r.id), employeeId: String(r.employee_id), principal: Number(r.principal), starts: Number(r.starts),
    ends: r.ends === null ? null : Number(r.ends),
    repaid: (r.repaid as { month: number; amount: number | string }[]).map((p) => ({ month: Number(p.month), amount: Number(p.amount) })),
  }));
}

/** Approval's own check: nobody the run pays owes more than the limit on casual loans in the run's month. */
export async function casualLimitRefusal(companyId: string, runId: string): Promise<{ code: 'casual_loan_limit'; detail: string } | null> {
  const lines = (await sql`
    SELECT l.employee_id, e.employee_number, h.period_year, h.period_month
      FROM payroll_run_lines l
      JOIN payroll_run_headers h ON h.id = l.run_id
      JOIN payroll_employees e ON e.id = l.employee_id AND e.company_id = h.company_id
     WHERE h.id = ${runId}::uuid AND h.company_id = ${companyId}::uuid
  `) as DbRow[];
  if (lines.length === 0) return null;
  const month = monthOf(Number(lines[0]!.period_year), Number(lines[0]!.period_month));
  const loans = await casualLoansOf(companyId, lines.map((r) => String(r.employee_id)));
  const over = lines.filter((r) => owedByAll(loans.filter((l) => l.employeeId === String(r.employee_id)), month) > LIMIT_CENTS)
    .map((r) => String(r.employee_number)).sort();
  if (over.length === 0) return null;
  return {
    code: 'casual_loan_limit',
    detail: `${over.join(', ')}: more than ${formatMoney(CASUAL_LOAN_LIMIT)} is owed on loans marked casual in ${monthName(month)}, `
      + 'so they are not all exempt. Remove the mark from one of the loans, recalculate this run, then approve it.',
  };
}
