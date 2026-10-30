/**
 * PAYE 4c: the employee's retirement fund contributions on the e@syFile record.
 *
 * SARS BRS PAYE Employer Reconciliation V25.3.0 (Jun-26):
 * - p. 101: 4001 "Total pension fund contributions paid and 'deemed paid' by
 *   employee"; 4003 "Total provident fund contributions paid and 'deemed paid'
 *   by employee"; p. 102: 4006 "Total retirement annuity fund contributions
 *   paid and 'deemed paid' by employee".
 * - p. 53-54 (Deductions/Contributions, N15): "All deductions and
 *   contributions that have a value must be reported, and those that do not
 *   have a value must not be reported"; "Cents must be omitted"; "No negative
 *   amounts are allowed".
 * - 4474 is the EMPLOYER's medical scheme contributions (p. 103), and 4472 /
 *   4473 / 4475 the employer's fund contributions beside 3817 / 3825 / 3828
 *   (p. 54): PAYE 4b, never emitted here.
 * The contributions are reported whole, not the capped deduction: SARS
 * PAYE-GEN-01-G21 (2027) p. 11 "Total current retirement annuity fund
 * contributions reflect under code 4006".
 */
import { describe, expect, it } from 'vitest';
import { buildEmployeeRecord, type EmployeeInput } from '@/modules/accounting/services/payroll/easyFileExportService';
import { validateCertificateTaxFields } from '@/modules/accounting/services/payroll/irp5ValidationEngine';

const base: EmployeeInput = {
  certificateNumber: '712345678920270200000000000001',
  yearOfAssessment: 2027,
  surname: 'Molefe',
  firstNames: 'Thandi',
  initials: 'T',
  idNumber: '9001015009087',
  taxNumber: '0123456789',
  employmentStartDate: '20250301',
  employmentEndDate: null,
  periodsInYoA: 12,
  grossSalary3601: 720_000,
  paye4102: 149_285.88,
  uifEmployee: 2_125.44,
  uifEmployer: 2_125.44,
  sdl4142: 7_200,
  taxThreshold: 99_000,
};
const at = (lines: string[], code: string) => lines.findIndex(l => l.startsWith(`${code},`));

describe('PAYE 4c: 4001 / 4003 / 4006 on the certificate', () => {
  it('each code with a value, cents dropped, in code order around 4005 and before 4102', () => {
    const lines = buildEmployeeRecord({
      ...base,
      retirementFund: { pension4001: 1_200.6, provident4003: 0.4, annuity4006: 32_503.08 },
      medical: { fees: 96_000, credit: 15_120, additionalCredit: 0, age65OrOlder: false, recorded: true },
    });
    expect(lines).toContain('4001,1200');
    expect(lines).toContain('4006,32503');
    // 0.40 has no value once the cents are dropped, and "those that do not have a value must not be reported".
    expect(at(lines, '4003')).toBe(-1);
    expect(at(lines, '4001')).toBeLessThan(at(lines, '4005'));
    expect(at(lines, '4005')).toBeLessThan(at(lines, '4006'));
    expect(at(lines, '4006')).toBeLessThan(at(lines, '4102'));
    expect(lines.some(l => /^44(72|73|74|75),/.test(l))).toBe(false);
    expect(validateCertificateTaxFields(lines)).toEqual([]);
  });

  it('no contributions: no retirement code at all', () => {
    const lines = buildEmployeeRecord({ ...base, retirementFund: { pension4001: 0, provident4003: 0, annuity4006: 0 } });
    expect(lines.some(l => /^400[1-7],/.test(l))).toBe(false);
    expect(buildEmployeeRecord(base).some(l => /^400[1-7],/.test(l))).toBe(false);
  });
});

/**
 * PR #891 round 6: the nil-tax reason (4150) tests the balance of remuneration,
 * 3601 + 3605 less the retirement fund deduction PAYE allowed, against the
 * threshold. SARS G21 (2027) p. 10 "DEDUCTION TO DETERMINE THE BALANCE OF
 * REMUNERATION" (s11F); p. 28 "earns remuneration which does not exceed the
 * annual tax threshold (R99 000 if less than 65 years old ...)": "No
 * employees' tax to be deducted". BRS V25.3.0 p. 109 has no s11F reason: 02
 * "Earn less than the tax threshold" (UNVERIFIED that SARS accepts it here).
 */
describe('PR #891 round 6: 4150 counts the s11F deduction', () => {
  const nil = { ...base, paye4102: 0, sdl4142: 0 };

  it('R10 000 a month with R2 500 to an RA, no medical aid, under 65: an IT3(a) with 4150 = 02 [G21 (2027) p. 10, 28]', () => {
    // R120 000 less the R30 000 deduction (under 27.5% of R120 000 = R33 000) = R90 000, under R99 000.
    const lines = buildEmployeeRecord({
      ...nil,
      grossSalary3601: 120_000,
      retirementFund: { pension4001: 0, provident4003: 0, annuity4006: 30_000, allowedDeduction: 30_000 },
    });
    expect(lines).toContain('3015,"IT3(a)"');
    expect(lines).toContain('4150,02');
    expect(lines).toContain('4006,30000');
    expect(at(lines, '4102')).toBe(-1);
    expect(validateCertificateTaxFields(lines)).toEqual([]);
  });

  it('the same pay with no deduction recorded is still refused: gross R120 000 is above R99 000', () => {
    expect(() => buildEmployeeRecord({ ...nil, grossSalary3601: 120_000 })).toThrow(/above the tax threshold of R99000\.00/);
  });

  it('the allowed deduction counts, not the raw contributions: R60 000 paid but R41 250 allowed leaves R108 750, refused', () => {
    expect(() => buildEmployeeRecord({
      ...nil,
      grossSalary3601: 150_000,
      retirementFund: { pension4001: 60_000, provident4003: 0, annuity4006: 0, allowedDeduction: 41_250 },
    })).toThrow(/R 150 000\.00 \(R 108 750\.00 after the retirement fund deduction of R 41 250\.00\) which is above the tax threshold/);
  });

  it('a deduction that does not bring the pay under the threshold still needs 08 (a medical credit above nil)', () => {
    const above = {
      ...nil,
      grossSalary3601: 144_000,
      retirementFund: { pension4001: 12_000, provident4003: 0, annuity4006: 0, allowedDeduction: 12_000 },
    };
    expect(() => buildEmployeeRecord(above)).toThrow(/R 132 000\.00 after the retirement fund deduction/);
    const lines = buildEmployeeRecord({
      ...above,
      medical: { fees: 24_000, credit: 8_016, additionalCredit: 0, age65OrOlder: false, recorded: true },
    });
    expect(lines).toContain('4150,08');
    expect(validateCertificateTaxFields(lines)).toEqual([]);
  });
});
