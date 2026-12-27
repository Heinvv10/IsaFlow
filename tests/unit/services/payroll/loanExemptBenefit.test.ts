// A loan marked as carrying no fringe benefit never reads the official rate, so a period with no rate cannot stop it.
import { describe, expect, it, vi } from 'vitest';
import type { TxSql } from '@/lib/neon';
import { applyLoanToRun } from '@/modules/accounting/services/payroll/payrollLoanApply';
import { previewLoanToRun } from '@/modules/accounting/services/payroll/payrollLoanPreview';
import { withholdingFor } from '@/modules/accounting/services/payroll/payrollLoanWithholding';

vi.mock('@/lib/neon', () => ({ sql: vi.fn() }));

/** Any use of the rate throws, as a period with no rate on file does. */
const noRate = { valueOf: () => { throw new Error('the official rate was asked for'); } } as unknown as number;
const loan = { loanId: 'l1', companyId: 'c1', runId: 'r1', periodYear: 2023, periodMonth: 5, officialRate: noRate };

function db(exemption: string | null): TxSql {
  return (async (strings: TemplateStringsArray) => {
    const q = strings.join('?');
    const row = {
      id: 'l1', loan_number: 'L-1', employee_id: 'e1', employee_number: 'E001', status: 'active', method: 'declining_balance',
      annual_interest_rate: '0.0000', schedule_row_id: 's1', outstanding_balance: '1000', opening_balance: '1000',
      closing_balance: '0', interest: '0', principal: '1000', installment: '1000', sequence: 1,
      // Comes back only when the query asks for it, as in the database.
      ...(/\bfringe_exemption\b/.test(q) ? { fringe_exemption: exemption } : {}),
    };
    return /^\s*(INSERT|UPDATE)/.test(q) ? [] : [row];
  }) as unknown as TxSql;
}

const readers = {
  preview: async (d: TxSql) => (await previewLoanToRun(loan, d))!.fringeBenefit,
  apply: async (d: TxSql) => (await applyLoanToRun(loan, d))!.fringeBenefit,
  withholding: async (d: TxSql) => (await withholdingFor(loan, { deduction: false, fringe: false }, d))!.fringeBenefit,
};

describe.each(Object.entries(readers))('a period with no official rate (%s)', (_name, read) => {
  it.each(['casual_small', 'own_studies'])('a %s loan carries no benefit and is not refused', async (exemption) => {
    expect(await read(db(exemption))).toBe(0);
  });

  it('a loan with no reason does ask for it', async () => {
    await expect(read(db(null))).rejects.toThrow('the official rate was asked for');
  });
});
