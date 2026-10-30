/**
 * PAYE 4c review #891 round 4: a negative retirement contribution (a reversal of an earlier one) is netted with
 * the contributions to date BEFORE the total is floored at nil and the s11F cap applied, as the certificate
 * reader nets them (4001/4003/4006 summed over the year). Flooring each period on its own kept the deduction for
 * a contribution no longer paid.
 */
import { describe, expect, it } from 'vitest';
import { calculateCumulativePaye } from '@/modules/accounting/services/payroll/payeCumulative';
import type { PayeYearToDate } from '@/modules/accounting/services/payroll/payrollTypes';

const NONE: PayeYearToDate = { periods: 0, periodicTaxable: 0, annualPayments: 0, tablePaye: 0, medicalCredit: 0, additionalMedicalCredit: 0, medicalSchemeFees: 0 };
const r2 = (n: number) => Math.round(n * 100) / 100;

function year(months: Array<{ salary: number; contribution: number }>) {
  let ytd: PayeYearToDate = NONE;
  return months.map((m) => {
    const r = calculateCumulativePaye({
      taxYear: 2027, rebateAge: 40, monthlyMedicalBeneficiaries: 0, medicalSchemeFees: 0,
      regularTaxable: m.salary, annualPayments: 0, retirementContributions: m.contribution, ytd,
    });
    const total = r2(r.regular.monthlyPaye + r.annualPaymentPaye);
    ytd = {
      ...ytd,
      periods: ytd.periods + 1, periodicTaxable: ytd.periodicTaxable + m.salary, tablePaye: r2(ytd.tablePaye + total),
      retirementContributions: r2((ytd.retirementContributions ?? 0) + m.contribution),
      retirementDeduction: r2((ytd.retirementDeduction ?? 0) + r.retirementDeduction),
    };
    return { ...r, total, payeToDate: ytd.tablePaye, deductedToDate: ytd.retirementDeduction! };
  });
}

// Pinned before the round 4 fix (46fb07c71): the netting changes nothing without a reversal.
const PINNED_NO_REVERSAL = [13_595.58, 13_595.59];

describe('retirement contribution reversals in the cumulative PAYE', () => {
  it('a full reversal: R60 000 a month, R3 000 then −R3 000, second month PAYE 15 876.59 and nothing deducted to date', () => {
    const [, m2] = year([{ salary: 60_000, contribution: 3_000 }, { salary: 60_000, contribution: -3_000 }]);
    expect(m2!.total).toBe(15_876.59);
    expect(m2!.deductedToDate).toBe(0);
    // The same PAYE to date as two months with no contribution at all.
    const [, plain] = year([{ salary: 60_000, contribution: 0 }, { salary: 60_000, contribution: 0 }]);
    expect(m2!.payeToDate).toBe(plain!.payeToDate);
  });

  it('a partial reversal: R3 000 then −R1 000 is taxed as R2 000 contributed to date', () => {
    const [, m2] = year([{ salary: 60_000, contribution: 3_000 }, { salary: 60_000, contribution: -1_000 }]);
    const [, net] = year([{ salary: 60_000, contribution: 2_000 }, { salary: 60_000, contribution: 0 }]);
    expect(m2!.deductedToDate).toBe(2_000);
    expect(m2!.deductedToDate).toBe(net!.deductedToDate);
    expect(m2!.payeToDate).toBe(net!.payeToDate);
  });

  it('a reversal larger than everything contributed floors the total at nil, never a negative deduction', () => {
    const [, m2] = year([{ salary: 60_000, contribution: 1_000 }, { salary: 60_000, contribution: -5_000 }]);
    const [, plain] = year([{ salary: 60_000, contribution: 0 }, { salary: 60_000, contribution: 0 }]);
    expect(m2!.deductedToDate).toBe(0);
    expect(m2!.payeToDate).toBe(plain!.payeToDate);
  });

  it('no reversal: R3 000 a month deducts R3 000 a month, unchanged', () => {
    const months = year([{ salary: 60_000, contribution: 3_000 }, { salary: 60_000, contribution: 3_000 }]);
    expect(months.map(m => m.retirementDeduction)).toEqual([3_000, 3_000]);
    expect(months.map(m => m.total)).toEqual(PINNED_NO_REVERSAL);
  });
});
