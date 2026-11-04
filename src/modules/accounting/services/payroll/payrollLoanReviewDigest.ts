import { createHash } from 'node:crypto';
import type { ApplyLoanResult } from './payrollLoanService';

export interface LoanReviewLineFacts {
  grossPay: number;
  taxableIncome: number;
  paye: number;
  uifEmployee: number;
  uifEmployer: number;
  netPay: number;
  componentBreakdown: unknown;
}

const cents = (value: number) => Math.round(value * 100);

function canonicalBreakdown(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  return value.map((item) => {
    const row = item as Record<string, unknown>;
    return [
      row.componentId, row.sarsSourceCode, cents(Number(row.amount)), row.isTaxable === true,
      row.isUifApplicable === true, row.isNonCash === true,
    ];
  });
}

export function loanReviewCalculationDigest(
  employeeId: string,
  applications: ApplyLoanResult[],
  line: LoanReviewLineFacts,
): string {
  const loans = applications.map((app) => ({
    loanId: app.loanId,
    scheduleRowId: app.scheduleRowId,
    installment: cents(app.installment),
    interest: cents(app.interest),
    principal: cents(app.principal),
    fringeBenefit: cents(app.fringeBenefit),
  })).sort((a, b) => a.scheduleRowId.localeCompare(b.scheduleRowId));
  return createHash('sha256').update(JSON.stringify({
    employeeId,
    loans,
    line: {
      grossPay: cents(line.grossPay),
      taxableIncome: cents(line.taxableIncome),
      paye: cents(line.paye),
      uifEmployee: cents(line.uifEmployee),
      uifEmployer: cents(line.uifEmployer),
      netPay: cents(line.netPay),
      componentBreakdown: canonicalBreakdown(line.componentBreakdown),
    },
  })).digest('hex');
}
