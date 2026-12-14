/**
 * SARS e@syFile IRP5 Export Service
 * Produces a CSV import file that can be loaded into SARS e@syFile Employer.
 *
 * Spec: SARS BRS — PAYE Employer Reconciliation v25.2.0 (effective 1 March 2026).
 *
 * MVP scope:
 *   - IRP5 certificates, and an IT3(a) when no tax was deducted at all (4150
 *     reason 04 with a directive, else 02; BRS V25.3.0 p. 17, 58, 108). No ITREG.
 *   - Natural persons with valid RSA ID (nature-of-person A)
 *   - Income code 3601 (gross salary/wages), and 3605 annual payments (bonus,
 *     leave pay on resignation, notice pay — SARS PAYE-GEN-01-G21 (2027) p. 33:
 *     "Reflect under code 3605"), which 3601 then excludes
 *   - Non-cash fringe benefits (3801, the loan benefit; payrollNonCashFiling)
 *     under their own income code, outside 3601. Their PAYE is in 4102.
 *   - Lump sums paid under a SARS directive, in a run (audit 2026-10-18 P3) or
 *     outside payroll (directivePaymentFiling, PAYE 4a follow-ups G1): the
 *     income code (3901, or 3907 for other lump sums) with its PAYE under 4115
 *     for 3901 (G21 (2027) p. 22) and under 4102 for 3907 (G21 p. 21; BRS
 *     V25.3.0 p. 57 lists the 4115 codes), and the lump-sum directive group
 *     3230 number, 3231 issued date, 3232 income source code, 3233 income
 *     amount (BRS "Directive Information", p. 41–44; the optional 3234 type
 *     indicator is left out). 3601 excludes them.
 *   - Deduction codes 4001/4003/4006 (retirement funds, easyFileRetirementFields), 4102 (PAYE),
 *     4115 (PAYE on lump sums), 4141 (total UIF: employee + employer), 4142 (SDL)
 *   - The certificate tax period (3170 / 3180) and pay periods (3200 / 3210), from the employee's start and leaving
 *     dates within the period (easyFileInput); identity and period codes: easyFileCertificateCodes
 *
 * Deliberately out of scope — will be added in later iterations:
 *   - The 4149 total (tax, UIF and SDL). The income totals 3696 / 3699 are written (incomeTotalLines, BRS
 *     V25.3.0 p. 51-52); 3697 / 3698 are pre-2017 only and never written.
 *   - Reason codes 4150 other than 02, 04 and 08 (08: medical credits, with
 *     4005/4116/4120, easyFileMedicalFields; PAYE 4a follow-ups round 2, R3).
 *   - ETI (codes 3026, 3190, 7002-7009)
 *   - Foreign nationals / passport / alternate ID (codes 3061/3065/3066/3070/3075)
 *   - The mandatory fields IsaFlow holds no data for (addresses, bank details, 3026 / 3195 / 3220 / 3263 / 3136):
 *     easyFileCertificateCodes.UNWRITTEN_MANDATORY_CODES
 *   - Fixed-rate PAYE directives
 *   - Allowances 3704-3713 (paid as cash, so in 3601; 3701 and the reimbursive travel 3702 / 3703 / 3722 are certified under their own
 *     codes, payrollAllowanceFiling, with 3696 beside a 3703); other fringe benefits (a hand-made 38xx is paid as cash, so in 3601)
 *   - Non-natural persons / directors / asylum seekers
 *
 * The service throws UsageError on missing employer data so the caller can
 * surface a clear remediation message to the user.
 */

import { UsageError, formatField, isValidPayeRef, isValidSdlRef, isValidUifRef, isValidTaxNumber } from './easyFileFields';
import { filingDateMessage } from './easyFileEmployeeChecks';
import { buildPspCertificateRecord } from './easyFilePspCertificate';
import { buildEmployerRecord } from './easyFileEmployerRecord';
import { buildEmployeeRecord } from './easyFileEmployeeRecord';
import type { BuildInput } from './easyFileTypes';

export { UsageError, formatField, isValidPayeRef, isValidSdlRef, isValidUifRef, isValidTaxNumber };
export { splitCertificateIncome } from './payrollLumpSumFiling';
export { buildCertificateNumber } from './easyFileCertificateNumber';
export { buildEmployerRecord, buildEmployeeRecord };
export { incomeTotalLines } from './easyFileEmployeeRecord';

// ─── Types ────────────────────────────────────────────────────────────────────
export type { EmployerInput, EmployeeInput, LumpSumInput, BuildInput } from './easyFileTypes';

// ─── File assembly (the employer and employee records: easyFileEmployerRecord, easyFileEmployeeRecord) ─────────

export function buildTrailerRecord(recordCount: number): string[] {
  // 6010 = count of records excluding the trailer itself (i.e. employer 2010
  // + all employee 3010 records).
  return [
    `6010,${recordCount}`,
    '9999,9999',
  ];
}

export function buildIrp5File(input: BuildInput): string {
  const psp = input.pspCertificates ?? [];
  if (input.employees.length + psp.length === 0) {
    throw new UsageError('Cannot build an IRP5 file with zero employees');
  }
  // BRS V25.3.0 p. 32: no 3180 more than 30 days after today. Refused for a file that is filed (EMP501 finalise and its
  // download); the ad-hoc export (`filingDate: 'warn'`) builds it and says so (easyFileInput's warnings).
  if (input.filingDate !== 'warn') {
    const kind = String(input.employer.reconciliationPeriod).endsWith('08') ? 'interim' : 'annual';
    const early = filingDateMessage([...input.employees, ...psp.map((c) => ({ taxPeriodEnd: c.periodEnd }))], kind, input.employer.transactionYear, input.asOf ?? new Date());
    if (early) throw new UsageError(early);
  }
  const lines: string[] = [];
  lines.push(...buildEmployerRecord(input.employer));
  for (const emp of input.employees) {
    lines.push(...buildEmployeeRecord(emp));
  }
  for (const c of psp) lines.push(...buildPspCertificateRecord(c)); // wave 6 PSP-H: nature of person H
  const recordCount = 1 + input.employees.length + psp.length; // 2010 + each 3010
  lines.push(...buildTrailerRecord(recordCount));
  // BRS §3 file is newline-delimited. Use CRLF — e@syFile Thin Client accepts
  // both but CRLF is what the reference importer samples produce.
  return lines.join('\r\n');
}
