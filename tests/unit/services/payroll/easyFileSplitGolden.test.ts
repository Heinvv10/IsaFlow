import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';

import {
  buildIrp5File,
  incomeTotalLines,
  type EmployerInput,
  type EmployeeInput,
} from '@/modules/accounting/services/payroll/easyFileExportService';

/**
 * Pins the whole e@syFile file for a mix of certificates (IRP5 with a lump sum, an annual payment, a cash allowance and
 * a retirement fund; an IT3(a) with no tax) so the module split of easyFileExportService stays byte-for-byte.
 * Regenerate the fixture ONLY for a deliberate layout change: UPDATE_EASYFILE_SPLIT_GOLDEN=1.
 */
const employer: EmployerInput = {
  tradingName: 'Marneweck Holdings', payeReferenceNumber: '7123456789', sdlReferenceNumber: 'L123456789',
  uifReferenceNumber: 'U123456789', contactFirstName: 'Jane', contactSurname: 'Horn', contactBusinessPhone: '0118765432',
  contactCellPhone: null, contactEmail: 'payroll@marneweck.co.za', transactionYear: 2026, reconciliationPeriod: 202602,
  sic7Code: '69201', physicalStreet: '12 Main Road', physicalSuburb: 'Rosebank', physicalCity: 'Johannesburg',
  physicalPostalCode: '2196',
};

const base: EmployeeInput = {
  certificateNumber: '712345678920260200000000000001', yearOfAssessment: 2026, surname: 'Molefe', firstNames: 'Thandi Mbali',
  initials: 'TM', idNumber: '9001015009087', taxNumber: '0123456789', taxPeriodStart: '20250301', taxPeriodEnd: '20260228',
  payPeriodsInYear: 12, payPeriodsWorked: 12, grossSalary3601: 360000, paye4102: 54000, uifEmployee: 177.12, uifEmployer: 177.12,
  sdl4142: 3600,
};

const rich: EmployeeInput = {
  ...base,
  certificateNumber: '712345678920260200000000000002',
  surname: 'Dlamini', idNumber: '8505055009087', taxNumber: '0987654321',
  grossSalary3601: 300000, annualPayments3605: 20000, paye4102: 61234.56,
  cashAllowances: [{ sourceCode: '3701', amount: 5000 }], paye4582: 4000,
  lumpSums: [{ sourceCode: '3901', directiveNumber: '9876543210', directiveIssuedDate: '20260505', amount: 30000.4, paye: 3000 }],
};

const nilTax: EmployeeInput = {
  ...base,
  certificateNumber: '712345678920260200000000000003',
  surname: 'Nkosi', idNumber: '0001015009087', taxNumber: undefined,
  grossSalary3601: 20000, taxThreshold: 99_000, paye4102: 0, uifEmployee: 0, uifEmployer: 0, sdl4142: 0,
};

const GOLDEN = path.join(__dirname, 'fixtures', 'easyfile-split.golden.txt');

describe('e@syFile whole-file golden (module split guard)', () => {
  it('a mixed file matches the pinned bytes', () => {
    const file = buildIrp5File({ employer, employees: [base, rich, nilTax], filingDate: 'warn' });
    if (process.env.UPDATE_EASYFILE_SPLIT_GOLDEN === '1') writeFileSync(GOLDEN, file);
    // A missing fixture fails (readFileSync throws); it is never written just because it is absent.
    expect(file).toBe(readFileSync(GOLDEN, 'utf8'));
  });

  it('incomeTotalLines is still exported with its 3696 / 3699 split', () => {
    expect(incomeTotalLines(['3601,1000', '3602,200'], 2026)).toEqual(['3696,200', '3699,1000']);
    expect(incomeTotalLines(['3601,1000'], 2016)).toEqual([]);
  });
});
