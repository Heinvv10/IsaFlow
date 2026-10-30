/**
 * PAYE 4c review #891 round 7: a negative donation (4030, a reversal of an earlier one) is netted with the
 * donations to date BEFORE the total is floored at nil and added back to the s11F remuneration base, as the
 * retirement contributions are (round 4). Flooring each period on its own kept the reversed donation in the base
 * and overstated the retirement fund deduction.
 */
import { describe, expect, it } from 'vitest';
import { calculateCumulativePaye } from '@/modules/accounting/services/payroll/payeCumulative';
import type { PayeYearToDate } from '@/modules/accounting/services/payroll/payrollTypes';

const NONE: PayeYearToDate = { periods: 0, periodicTaxable: 0, annualPayments: 0, tablePaye: 0, medicalCredit: 0, additionalMedicalCredit: 0, medicalSchemeFees: 0 };
const r2 = (n: number) => Math.round(n * 100) / 100;

/** Each month as payrollCalculator passes it: a taxable 4030 deduction comes off regularTaxable and is reported as donations. */
function year(months: Array<{ salary: number; contribution: number; donation: number }>) {
  let ytd: PayeYearToDate = NONE;
  return months.map((m) => {
    const regularTaxable = Math.max(0, m.salary - m.donation);
    const r = calculateCumulativePaye({
      taxYear: 2027, rebateAge: 40, monthlyMedicalBeneficiaries: 0, medicalSchemeFees: 0,
      regularTaxable, annualPayments: 0, retirementContributions: m.contribution, donations: m.donation, ytd,
    });
    const total = r2(r.regular.monthlyPaye + r.annualPaymentPaye);
    ytd = {
      ...ytd,
      periods: ytd.periods + 1, periodicTaxable: ytd.periodicTaxable + regularTaxable, tablePaye: r2(ytd.tablePaye + total),
      retirementContributions: r2((ytd.retirementContributions ?? 0) + m.contribution),
      retirementDeduction: r2((ytd.retirementDeduction ?? 0) + r.retirementDeduction),
      donations: r2((ytd.donations ?? 0) + m.donation),
    };
    return { ...r, total, payeToDate: ytd.tablePaye, deductedToDate: ytd.retirementDeduction! };
  });
}

describe('donation reversals in the s11F remuneration base', () => {
  it('Codex repro: R20 000 a month, R8 000 contributed, R1 000 donated then reversed: second month PAYE R1 305.00', () => {
    const [, m2] = year([
      { salary: 20_000, contribution: 8_000, donation: 1_000 },
      { salary: 20_000, contribution: 8_000, donation: -1_000 },
    ]);
    expect(m2!.total).toBe(1_305);
    // The same PAYE and deduction to date as two months with no donation at all.
    const [, plain] = year([
      { salary: 20_000, contribution: 8_000, donation: 0 },
      { salary: 20_000, contribution: 8_000, donation: 0 },
    ]);
    expect(m2!.payeToDate).toBe(plain!.payeToDate);
    expect(m2!.deductedToDate).toBe(plain!.deductedToDate);
  });

  it('a partial reversal: R1 000 then −R400 adds back R600 donated to date', () => {
    const [, m2] = year([
      { salary: 20_000, contribution: 8_000, donation: 1_000 },
      { salary: 20_000, contribution: 8_000, donation: -400 },
    ]);
    const [, net] = year([
      { salary: 20_000, contribution: 8_000, donation: 600 },
      { salary: 20_000, contribution: 8_000, donation: 0 },
    ]);
    expect(m2!.deductedToDate).toBe(net!.deductedToDate);
    expect(m2!.payeToDate).toBe(net!.payeToDate);
  });
});
