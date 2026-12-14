/**
 * The e@syFile employee certificate record (3010-4586, BRS V25.3.0): income lines, the 3696 / 3699 totals and the
 * certificate's field order. Moved out of easyFileExportService.ts unchanged (module split ahead of wave 7 CW); the
 * service re-exports it. The scope and out-of-scope notes are in that file's header.
 */

import { UsageError, formatField } from './easyFileFields';
import { assertIncomeTaxReference, validateEmployee } from './easyFileEmployeeChecks';
import { certificateField } from './easyFileCertificateCodes';
import { certificateContactLines } from './easyFileContactFields';
import { lumpSumPayeCode } from './payrollLumpSumFiling';
import { regularDirectiveFieldLines } from './easyFileRegularDirectives';
import { validateCertificateTaxFields } from './irp5ValidationEngine';
import { contractorAwareReason } from './easyFileContractor';
import { birthDate3080, medicalFieldLines } from './easyFileMedicalFields';
import { employerFundContributionFields, retiredMemberFundFields, retirementFieldLines, withDeductionTotal, withDeemedEmployerContributions } from './easyFileRetirementFields';
import type { EmployeeInput, LumpSumInput } from './easyFileTypes';

/** One income line per lump-sum source code, in code order, amounts summed. */
function lumpIncome(lumpSums: LumpSumInput[]): (string | null)[] {
  const byCode = new Map<string, number>();
  for (const l of lumpSums) byCode.set(l.sourceCode, (byCode.get(l.sourceCode) ?? 0) + l.amount);
  return [...byCode.keys()].sort().map(code => formatField(Number(code), byCode.get(code)!, 'N'));
}

/**
 * The income totals (BRS V25.3.0; V23.0.0 the same), from the record's own income fields (36xx-39xx, as written, whole rand):
 *   - 3696 (p. 51) "the sum of all income amounts indicated as non-taxable": 3602, 3703, 3714, 3815, 3821, 3822, 3830, 3832,
 *     3834, 3908; 3922 only up to R300 000 (YoA <= 2026) / R800 000 (from 2027); 3622 + 3835 only while their sum is at most
 *     R5 000 (YoA <= 2026) / R16 000 (from 2027). Mandatory when any of them is completed.
 *   - 3699 (p. 52) "the sum of all amounts for all income source codes NOT included in code 3696"; mandatory when 3696 has
 *     no value; "3696 + 3699 must be equal to the amounts supplied under income"; not completed for 2010-2016.
 */
const NON_TAXABLE_3696 = new Set(['3602', '3703', '3714', '3815', '3821', '3822', '3830', '3832', '3834', '3908']);
export function incomeTotalLines(incomeLines: string[], yearOfAssessment: number): string[] {
  if (yearOfAssessment < 2017) return [];
  const fields = incomeLines.map((l) => { const [code, value] = l.split(','); return { code: code!, value: Number(value) }; });
  const from2027 = yearOfAssessment >= 2027;
  const longService = fields.filter((f) => f.code === '3622' || f.code === '3835').reduce((t, f) => t + f.value, 0);
  const nonTaxable = (f: { code: string; value: number }) => NON_TAXABLE_3696.has(f.code)
    || (f.code === '3922' && f.value <= (from2027 ? 800_000 : 300_000))
    || ((f.code === '3622' || f.code === '3835') && longService <= (from2027 ? 16_000 : 5_000));
  const t3696 = fields.filter(nonTaxable).reduce((t, f) => t + f.value, 0);
  const t3699 = fields.filter((f) => !nonTaxable(f)).reduce((t, f) => t + f.value, 0);
  return [
    ...(t3696 > 0 ? [`3696,${t3696}`] : []),
    ...(t3699 > 0 || t3696 === 0 ? [`3699,${t3699}`] : []),
  ];
}

/** Every refusal of a certificate names its employee and certificate number (a file holds many). */
export function buildEmployeeRecord(emp: EmployeeInput): string[] {
  try {
    return employeeRecord(emp);
  } catch (err) {
    if (err instanceof UsageError && !err.message.includes(emp.certificateNumber)) {
      throw new UsageError(`${emp.surname} (certificate ${emp.certificateNumber}): ${err.message}`);
    }
    throw err;
  }
}

function employeeRecord(emp: EmployeeInput): string[] {
  validateEmployee(emp);
  const birth3080 = birthDate3080(emp);
  const lumpSums = emp.lumpSums ?? [];
  const under4115 = lumpSums.filter(l => lumpSumPayeCode(l.sourceCode) === '4115');
  const paye4115 = Math.round(under4115.reduce((t, l) => t + l.paye, 0) * 100) / 100;
  // No tax at all: an IT3(a) with a reason code instead of the tax fields (BRS
  // V25.3.0 p. 17, 3015), from nilTaxReason: 02 / 04 under the threshold, 08
  // (medical credits) above it. Lump sums are outside 3601/3605: a nil
  // directive beside taxable pay over the threshold is no reason 04 either.
  const it3a = emp.paye4102 <= 0 && paye4115 <= 0;
  // A contractor's certificate with no tax is reason 03 (BRS V25.3.0 p. 109), at any amount: easyFileContractor.
  // With contractor income (3616) the reason is 03, valid beside it (BRS V25.3.0 p. 62, 109); the employee part of a mixed certificate is
  // still judged by nilTaxReason (refused when it is over the threshold with no tax): the reason is never a way round that.
  const reason = it3a ? contractorAwareReason(emp) : null;
  const medical = medicalFieldLines(emp);
  // RF: 4001 / 4003 / 4006 include the employer's contributions deemed paid by the employee (the non-cash 3817 / 3825 / 3828).
  const retirement = retirementFieldLines(withDeemedEmployerContributions(emp.retirementFund, emp.fringeBenefits ?? []));
  const employerFund = employerFundContributionFields(emp.fringeBenefits ?? []);
  assertIncomeTaxReference(emp, reason);
  // BRS V25.3.0 p. 33-34: "If the lump sum is the only income on the certificate", 3200 and 3210 are 1.0000.
  const lumpSumOnly = lumpSums.some(l => l.amount >= 1) && emp.grossSalary3601 < 1 && (emp.annualPayments3605 ?? 0) < 1
    && (emp.independentContractor3616 ?? 0) < 1 && ![...(emp.cashAllowances ?? []), ...(emp.fringeBenefits ?? [])].some(f => f.amount >= 1);
  // Directive fields before the income codes, so a bad directive is named by its own field (3233) first.
  const directiveFields = lumpSums.flatMap(l => [
    formatField(3230, l.directiveNumber, 'AN'),
    formatField(3231, l.directiveIssuedDate, 'N'),
    formatField(3232, l.sourceCode, 'N'),
    formatField(3233, l.amount, 'N'),
  ]);
  const income = [
    formatField(3601, emp.grossSalary3601 > 0 ? emp.grossSalary3601 : null, 'N'),
    formatField(3605, (emp.annualPayments3605 ?? 0) > 0 ? emp.annualPayments3605! : null, 'N'),
    formatField(3616, (emp.independentContractor3616 ?? 0) > 0 ? emp.independentContractor3616! : null, 'N'),
    // Income codes in code order, as the BRS file layout lists them: 36xx, 38xx, then 39xx.
    ...[...(emp.cashAllowances ?? []), ...(emp.fringeBenefits ?? [])].sort((a, b) => a.sourceCode.localeCompare(b.sourceCode)).map(f => formatField(Number(f.sourceCode), f.amount >= 1 ? f.amount : null, 'N')),
    ...lumpIncome(lumpSums),
  ].filter((l): l is string => l !== null);
  const lines: (string | null)[] = [
    certificateField('certificateNumber', emp.certificateNumber),
    certificateField('certificateType', it3a ? 'IT3(a)' : 'IRP5'),
    certificateField('natureOfPerson', 'A'),
    certificateField('yearOfAssessment', emp.yearOfAssessment),
    certificateField('surname', emp.surname),
    certificateField('firstTwoNames', emp.firstNames),
    certificateField('initials', emp.initials),
    certificateField('identityNumber', emp.idNumber),
    certificateField('dateOfBirth', birth3080),
    certificateField('incomeTaxReference', emp.taxNumber),
    certificateField('taxPeriodStart', emp.taxPeriodStart),
    certificateField('taxPeriodEnd', emp.taxPeriodEnd),
    certificateField('payPeriodsInYear', lumpSumOnly ? 1 : emp.payPeriodsInYear),
    certificateField('payPeriodsWorked', lumpSumOnly ? 1 : emp.payPeriodsWorked),
    ...certificateContactLines(emp), // 3211-3294 addresses, 3240-3245 bank (wave 7 EA2; BRS V25.3.0 pp. 35-46)
    ...directiveFields,
    ...regularDirectiveFieldLines(emp.regularDirectiveNumbers, lumpSums.length, `${emp.firstNames} ${emp.surname}`.trim()),
    ...income,
    ...incomeTotalLines(income, emp.yearOfAssessment),
    ...retirement.beforeMedical,
    ...medical.fees,
    ...retirement.afterMedical,
    it3a ? null : formatField(4102, emp.paye4102, 'N_CENTS'),
    // 4115 only for 3901 / 3915 / 3920-3924 (lumpSumPayeCode); a 3907's PAYE is in 4102.
    !it3a && under4115.length > 0 ? formatField(4115, paye4115, 'N_CENTS') : null,
    ...medical.credits,
    // 4141 is ONE field: the employee's and the employer's UIF together.
    formatField(4141, Math.round((emp.uifEmployee + emp.uifEmployer) * 100) / 100, 'N_CENTS'),
    formatField(4142, emp.sdl4142, 'N_CENTS'),
    reason ? `4150,${reason}` : null,
    // 4472 / 4473 / 4474 / 4475 = the employer's contributions, each equal to its non-cash benefit 3817 / 3825 / 3810 / 3828
    // (BRS V25.3.0 p. 55, 103; V13.1 rule "3810 must equal 4474"): easyFileRetirementFields.employerFundContributionFields.
    ...employerFund,
    // 4582 (BRS p. 105): mandatory with 3701 / 3802, kept inside 20-80% of them (allowanceCertificateFields).
    emp.paye4582 !== undefined ? formatField(4582, emp.paye4582, 'N') : null,
    ...retiredMemberFundFields(emp.fringeBenefits ?? []), // DBF: 4585 / 4586, para 12D(6) members (BRS p. 105-106)
    '9999,9999',
  ];
  const record = withDeductionTotal(lines.filter((l): l is string => l !== null));
  const broken = validateCertificateTaxFields(record);
  if (broken.length > 0) {
    throw new UsageError(`${emp.surname} (certificate ${emp.certificateNumber}): ${broken.map(m => m.message).join(' ')}`);
  }
  return record;
}
