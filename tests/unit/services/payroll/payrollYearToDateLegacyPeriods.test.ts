/**
 * PAYE 4c, review #891: a pre-948 line's taxable-flagged retirement
 * contributions were taken off its periodic_taxable by the old calculator, so
 * a contribution as large as the month's pay stored it as nil. Added back to
 * periodicTaxable, that month must count as a period again (else the year to
 * date annualises its pay over one month too few); a severance-only line, nil
 * with nothing to add back, stays no period. Round 3: where the deduction
 * exceeded periodic pay the old calculator took the excess off the annual
 * payments, so the add-back goes back where it came from, and never invents
 * pay a contribution larger than all of it took to nil.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { sqlMock } = vi.hoisted(() => ({ sqlMock: vi.fn() }));
vi.mock('@/lib/neon', () => ({ sql: sqlMock }));
vi.mock('@/modules/accounting/services/payroll/payrollMedicalRecord', () => ({ loadMedicalRecord: vi.fn(async () => new Map()) }));

import { legacyRetirementAddBack, loadPayeYearToDate, yearToDatePeriods } from '@/modules/accounting/services/payroll/payrollYearToDate';

const EMP = '00000000-0000-0000-0000-0000000000e1';
const COMPANY = '00000000-0000-0000-0000-0000000000c1';
const RUN = '00000000-0000-0000-0000-0000000000a1';

beforeEach(() => sqlMock.mockReset());

describe('yearToDatePeriods', () => {
  it('counts a line whose stored periodic pay its legacy deduction took to nil', () => {
    expect(yearToDatePeriods(1, { march: 0 }, { march: 20_000 })).toBe(2);
  });
  it('leaves a nil line with nothing to add back (severance only) as no period', () => {
    expect(yearToDatePeriods(1, { march: 0, april: 0 }, { march: 20_000 })).toBe(2);
    expect(yearToDatePeriods(2, { april: 0 }, {})).toBe(2);
  });
});

/** The calculator before 4c (payrollCalculator before #891), for the expected figures. */
function oldSplit(p: number, a: number, d: number): { periodic: number; annual: number } {
  const periodic = p + Math.min(0, a);
  const annual = Math.max(0, a);
  return { periodic: Math.max(0, periodic - d), annual: Math.max(0, annual - Math.max(0, d - periodic)) };
}

/** A pre-948 line as stored, and its record, from its gross pay and deductions (r of d its retirement). */
function legacyLine(p: number, a: number, d: number, r: number) {
  return { stored: oldSplit(p, a, d), legacy: { taxable: r, annual: Math.max(0, a), excess: d - (p + Math.min(0, a)) } };
}

describe('legacyRetirementAddBack', () => {
  it('restores the Codex example: R20 000 salary, R100 000 bonus, R30 000 contribution (stored 0 / 90 000)', () => {
    const { stored, legacy } = legacyLine(20_000, 100_000, 30_000, 30_000);
    expect(stored).toEqual({ periodic: 0, annual: 90_000 });
    const add = legacyRetirementAddBack(stored, legacy);
    expect({ periodic: stored.periodic + add.periodic, annual: stored.annual + add.annual }).toEqual({ periodic: 20_000, annual: 100_000 });
  });

  it('adds a contribution smaller than periodic pay back to periodic only', () => {
    const { stored, legacy } = legacyLine(30_000, 50_000, 1_000, 1_000);
    expect(legacyRetirementAddBack(stored, legacy)).toEqual({ periodic: 1_000, annual: 0 });
  });

  it('invents no pay from a contribution larger than salary and bonus together', () => {
    const { stored, legacy } = legacyLine(20_000, 10_000, 50_000, 50_000);
    expect(stored).toEqual({ periodic: 0, annual: 0 });
    expect(legacyRetirementAddBack(stored, legacy)).toEqual({ periodic: 20_000, annual: 10_000 });
  });

  it('undoes only the contribution, leaving other taxable deductions deducted', () => {
    // R10 000 of other taxable deductions: without the R40 000 contribution, 10 000 periodic / 10 000 annual.
    const { stored, legacy } = legacyLine(20_000, 10_000, 50_000, 40_000);
    expect(legacyRetirementAddBack(stored, legacy)).toEqual({ periodic: 10_000, annual: 10_000 });
  });

  it('matches the old calculator without the contribution over a grid of lines', () => {
    for (const p of [0, 5_000, 20_000]) for (const a of [-3_000, 0, 8_000, 100_000]) for (const other of [0, 4_000]) {
      for (const r of [500, 2_000, 30_000, 200_000]) {
        const { stored, legacy } = legacyLine(p, a, other + r, r);
        const add = legacyRetirementAddBack(stored, legacy);
        const want = oldSplit(p, a, other);
        expect([stored.periodic + add.periodic, stored.annual + add.annual], JSON.stringify({ p, a, other, r }))
          .toEqual([want.periodic, want.annual]);
      }
    }
  });
});

describe('loadPayeYearToDate with a pre-948 line reduced to nil', () => {
  it('restores the period through the retirement record (one rule)', async () => {
    // 1: the year-to-date lines (March nil after a R20 000 taxable RA, April R20 000); 2: the retirement record.
    sqlMock
      .mockResolvedValueOnce([{
        employee_id: EMP, periods: 1, paid_periods: 1, legacy_lines: { 'line-march': ['0.00', '0.00'] },
        periodic: '20000', annual: '0', table_paye: '2000', medical_credit: '0', additional_medical_credit: '0',
      }])
      .mockResolvedValueOnce([{
        employee_id: EMP, pension: '0', provident: '0', annuity: '40000', contributions: '40000', deduction: '40000',
        legacy_by_line: { 'line-march': { taxable: 20000, annual: 0, excess: 0 } }, donations: '0',
      }]);
    const ytd = (await loadPayeYearToDate(COMPANY, RUN, { year: 2026, month: 5 }, [EMP])).get(EMP)!;
    expect(ytd.periods).toBe(2);
    expect(ytd.paidPeriods).toBe(2);
    expect(ytd.periodicTaxable).toBe(40_000);
    expect(ytd.annualPayments).toBe(0);
  });

  it('puts the Codex example back as 20 000 periodic / 100 000 annual, still a period', async () => {
    sqlMock
      .mockResolvedValueOnce([{
        employee_id: EMP, periods: 0, paid_periods: 1, legacy_lines: { 'line-march': ['0.00', '90000.00'] },
        periodic: '0', annual: '90000', table_paye: '20000', medical_credit: '0', additional_medical_credit: '0',
      }])
      .mockResolvedValueOnce([{
        employee_id: EMP, pension: '0', provident: '0', annuity: '30000', contributions: '30000', deduction: '30000',
        legacy_by_line: { 'line-march': { taxable: '30000', annual: '100000', excess: '10000' } }, donations: '0',
      }]);
    const ytd = (await loadPayeYearToDate(COMPANY, RUN, { year: 2026, month: 4 }, [EMP])).get(EMP)!;
    expect(ytd).toMatchObject({ periods: 1, paidPeriods: 1, periodicTaxable: 20_000, annualPayments: 100_000 });
  });

  it('still counts no period for a nil line the record has nothing for', async () => {
    sqlMock
      .mockResolvedValueOnce([{
        employee_id: EMP, periods: 1, paid_periods: 1, legacy_lines: { 'line-severance': [0, 0] },
        periodic: '20000', annual: '0', table_paye: '2000', medical_credit: '0', additional_medical_credit: '0',
      }])
      .mockResolvedValueOnce([]);
    const ytd = (await loadPayeYearToDate(COMPANY, RUN, { year: 2026, month: 5 }, [EMP])).get(EMP)!;
    expect(ytd.periods).toBe(1);
    expect(ytd.paidPeriods).toBe(1);
    expect(ytd.periodicTaxable).toBe(20_000);
  });

  it('counts an annual-only line a period paid but not a period of pay (review #891 round 5)', async () => {
    // March: bonus only (annual 300 000), stored by 948; April: salary R20 000.
    sqlMock
      .mockResolvedValueOnce([{
        employee_id: EMP, periods: 1, paid_periods: 2, legacy_lines: null,
        periodic: '20000', annual: '300000', table_paye: '90000', medical_credit: '0', additional_medical_credit: '0',
      }])
      .mockResolvedValueOnce([]);
    const ytd = (await loadPayeYearToDate(COMPANY, RUN, { year: 2026, month: 5 }, [EMP])).get(EMP)!;
    expect(ytd).toMatchObject({ periods: 1, paidPeriods: 2 });
    const query = (sqlMock.mock.calls[0]![0] as TemplateStringsArray).join('?');
    expect(query).toMatch(/COUNT\(\*\) FILTER \(WHERE periodic > 0 OR annual > 0\)::int AS paid_periods/);
  });

  it('restores a pre-948 bonus-only line its legacy deduction took to nil as a period paid, not a period of pay', async () => {
    // March: R100 000 bonus only, a R100 000 taxable RA took it to nil (stored 0 / 0); the add-back restores the bonus.
    sqlMock
      .mockResolvedValueOnce([{
        employee_id: EMP, periods: 1, paid_periods: 1, legacy_lines: { 'line-march': ['0.00', '0.00'] },
        periodic: '20000', annual: '0', table_paye: '2000', medical_credit: '0', additional_medical_credit: '0',
      }])
      .mockResolvedValueOnce([{
        employee_id: EMP, pension: '0', provident: '0', annuity: '100000', contributions: '100000', deduction: '0',
        legacy_by_line: { 'line-march': { taxable: '100000', annual: '100000', excess: '100000' } }, donations: '0',
      }]);
    const ytd = (await loadPayeYearToDate(COMPANY, RUN, { year: 2026, month: 5 }, [EMP])).get(EMP)!;
    expect(ytd).toMatchObject({ periods: 1, paidPeriods: 2, periodicTaxable: 20_000, annualPayments: 100_000 });
  });
});
