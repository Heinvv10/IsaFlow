// An interest_free loan charges no interest, so its fringe benefit uses a rate of 0, whatever rate the row holds.
import { describe, expect, it, vi } from 'vitest';
import type { TxSql } from '@/lib/neon';
import { applyLoanToRun } from '@/modules/accounting/services/payroll/payrollLoanApply';
import { previewLoanToRun } from '@/modules/accounting/services/payroll/payrollLoanPreview';
import { withholdingFor } from '@/modules/accounting/services/payroll/payrollLoanWithholding';

vi.mock('@/lib/neon', () => ({ sql: vi.fn() }));

const loan = { loanId: 'l1', companyId: 'c1', runId: 'r1', periodYear: 2027, periodMonth: 1, officialRate: 0.085 as number | null };
// Before 1 June 2023 the table holds no rate.
const unrated = { ...loan, periodYear: 2023, periodMonth: 5, officialRate: null };

/** One loan of R12 000 outstanding. `method` comes back only when the query asks for it, as in the database. */
function db(method: string, rate: number, opening = '12000'): TxSql {
  return (async (strings: TemplateStringsArray) => {
    const q = strings.join('?');
    const columns = {
      id: 'l1', loan_number: 'L-1', employee_id: 'e1', employee_number: 'E001', status: 'active', annual_interest_rate: rate.toFixed(4),
      schedule_row_id: 's1', outstanding_balance: '12000', opening_balance: opening, closing_balance: '11000',
      interest: '0', principal: '1000', installment: '1000', sequence: 1,
      ...(/\b(l\.)?method\b/.test(q) ? { method } : {}),
    };
    return /^\s*(INSERT|UPDATE)/.test(q) ? [] : [columns];
  }) as unknown as TxSql;
}

const readers = {
  preview: async (d: TxSql, input = loan) => (await previewLoanToRun(input, d))!.fringeBenefit,
  apply: async (d: TxSql, input = loan) => (await applyLoanToRun(input, d))!.fringeBenefit,
  withholding: async (d: TxSql, input = loan) => (await withholdingFor(input, { deduction: false, fringe: false }, d))!.fringeBenefit,
};

describe.each(Object.entries(readers))('low-interest fringe benefit (%s)', (_name, read) => {
  // R12 000 x (8.5% - rate) / 12
  it.each([
    ['interest_free', 0.15, 85],
    ['interest_free', 0.03, 85],
    ['interest_free', 0, 85],
    ['declining_balance', 0.15, 0],
    ['declining_balance', 0.03, 55],
    ['straight_line', 0.03, 55],
    ['declining_balance', 0, 85],
  ])('%s at a stored %f is R%f', async (method, rate, benefit) => {
    expect(await read(db(method, rate))).toBe(benefit);
  });
});

describe.each(Object.entries(readers))('a period with no official rate (%s)', (_name, read) => {
  it('refuses a loan that needs the rate, naming the period', async () => {
    await expect(read(db('declining_balance', 0.03), unrated)).rejects.toThrow('No official rate on file for 2023-05');
  });

  it('does not refuse an exempt loan, which has no benefit and so needs no rate', async () => {
    const exempt = (async (strings: TemplateStringsArray) => (await db('declining_balance', 0.03)(strings))
      .map((row) => ({ ...(row as object), fringe_exemption: 'own_studies' }))) as unknown as TxSql;
    expect(await read(exempt, unrated)).toBe(0);
  });

  it('does not refuse a loan with nothing outstanding, which has no benefit', async () => {
    expect(await read(db('declining_balance', 0.03, '0'), unrated)).toBe(0);
  });
});
